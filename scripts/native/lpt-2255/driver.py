"""LPT-2255 native driver: the adaptive terminals dock in GUI v2, in a fresh isolated Herdr App.

Runs as Windows Python from WSL (see run.sh). Every case owns a fresh App profile (HERDR_APP_HOME, HC_SESSION) and the run's own
Core. Input goes only to the window of the process this script started (posted mouse messages: the real pointer never moves).
Terminals are synthetic; only their synthetic output tails are recorded.

One chain per theme x size case (scenario `chain`):
  three     three live shells: the dock shows three cards (mockup presets 1 and 7); no overflow at 280
  form      a foreground terminal named `ask-fixture` opens the staged form fixture (an exclusive occupant, not the LPT-2229
            form): the dock becomes a strip above it; its header does not react; the form stays usable (an option is chosen);
            closing the form restores the reader's choice (expanded, then collapsed and back)           (preset 5)
  strip     the whole header toggles: a click collapses the dock to the strip and a second click expands it
  many      five more shells, eight in all: a compact list with a count that scrolls inside the dock       (preset 4)
  hidden    wide only: Activity hidden, the same dock above the composer in Chat, with three and with eight   (preset 6)
"""

import argparse
from datetime import datetime, timezone, timedelta
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from typing import Any, Callable

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("app", type=Path)
parser.add_argument("output", type=Path)
parser.add_argument("runtime")
parser.add_argument("pi")
parser.add_argument("distro")
parser.add_argument("guest_output")
parser.add_argument("--repo", required=True, help="Windows view of the Stereo View checkout (for capture.py)")
parser.add_argument("--scripts", required=True, help="WSL path of scripts/native/lpt-2255")
parser.add_argument("--base-scripts", required=True, help="WSL path of scripts/native/lpt-2253 (probe client)")
parser.add_argument("--scenarios", default="chain")
parser.add_argument("--themes", default="paper,ink")
parser.add_argument("--sizes", default="wide,280")
args = parser.parse_args()

sys.path.insert(0, str(Path(args.repo) / "test" / "gui-v2-native"))
import capture  # noqa: E402  (the GUI v2 regression runner's App and window helpers)
from ctypes import wintypes  # noqa: E402
import ctypes  # noqa: E402

THEMES = {"paper": "light", "ink": "dark"}
SCALE = capture.DPI / 96
CHROME_TOP = 100         # native pixels of the system title bar and the tab strip above the pane (1494 - 1394)
PANE_HEIGHT = 1394       # native pixels of the pane: 929.3 DIP at 150%
FRAME = (1920, 1494)
DIVIDER_DIP = 8
HEADER_DIP = 28          # the dock header
DOCK_PAD_DIP = 18        # 8 above and 10 below the dock stack
LIST_CAP_DIP = 130       # the compact list scrolls inside this height
LIST_ROW_DIP = 26        # one compact row
CARDS_CAP_DIP = 340
LIST_DOCK_CAP = HEADER_DIP + LIST_CAP_DIP + DOCK_PAD_DIP
SHELLS = [("dev-server", "HMR App.tsx update"), ("test-watch", "RERUN src/App.test.tsx"), ("worker-logs", "Job queued worker"),
          ("type-check", "tsc --watch: 0 errors, pass"), ("docs-build", "Rebuilt docs page"), ("lint-watch", "eslint: 0 problems, run"),
          ("api-server", "GET /health 200 request"), ("db-migrate", "Applied migration step")]
FORM_NAME = "ask-fixture"
WSL = Path(os.environ["WINDIR"]) / "System32" / "wsl.exe"
POWERSHELL = Path(os.environ["WINDIR"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
assert_log: list[dict[str, Any]] = []


def wsl(*command: str, stdin: str | None = None, timeout: int = 20) -> str:
    result = subprocess.run([str(WSL), "-d", args.distro, "--exec", *command], input=stdin, capture_output=True, text=True,
                            encoding="utf-8", errors="replace", timeout=timeout, creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        raise RuntimeError(f"wsl {command[:2]}: {result.stderr.strip()[:300]}")
    return result.stdout


def write_wsl(path: str, text: str) -> None:
    wsl("sh", "-c", 'cat > "$1.tmp" && mv "$1.tmp" "$1"', "sh", path, stdin=text)


def check(name: str, ok: bool | None, detail: object = None) -> None:
    """ok True = PASS, False = FAIL, None = SKIP."""
    state = "SKIP" if ok is None else "PASS" if ok else "FAIL"
    assert_log.append({"check": name, "result": state, **({"detail": detail} if detail is not None else {})})
    print(f"{state} {name}" + (f" {json.dumps(detail)[:300]}" if detail is not None else ""), flush=True)


class Case:
    def __init__(self, theme: str, size: str):
        self.theme, self.size = theme, size
        self.name = f"{theme}-{size}"
        self.width = capture.SIZES[size]
        self.dir = args.output / self.name
        self.shots = args.output / "native"
        self.crops = args.output / "crops"
        for directory in (self.shots, self.crops):
            directory.mkdir(exist_ok=True)
        self.app = capture.NativeApp(args.app, self.dir, Path(args.runtime).name)
        self.pane = self.terminal = ""
        self.probe_log = f"{args.guest_output}/{self.name}-hub.jsonl"
        self.probe_pid: int | None = None
        self.session = f"{args.runtime}/sessions/{self.name}.jsonl"
        self.mark = 0
        self.requests0 = 0
        self.triggers = 0
        self.ids: dict[str, str] = {}

    # --- App lifecycle ---------------------------------------------------------------------------------------------
    def open_session(self) -> None:
        wsl("sh", "-c", 'mkdir -p "$1/sessions" && cp "$2" "$3"', "sh", args.runtime, f"{args.runtime}/seed.jsonl", self.session)
        self.app.do("space.new", name="Terminal dock", tab="Dock", machine="", folder=f"{args.runtime}/work/preview",
                    argv=[args.pi, "--session", self.session, "--model", "lpt2253/scripted"])
        deadline = time.monotonic() + capture.STARTUP_SECONDS
        while time.monotonic() < deadline:
            world = self.app.call("ls")
            terminals = [term for space in world["spaces"] if space["name"] == "Terminal dock"
                         for tab in space["tabs"] for term in tab["terminals"]]
            if len(terminals) == 1:
                self.pane, self.terminal = terminals[0]["pane"], terminals[0]["terminal"]
                return
            time.sleep(0.2)
        raise RuntimeError("The Pi terminal did not open.")

    def labels(self) -> dict[str, str]:
        return capture.guest_labels(args.distro, args.runtime, self.terminal)

    def start_fresh(self) -> None:
        capture.configure(self.app.profile, args.runtime, args.distro, THEMES[self.theme])
        shutil.copytree(args.output / "stage/mods/stereo-view", self.app.profile / "mods/stereo-view")
        self.app.start()
        self.open_session()
        capture.await_labels(args.distro, args.runtime, self.terminal, lambda labels: bool(labels.get("herdr.stereo.bridge")))
        self.app.close()
        shared = self.app.profile / "shared.json"
        data = json.loads(shared.read_text(encoding="utf-8"))
        data[f"stereo-view.rpc-split.v1:{self.pane}"] = json.dumps({"open": True, "lastActivityWidth": self.width})
        capture.json_file(shared, data)
        self.start_app_gui_v2()

    def await_labels(self, predicate: Callable[[dict[str, str]], bool], what: str, timeout: float = 60) -> dict[str, str]:
        """Like capture.await_labels, but a slow `hc get` (WSL start-up) is retried instead of failing the case."""
        deadline = time.monotonic() + timeout
        labels: dict[str, str] = {}
        error = ""
        while time.monotonic() < deadline:
            try:
                labels = self.labels()
            except (RuntimeError, subprocess.TimeoutExpired) as caught:
                error = str(caught)[:200]
                time.sleep(0.5)
                continue
            if labels.get("herdr.rpc.error"):
                raise RuntimeError(f"GUI v2 handoff failed: {labels['herdr.rpc.error']}")
            if predicate(labels):
                return labels
            time.sleep(0.3)
        raise RuntimeError(f"Timed out waiting for {what}; labels: {json.dumps({k: v[:80] for k, v in labels.items() if v})}; last error: {error}")

    def start_app_gui_v2(self) -> None:
        self.mark = time.time_ns() // 1_000_000
        self.app.start()
        self.await_labels(capture.gui_available, "the managed Pi to report GUI v2 capability")
        if self.await_labels(lambda _: True, "the pane labels", 30).get("herdr.view") != "gui-v2":
            self.app.do("pane.view", pane=self.pane, view="gui-v2")
        self.await_labels(lambda l: l.get("herdr.view") == "gui-v2" and bool(l.get("herdr.rpc")), "the GUI v2 view and its RPC socket")
        self.wait_probe(lambda p: bool(p.get("ready") and p.get("activity")), "the GUI v2 view to report ready", 60)

    # --- the view's own report (staged probe in app.log) -----------------------------------------------------------
    def probe(self) -> dict[str, Any]:
        log = self.dir / "app.log"
        if not log.exists():
            return {}
        data = log.read_bytes()[-400_000:]
        for line in reversed(data.splitlines()):
            _, sep, payload = line.partition(b"stereo-native-dock ")
            if sep and payload.endswith(b"}"):
                try:
                    value = json.loads(payload)
                except json.JSONDecodeError:
                    continue
                return value if value["at"] >= self.mark else {}
        return {}

    def wait_probe(self, predicate: Callable[[dict[str, Any]], bool], what: str, timeout: float = 30) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        value: dict[str, Any] = {}
        while time.monotonic() < deadline:
            value = self.probe()
            if value and predicate(value):
                return value
            time.sleep(0.2)
        raise RuntimeError(f"Timed out waiting for {what}; last probe: {json.dumps(value)[:600]}")

    # --- the hub's truth, through a second read-only view in WSL -----------------------------------------------------
    def start_hub_probe(self) -> None:
        socket = json.loads(self.await_labels(lambda l: bool(l.get("herdr.rpc")), "the RPC socket label", 30)["herdr.rpc"])["socket"]
        subprocess.Popen([str(WSL), "-d", args.distro, "--exec", "node", f"{args.base_scripts}/probe-client.mjs", socket, self.probe_log],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            for record in self.hub_records():
                if record.get("type") == "started":
                    self.probe_pid = record["pid"]
                    return
            time.sleep(0.2)
        raise RuntimeError("The hub probe did not start.")

    def stop_hub_probe(self) -> None:
        if self.probe_pid:
            try:
                wsl("kill", str(self.probe_pid))
            except RuntimeError:
                pass
            self.probe_pid = None

    def hub_records(self) -> list[dict[str, Any]]:
        try:
            text = wsl("cat", self.probe_log)
        except RuntimeError:
            return []
        return [json.loads(line) for line in text.splitlines() if line.strip()]

    def hub_items(self) -> dict[str, dict[str, Any]]:
        items: dict[str, dict[str, Any]] = {}
        for record in self.hub_records():
            if record["type"] == "terminal.snapshot":
                items = {item["id"]: item for item in record["items"]}
            elif record["type"] == "terminal.changed":
                items[record["item"]["id"]] = record["item"]
            elif record["type"] == "terminal.removed":
                items.pop(record["id"], None)
        return items

    def wait_hub(self, predicate: Callable[[dict[str, dict[str, Any]]], bool], what: str, timeout: float = 30) -> dict[str, dict[str, Any]]:
        deadline = time.monotonic() + timeout
        items: dict[str, dict[str, Any]] = {}
        while time.monotonic() < deadline:
            items = self.hub_items()
            if predicate(items):
                return items
            time.sleep(0.4)
        raise RuntimeError(f"Timed out waiting for {what}; hub items: {json.dumps(list(items.values()))[:400]}; model requests: {self.requests()}")

    # --- pictures -------------------------------------------------------------------------------------------------
    def shot(self, label: str, full: bool = False) -> Path:
        """A native frame, and its 1:1 crop: the Activity column (width + divider, at the right edge) or, with `full`,
        the whole pane (Activity hidden: the dock is in Chat)."""
        target = self.shots / f"{self.name}-{label}.png"
        self.app.shot(target)
        size = tuple(int(v) for v in wsl("identify", "-format", "%w %h", f"{args.guest_output}/native/{target.name}").split())
        if size != FRAME:
            raise RuntimeError(f"Unexpected native frame size for {target.name}: {size}")
        width = FRAME[0] if full else round((self.width + DIVIDER_DIP) * SCALE)
        wsl("convert", f"{args.guest_output}/native/{target.name}", "-crop", f"{width}x{PANE_HEIGHT}+{FRAME[0] - width}+{CHROME_TOP}", "+repage",
            f"{args.guest_output}/crops/{target.name}")
        return self.crops / target.name

    def differs(self, a: Path, b: Path) -> int:
        result = wsl("sh", "-c", 'compare -metric AE -fuzz 2% "$1" "$2" null: 2>&1; true', "sh",
                     f"{args.guest_output}/crops/{a.name}", f"{args.guest_output}/crops/{b.name}")
        return int(float(result.strip().split()[0]))

    def gutter_clear(self, crop: Path, dock_dip: float) -> tuple[bool, float]:
        """Nothing is painted in the 4 DIP at the right edge of the pane beside the dock: no card runs past its padding."""
        strip = 6
        top = PANE_HEIGHT - round(dock_dip * SCALE)
        result = wsl("convert", f"{args.guest_output}/crops/{crop.name}", "-crop", f"{strip}x{PANE_HEIGHT - top}+{round((self.width + DIVIDER_DIP) * SCALE) - strip}+{top}",
                     "+repage", "-colorspace", "Gray", "-format", "%[fx:maxima-minima]", "info:")
        spread = float(result.strip() or 1)
        return spread < 0.03, spread

    # --- input: posted to this App's own window; found by the accessibility names of its controls -----------------------
    def uia(self, pattern: str) -> list[dict[str, int]]:
        """Visible controls of this window whose accessible name matches `pattern` (-like), as client-pixel rectangles."""
        window = self.app.window
        command = f"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -AssemblyName WindowsBase
$root = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]{window.hwnd})
if ($root.Current.ProcessId -ne {window.pid}) {{ exit 2 }}
$condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, {window.pid})
foreach ($node in $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)) {{
    $element = $node.Current
    $b = $element.BoundingRectangle
    if ($element.IsOffscreen -or $b.IsEmpty -or $element.Name -notlike '{pattern}') {{ continue }}
    Write-Output ('{{0}} {{1}} {{2}} {{3}}' -f [int]$b.Left, [int]$b.Top, [int]$b.Right, [int]$b.Bottom)
}}
"""
        result = subprocess.run([str(POWERSHELL), "-NoProfile", "-NonInteractive", "-Command", command], check=True, capture_output=True,
                                text=True, timeout=25, creationflags=subprocess.CREATE_NO_WINDOW)
        found = []
        for line in result.stdout.splitlines():
            left, top, right, bottom = map(int, line.split())
            low, high = wintypes.POINT(left, top), wintypes.POINT(right, bottom)
            window.user.ScreenToClient(window.hwnd, ctypes.byref(low))
            window.user.ScreenToClient(window.hwnd, ctypes.byref(high))
            found.append({"left": low.x, "top": low.y, "right": high.x, "bottom": high.y})
        return found

    def client_width(self) -> int:
        rect = wintypes.RECT()
        self.app.window.user.GetClientRect(self.app.window.hwnd, ctypes.byref(rect))
        return rect.right

    def click_named(self, pattern: str) -> dict[str, int]:
        found = self.uia(pattern)
        if len(found) != 1:
            raise RuntimeError(f"Expected one visible control named {pattern!r}; found {found}")
        box = found[0]
        self.app.window.click(((box["left"] + box["right"]) // 2, (box["top"] + box["bottom"]) // 2))
        return box

    def wheel(self, point: tuple[int, int], notches: int) -> None:
        """Wheel `notches` (positive scrolls up) over a client point, to this App's window only."""
        window = self.app.window
        window.post(0x0200, 0, *point)
        target = wintypes.POINT(*point)
        if not window.user.ClientToScreen(window.hwnd, ctypes.byref(target)) or not window.user.PostMessageW(
                window.hwnd, 0x020A, ((120 * notches) & 0xFFFF) << 16, (target.x & 0xFFFF) | ((target.y & 0xFFFF) << 16)):
            raise ctypes.WinError(ctypes.get_last_error())

    # --- state of the run ----------------------------------------------------------------------------------------
    def requests(self) -> int:
        return len([line for line in wsl("cat", f"{args.runtime}/requests.log").splitlines() if line.strip()])

    def settle_agent(self) -> None:
        """Let the agent's closing turn of every request so far finish (two model requests per scripted tool call)."""
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline and self.requests() - self.requests0 < 2 * self.triggers:
            time.sleep(0.3)
        time.sleep(1.5)

    def trigger(self, tool: str, arguments: dict[str, Any], seen: Callable[[], bool], what: str) -> None:
        """Place one scripted tool request. A request sent while the previous turn still runs can be lost: send it again."""
        path = f"{args.runtime}/agent/lpt2253-trigger-{self.name}.json"
        for attempt in range(3):
            write_wsl(path, json.dumps({"tool": tool, "arguments": arguments}))
            try:
                deadline = time.monotonic() + 20
                while time.monotonic() < deadline:
                    if seen():
                        self.triggers += 1
                        return
                    time.sleep(0.4)
                raise RuntimeError(f"Timed out waiting for {what}")
            except RuntimeError:
                if attempt == 2:
                    raise

    def launch_shell(self, name: str, body: str) -> None:
        marker = f"finish-{name}"
        command = f'echo "> {name}"; i=0; while [ ! -e {marker} ]; do i=$((i+1)); echo "{body} $i"; sleep 1; done; echo "{name} stopped"'
        wsl("rm", "-f", f"{args.runtime}/work/preview/{marker}")
        listed = lambda: any(i.get("name") == name and i.get("status") == "running" and len(i.get("tail") or []) >= 2
                             for i in self.hub_items().values())
        self.trigger("bash", {"command": command, "background": True, "name": name}, listed, f"the hub to list {name}")
        self.ids[name] = next(i["id"] for i in self.hub_items().values() if i.get("name") == name)
        self.settle_agent()

    def kill_pi(self) -> None:
        try:
            wsl("pkill", "-f", "--", f"--session {self.session}")
        except RuntimeError:
            pass

    def close(self) -> None:
        self.stop_hub_probe()
        try:
            if self.app.process is not None and self.app.process.poll() is None:
                try:
                    self.app.do("space.close", confirmed=True)
                except RuntimeError:
                    pass
        finally:
            if self.app.process is not None and self.app.process.poll() is None:
                try:
                    self.app.close()
                finally:
                    if self.app.process.poll() is None:
                        self.app.process.terminate()
                        self.app.process.wait(timeout=12)
            self.kill_pi()


def occupant(probe: dict[str, Any], ident: str) -> dict[str, Any] | None:
    dock = probe.get("dock")
    if not isinstance(dock, dict):
        return None
    return next((o for o in dock.get("occupants", []) if o.get("id") == ident), None)


def terminals_state(probe: dict[str, Any]) -> dict[str, Any]:
    return occupant(probe, "terminals") or {}


def form_state(probe: dict[str, Any]) -> dict[str, Any]:
    return occupant(probe, "ask-fixture") or {}


def running_names(probe: dict[str, Any]) -> list[str]:
    items = (probe.get("terminals") or {}).get("items", [])
    return sorted(i["name"] for i in items if i.get("status") in ("running", "stopping") and i.get("background"))


def dock_is(count: int, mode: str | None = None, layout: str | None = None) -> Callable[[dict[str, Any]], bool]:
    def predicate(probe: dict[str, Any]) -> bool:
        state = terminals_state(probe)
        return (state.get("visible") is True and state.get("count") == count and (mode is None or state.get("mode") == mode)
                and (layout is None or state.get("layout") == layout) and len(running_names(probe)) == count)
    return predicate


def check_no_overflow(case: Case, label: str, probe: dict[str, Any]) -> None:
    """Every dock control lies inside the pane, and in Activity inside the Activity column."""
    width = case.client_width()
    pane_left = 0 if probe.get("placement") == "chat" else width - round(case.width * SCALE)
    boxes: list[dict[str, int]] = []
    for _ in range(4):   # UI Automation sometimes answers with an empty tree right after a repaint
        boxes = case.uia("Agent IDE Processes, *") + case.uia("bash *, running*") + case.uia("bash *, stopping*")
        if boxes:
            break
        time.sleep(1)
    outside = [box for box in boxes if box["left"] < pane_left - 1 or box["right"] > width + 1]
    check(f"[{case.name}] {label}: every dock control lies inside the pane (no overflow)", bool(boxes) and not outside,
          {"controls": len(boxes), "pane": [pane_left, width], "outside": outside[:3]})


def run_chain(theme: str, size: str) -> None:
    case = Case(theme, size)
    wide = size == "wide"
    try:
        case.start_fresh()
        dpi = case.app.window.user.GetDpiForWindow(case.app.window.hwnd)
        check(f"[{case.name}] App window is at 150% DPI and the view reports ready", dpi == capture.DPI, {"dpi": dpi})
        case.start_hub_probe()
        case.wait_probe(lambda p: p.get("rows", 0) >= 12, "seeded history rows (12 tool rows)", 60)
        case.requests0 = case.requests()
        wsl("rm", "-f", f"{args.runtime}/work/preview/form-close")

        # --- three shells: cards (presets 1 and 7) ---------------------------------------------------------------------
        for name, body in SHELLS[:3]:
            case.launch_shell(name, body)
        time.sleep(2)
        probe = case.wait_probe(dock_is(3, "expanded", "cards"), "the dock to show three cards", 25)
        check(f"[{case.name}] three live shells: three cards, expanded", terminals_state(probe).get("layout") == "cards"
              and running_names(probe) == sorted(n for n, _ in SHELLS[:3]), {"dockHeight": probe.get("dockHeight")})
        check_no_overflow(case, "three", probe)
        case.shot("three")

        # --- the form fixture: strip while it is open, the reader's choice back after ------------------------------------
        wsl("rm", "-f", f"{args.runtime}/work/preview/form-close")
        opened = lambda: any(i.get("name") == FORM_NAME and i.get("status") == "running" for i in case.hub_items().values())
        case.trigger("bash", {"command": "while [ ! -e form-close ]; do sleep 1; done; echo closed", "name": FORM_NAME}, opened, "the form terminal")
        probe = case.wait_probe(lambda p: form_state(p).get("visible") is True and terminals_state(p).get("mode") == "strip", "the dock to turn into a strip", 20)
        check(f"[{case.name}] form open: terminals are a strip (forced), the form is expanded",
              terminals_state(probe).get("forced") is True and form_state(probe).get("mode") == "expanded"
              and terminals_state(probe).get("open") is True, {"terminals": terminals_state(probe), "form": form_state(probe)})
        time.sleep(1)
        probe = case.probe()
        check_no_overflow(case, "form", probe)
        case.shot("form")
        case.click_named("Agent IDE Processes, *")
        time.sleep(1)
        probe = case.probe()
        check(f"[{case.name}] a click on the forced strip changes nothing (still a strip, the choice is kept)",
              terminals_state(probe).get("mode") == "strip" and terminals_state(probe).get("open") is True, terminals_state(probe))
        case.click_named("East bench*")
        probe = case.wait_probe(lambda p: form_state(p).get("choice") == 0, "the form to take the chosen option", 10)
        check(f"[{case.name}] the form stays usable: an option is chosen", form_state(probe).get("choice") == 0, form_state(probe))
        case.shot("form-chosen")
        write_wsl(f"{args.runtime}/work/preview/form-close", "")
        probe = case.wait_probe(dock_is(3, "expanded", "cards"), "the dock to come back after the form", 30)
        check(f"[{case.name}] form closed: the dock is expanded again (the reader's choice) and the form is gone",
              form_state(probe).get("visible") is False and terminals_state(probe).get("forced") is False, {"form": form_state(probe)})
        case.settle_agent()

        # --- the whole header toggles; the choice survives a form --------------------------------------------------------
        case.click_named("Agent IDE Processes, *")
        probe = case.wait_probe(lambda p: terminals_state(p).get("mode") == "strip", "the header click to collapse the dock", 10)
        check(f"[{case.name}] a click on the header collapses the dock to the strip", terminals_state(probe).get("open") is False, terminals_state(probe))
        time.sleep(0.6)
        case.shot("strip")
        wsl("rm", "-f", f"{args.runtime}/work/preview/form-close")
        # A new name: the manager may refuse a name that a finished session still holds.
        case.trigger("bash", {"command": "while [ ! -e form-close ]; do sleep 1; done; echo closed", "name": FORM_NAME + "-2"},
                     lambda: any(i.get("name") == FORM_NAME + "-2" and i.get("status") == "running" for i in case.hub_items().values()), "the form terminal again")
        probe = case.wait_probe(lambda p: form_state(p).get("visible") is True, "the form to open again", 20)
        check(f"[{case.name}] collapsed by the reader, then a form: still a strip", terminals_state(probe).get("mode") == "strip", terminals_state(probe))
        write_wsl(f"{args.runtime}/work/preview/form-close", "")
        probe = case.wait_probe(lambda p: form_state(p).get("visible") is False and terminals_state(p).get("visible") is True, "the form to close again", 30)
        check(f"[{case.name}] form closed: the reader's collapsed choice is restored", terminals_state(probe).get("mode") == "strip"
              and terminals_state(probe).get("open") is False, terminals_state(probe))
        case.settle_agent()
        wsl("rm", "-f", f"{args.runtime}/work/preview/form-close")
        # A click on the count side of the header, far from the title and the chevron, toggles too.
        box = case.uia("Agent IDE Processes, *")[0]
        case.app.window.click((box["right"] - 12, (box["top"] + box["bottom"]) // 2))
        probe = case.wait_probe(lambda p: terminals_state(p).get("mode") == "expanded", "a click on the count side to expand the dock", 10)
        check(f"[{case.name}] a click on the count side of the header expands the dock (the whole header is the button)",
              terminals_state(probe).get("open") is True, terminals_state(probe))

        # --- Activity hidden: the same dock above the composer ------------------------------------------------------------
        if wide:
            case.click_named("Hide Activity")
            probe = case.wait_probe(lambda p: p.get("placement") == "chat" and terminals_state(p).get("visible") is True, "the dock to move into Chat", 15)
            time.sleep(1.2)
            probe = case.probe()
            check(f"[{case.name}] Activity hidden: the same dock above the composer in Chat, Activity gets no dock height",
                  probe.get("placement") == "chat" and probe.get("dockHeight") == 0 and terminals_state(probe).get("count") == 3
                  and terminals_state(probe).get("mode") == "expanded", {"placement": probe.get("placement"), "dockHeight": probe.get("dockHeight"),
                                                                       "measuredChat": probe.get("dockMeasuredChat")})
            check_no_overflow(case, "hidden", probe)
            case.shot("hidden", full=True)
            case.click_named("Show Activity")
            case.wait_probe(lambda p: p.get("placement") == "activity" and (p.get("dockHeight") or 0) > 0, "the dock to return below Activity", 15)

        # --- many: a compact list with a count that scrolls inside --------------------------------------------------------
        for name, body in SHELLS[3:]:
            case.launch_shell(name, body)
        time.sleep(2)
        probe = case.wait_probe(dock_is(8, "expanded", "list"), "the dock to show a compact list of eight", 25)
        height = probe.get("dockHeight") or 0
        check(f"[{case.name}] eight live shells: a compact list with the count; the dock stops at its short cap",
              terminals_state(probe).get("layout") == "list" and 0 < height <= LIST_DOCK_CAP + 1, {"dockHeight": height, "cap": LIST_DOCK_CAP})
        started = [i["name"] for i in sorted((probe.get("terminals") or {}).get("items", []), key=lambda i: i["startedAt"])
                   if i.get("background") and i.get("status") in ("running", "stopping")]
        check(f"[{case.name}] the store holds the eight, and they start in the order the agent launched them",
              started == [n for n, _ in SHELLS], started)
        check_no_overflow(case, "many", probe)
        one = case.shot("many")
        clear, spread = case.gutter_clear(one, height)
        check(f"[{case.name}] many: nothing is painted in the right gutter beside the dock", clear, {"spread": spread})
        header = case.uia("Agent IDE Processes, *")[0]
        inside = ((header["left"] + header["right"]) // 2, header["bottom"] + round(60 * SCALE))
        before = case.uia("bash *, running*")
        case.wheel(inside, -3)
        time.sleep(1)
        two = case.shot("many-scrolled")
        after = case.uia("bash *, running*")
        moved = case.differs(one, two)
        check(f"[{case.name}] the list scrolls inside the dock (the dock keeps its height, the rows move)",
              moved > 40 and (case.probe().get("dockHeight") or 0) == height, {"changed pixels": moved, "rows before": len(before), "after": len(after)})
        if wide:
            case.click_named("Hide Activity")
            case.wait_probe(lambda p: p.get("placement") == "chat" and terminals_state(p).get("layout") == "list", "the list to move into Chat", 15)
            time.sleep(1.2)
            probe = case.probe()
            check_no_overflow(case, "hidden-many", probe)
            case.shot("hidden-many", full=True)
            case.click_named("Show Activity")
            case.wait_probe(lambda p: p.get("placement") == "activity", "Activity to return", 15)
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:  # Keep the evidence of a failed case, then go on.
        check(f"[{case.name}] case completed", False, str(error)[:700])
        try:
            case.shot("failure")
        except Exception:
            pass
        try:
            runtime_name = Path(args.runtime).name
            listing = wsl("sh", "-c", 'ps -eo pid,etimes,args | grep -F -- "$1" | grep -v grep | cut -c1-260', "sh", runtime_name)
            (case.dir / "processes-at-failure.txt").write_text(listing, encoding="utf-8")
            capture.json_file(case.dir / "final-probe.json", case.probe())
        except Exception:
            pass
    finally:
        case.close()


def main() -> None:
    fixture_date = datetime(2026, 12, 6, tzinfo=timezone.utc)
    if fixture_date.astimezone().utcoffset() != timedelta(hours=1):
        raise RuntimeError("Expected the reference Windows timezone to be UTC+01:00.")
    # The fork App checks GitHub for App and Core updates ~10 s after start and shows toasts over the composer. Point it at a
    # local feed that always says "up to date" (NativeApp copies os.environ).
    for kind, body in (("app", {"version": "0.0.1"}), ("core", {"version": "0.0.1", "generation": 0})):
        feed = args.output / "releases" / kind
        feed.mkdir(parents=True, exist_ok=True)
        (feed / "latest.json").write_text(json.dumps(body), encoding="utf-8")
    os.environ["HERDR_RELEASES_URL"] = "file:///" + str((args.output / "releases").resolve()).replace("\\", "/")
    if args.scenarios != "chain":
        raise RuntimeError(f"Unknown scenarios: {args.scenarios}")
    for theme in args.themes.split(","):
        for size in args.sizes.split(","):
            run_chain(theme, size)
            (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=1), encoding="utf-8")
    failed = [entry for entry in assert_log if entry["result"] == "FAIL"]
    skipped = [entry for entry in assert_log if entry["result"] == "SKIP"]
    print(f"{len(assert_log) - len(failed) - len(skipped)} passed, {len(failed)} failed, {len(skipped)} skipped", flush=True)
    (args.output / "asserts.log").write_text("\n".join(f"{e['result']} {e['check']}" + (f" {json.dumps(e['detail'])[:400]}" if "detail" in e else "") for e in assert_log) + "\n", encoding="utf-8")
    sys.exit(1 if failed else 0)


main()
