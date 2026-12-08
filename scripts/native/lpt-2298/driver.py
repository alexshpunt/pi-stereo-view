"""LPT-2298 native driver: the ask_user form's questions, notes, skips, jump menu and Review (slice Q) in GUI v2, in a fresh isolated
Herdr App (adapted from the LPT-2297 driver: same App, Core and Pi start-up and the same helpers).

Runs as Windows Python from WSL (see run.sh), on a private Win32 desktop. Every case owns a fresh App profile and the run's own Core.
Input goes only to the window of the process this script started: UI Automation names find controls, clicks are posted window
messages, and keys and typed text go through the App's test surface (`ui.key`, HERDR_TEST_INPUT=1): the real pointer never moves.

Per theme x size (scenario `q`), in one App with a scripted offline model:
  notes        two questions (single, then multiple): Tab order and rings, a note on an unselected option (typed with real keys, Enter
               makes a new line), notes on the other options and on the question (Escape saves), the type change with its confirmation,
               "Write your own" with Save & continue, the two Review notes, Submit (double press): the agent gets one tool result
  skips        three questions: Skip button, the keys t and d, the question menu without skipped questions, Review, Note if cancelled,
               Cancel (double press): the agent gets cancelled with the comment                       (first case: all-skipped, types)
  many         fourteen questions: click without picking, focus and reveal with arrows/Home/End, Enter/Escape/Tab back to the crumb,
               answered-row marks, Review and Escape order
"""

import argparse
import ctypes
from ctypes import wintypes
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
parser.add_argument("--scripts", required=True, help="WSL path of scripts/native/lpt-2298")
parser.add_argument("--base-scripts", default="")
parser.add_argument("--scenarios", default="q", help="q (the full matrix) or comma-separated notes,skips,all-skipped,types,many,tooltip,hidden")
parser.add_argument("--themes", default="paper,ink")
parser.add_argument("--sizes", default="wide,280,hidden")
args = parser.parse_args()

sys.path.insert(0, str(Path(args.repo) / "test" / "gui-v2-native"))
import capture  # noqa: E402  (the GUI v2 regression runner's App and window helpers)


def _lenient_window(self: Any, pid: int) -> None:
    """capture.OwnedWindow, except that on a private desktop the App process can have several visible windows: take its
    largest visible one (the DPI is only recorded: the driver reads it)."""
    self.user = ctypes.WinDLL("user32", use_last_error=True)
    self.user.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))  # Per-monitor V2.
    self.user.GetDpiForWindow.argtypes = [wintypes.HWND]
    self.user.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    self.user.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    self.user.ClientToScreen.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.POINT)]
    self.user.ScreenToClient.argtypes = self.user.ClientToScreen.argtypes
    self.user.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
    self.user.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
    self.user.WindowFromPoint.argtypes = [wintypes.POINT]
    self.user.WindowFromPoint.restype = wintypes.HWND
    self.user.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    self.user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    self.user.IsWindowVisible.argtypes = [wintypes.HWND]
    self.pid = pid
    found: list[tuple[int, int]] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def visit(hwnd, _):
        if self.owner(hwnd) == pid and self.user.IsWindowVisible(hwnd):
            rect = wintypes.RECT()
            self.user.GetWindowRect(hwnd, ctypes.byref(rect))
            found.append(((rect.right - rect.left) * (rect.bottom - rect.top), hwnd))
        return True

    self.user.EnumWindows(visit, 0)
    if not found:
        raise RuntimeError(f"No visible window for PID {pid}")
    self.hwnd = max(found)[1]


if os.environ.get("LPT2297_LENIENT_WINDOW", "1") == "1":
    capture.OwnedWindow.__init__ = _lenient_window  # type: ignore[method-assign]

THEMES = {"paper": "light", "ink": "dark"}
DIVIDER_DIP = 8
CHROME_DIP = 66.67       # the system title bar and the tab strip above the pane (100 native px at 150%)
WSL = Path(os.environ["WINDIR"]) / "System32" / "wsl.exe"
POWERSHELL = Path(os.environ["WINDIR"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
VK_TAB, VK_RETURN, VK_ESCAPE = 0x09, 0x0D, 0x1B
assert_log: list[dict[str, Any]] = []


# The questions are the accepted mockup's fixtures (pierdr mockups/ask-user-styles/data.js), so that the frames compare with it.
def _question(qid: str, label: str, prompt: str, kind: str, options: list[tuple[str, ...]], context: str | None = None) -> dict[str, Any]:
    """options: (value, label[, recommended description])."""
    out: dict[str, Any] = {"id": qid, "label": label, "prompt": prompt, "type": kind, "options": [
        {"value": o[0], "label": o[1], **({"recommended": True, **({"description": o[2]} if o[2] else {})} if len(o) > 2 else {})} for o in options]}
    if context:
        out["context"] = context
    return out


def _tab(qid: str, label: str, prompt: str, *labels: str) -> dict[str, Any]:
    return _question(qid, label, prompt, "single", [(f"o{i}", text) for i, text in enumerate(labels)])


OPENING = {"title": "Greenhouse opening plan", "questions": [
    _question("bench", "Bench", "Which bench should open first?", "single",
              [("west", "Open the west bench", "ready now"), ("east", "Open the east bench"), ("none", "Keep both closed")],
              "BENCH   FREE  LABEL\nEast      12  missing\nWest       8  ready\n\nEast → wide aisle\nWest → near the misting station\n\n"
              "Opening checklist\n1. Keep the main aisle clear.\n2. Check labels against inventory.\n3. Set out a watering tray.\n"
              "4. Leave the reserve bench closed.\n5. Record the opening time."),
    _question("signage", "Signage", "What should go on the opening sign?", "multi",
              [("hours", "Opening hours", "useful at the entrance"), ("aisle", "Aisle directions"), ("water", "Watering reminder")],
              "The sign has space for three short lines. Visitors enter from the west aisle. Keep staff instructions off the public sign."),
]}
PLAN = {"title": "Greenhouse opening plan", "questions": [
    _question("bench", "Bench", "Which bench should open first?", "single",
              [("west", "Open the west bench", "ready now"), ("east", "Open the east bench"), ("none", "Keep both closed")],
              "East has 12 free trays but its label is missing. West has 8 and is ready."),
    _question("signage", "Signage", "What should go on the opening sign?", "multi",
              [("hours", "Opening hours"), ("aisle", "Aisle directions"), ("water", "Watering reminder")]),
    _question("labels", "Labels", "How should the missing east label be handled?", "single",
              [("reprint", "Reprint it today"), ("tag", "Use a handwritten tag")]),
]}
MANY = {"title": "Spring opening checklist", "questions": [
    _tab("bench", "Bench", "Which bench opens first?", "West bench", "East bench", "Both"),
    _tab("signage", "Signage", "Which sign goes at the entrance?", "Opening hours", "Aisle directions", "Both"),
    _tab("irrigation", "Irrigation", "How should the trays be watered?", "Misting only", "Hand watering", "Timer"),
    _tab("lighting", "Lighting", "Which lighting schedule should run?", "Dawn to dusk", "Extended evening", "Natural only"),
    _tab("shifts", "Volunteer shifts", "How should the volunteer shifts be split?", "Two long shifts", "Four short shifts", "On demand"),
    _tab("supplies", "Supplies and deliveries", "Where should deliveries be left?", "Loading bay", "Potting room", "Front desk"),
    _tab("day", "Opening day", "What happens on opening day?", "Soft opening", "Ribbon cutting", "No event"),
    _tab("access", "Accessibility", "How should the main aisle be arranged?", "Wide aisle", "One-way loop", "Unchanged"),
    _tab("parking", "Parking", "Where should visitors park?", "Front lot", "Side street", "Shuttle from the station"),
    _tab("refresh", "Refreshments and seating", "What should be offered to visitors?", "Water only", "Tea and biscuits", "A small café corner"),
    _tab("safety", "Safety briefing", "Who gives the safety briefing?", "The greenhouse lead", "Each volunteer", "A printed sheet"),
    _tab("photo", "Photography", "Are visitors allowed to take photos?", "Everywhere", "Not in the potting room", "Not at all"),
    _tab("sale", "Plant sale", "How should the plant sale be run?", "One table at the exit", "Next to each bench", "No sale on day one"),
    _tab("closing", "Closing routine", "Who closes the greenhouse in the evening?", "The lead", "Two volunteers", "The night guard"),
]}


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
    line = f"{state} {name}" + (f" {json.dumps(detail)[:300]}" if detail is not None else "")
    print(line, flush=True)
    with (args.output / "driver.log").open("a", encoding="utf-8") as log:  # a private-desktop run has no console
        log.write(line + "\n")


class Case:
    def __init__(self, theme: str, size: str):
        self.theme, self.size = theme, size
        self.name = f"{theme}-{size}"
        self.width = capture.SIZES["wide" if size == "hidden" else size]
        self.dir = args.output / self.name
        self.shots = args.output / "native"
        self.crops = args.output / "crops"
        for directory in (self.shots, self.crops):
            directory.mkdir(exist_ok=True)
        self.app = capture.NativeApp(args.app, self.dir, Path(args.runtime).name)
        self.app.env["HERDR_TEST_INPUT"] = "1"
        self.pane = self.terminal = ""
        self.probe_log = f"{args.guest_output}/{self.name}-hub.jsonl"
        self.probe_pid: int | None = None
        self.session = f"{args.runtime}/sessions/{self.name}.jsonl"
        self.mark = 0
        self.requests0 = 0
        self.triggers = 0
        self.scale = 1.5
        self.frame: tuple[int, int] = (0, 0)
        self.socket = ""

    # --- App lifecycle ---------------------------------------------------------------------------------------------
    def open_session(self) -> None:
        wsl("sh", "-c", 'mkdir -p "$1/sessions" && cp "$2" "$3"', "sh", args.runtime, f"{args.runtime}/seed.jsonl", self.session)
        self.app.do("space.new", name="Ask form", tab="Ask", machine="", folder=f"{args.runtime}/work/preview",
                    argv=[args.pi, "--session", self.session, "--model", "lpt2253/scripted"])
        deadline = time.monotonic() + capture.STARTUP_SECONDS
        while time.monotonic() < deadline:
            world = self.app.call("ls")
            terminals = [term for space in world["spaces"] if space["name"] == "Ask form"
                         for tab in space["tabs"] for term in tab["terminals"]]
            if len(terminals) == 1:
                self.pane, self.terminal = terminals[0]["pane"], terminals[0]["terminal"]
                return
            time.sleep(0.2)
        raise RuntimeError("The Pi terminal did not open.")

    def labels(self) -> dict[str, str]:
        return capture.guest_labels(args.distro, args.runtime, self.terminal)

    def await_labels(self, predicate: Callable[[dict[str, str]], bool], what: str, timeout: float = 60) -> dict[str, str]:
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

    def start_fresh(self) -> None:
        capture.configure(self.app.profile, args.runtime, args.distro, THEMES[self.theme])
        shutil.copytree(args.output / "stage/mods/stereo-view", self.app.profile / "mods/stereo-view")
        self.app.start()
        self.open_session()
        capture.await_labels(args.distro, args.runtime, self.terminal, lambda labels: bool(labels.get("herdr.stereo.bridge")))
        self.app.close()
        shared = self.app.profile / "shared.json"
        data = json.loads(shared.read_text(encoding="utf-8"))
        data[f"stereo-view.rpc-split.v1:{self.pane}"] = json.dumps({"open": self.size != "hidden", "lastActivityWidth": self.width})
        capture.json_file(shared, data)
        self.start_app_gui_v2()

    def start_app_gui_v2(self, restart: bool = False) -> None:
        self.mark = time.time_ns() // 1_000_000
        self.app.start()
        if not restart:
            self.await_labels(capture.gui_available, "the managed Pi to report GUI v2 capability")
        else:
            try:
                self.await_labels(lambda l: l.get("herdr.view") == "gui-v2", "the restored GUI v2 view", 12)
            except RuntimeError:
                pass
        if self.await_labels(lambda _: True, "the pane labels", 30).get("herdr.view") != "gui-v2":
            self.app.do("pane.view", pane=self.pane, view="gui-v2")
        self.await_labels(lambda l: l.get("herdr.view") == "gui-v2" and bool(l.get("herdr.rpc")), "the GUI v2 view and its RPC socket")
        self.wait_probe(lambda p: bool(p.get("ready") and p.get("activity")) and bool((p.get("asks") or {}).get("connected")),
                        "the view to report ready with the ask channel connected", 60)

    # --- the view's own report (staged probe in app.log) -----------------------------------------------------------
    def probe(self) -> dict[str, Any]:
        log = self.dir / "app.log"
        if not log.exists():
            return {}
        for line in reversed(log.read_bytes()[-400_000:].splitlines()):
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
        raise RuntimeError(f"Timed out waiting for {what}; last probe: {json.dumps(value)[:700]}")

    # --- the hub's truth, through a second read-only view in WSL -----------------------------------------------------
    def start_hub_probe(self) -> None:
        socket = json.loads(self.await_labels(lambda l: bool(l.get("herdr.rpc")), "the RPC socket label", 30)["herdr.rpc"])["socket"]
        self.socket = socket
        subprocess.Popen([str(WSL), "-d", args.distro, "--exec", "node", f"{args.scripts}/probe-client.mjs", socket, self.probe_log],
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

    def hub_flow(self, title: str) -> dict[str, Any] | None:
        latest = None
        for record in self.hub_records():
            if record["type"] == "ask.flow" and record["flow"].get("title") == title:
                latest = record["flow"]
            elif record["type"] == "ask.snapshot":
                for flow in record["flows"]:
                    if flow.get("title") == title:
                        latest = flow
        return latest

    def hub_closed(self, flow_id: str) -> list[dict[str, Any]]:
        return [r for r in self.hub_records() if r["type"] == "ask.closed" and r["flowId"] == flow_id]

    def cut_extension(self) -> None:
        wsl("node", f"{args.scripts}/cut-client.mjs", self.socket, timeout=30)

    # --- the agent: the saved Pi session and the model request log ----------------------------------------------------
    def session_lines(self) -> list[dict[str, Any]]:
        try:
            text = wsl("cat", self.session)
        except RuntimeError:
            return []
        out = []
        for line in text.splitlines():
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                continue
        return out

    def ask_results(self) -> list[str]:
        """The text of every ask_user tool result in the saved session."""
        results = []
        for line in self.session_lines():
            message = line.get("message") or {}
            if message.get("role") == "toolResult" and message.get("toolName") == "ask_user":
                content = message.get("content")
                results.append(content if isinstance(content, str) else "".join(b.get("text", "") for b in content or [] if isinstance(b, dict)))
        return results

    def user_messages(self) -> int:
        return sum(1 for line in self.session_lines() if (line.get("message") or {}).get("role") == "user")

    def requests(self) -> int:
        return len([line for line in wsl("cat", f"{args.runtime}/requests.log").splitlines() if line.strip()])

    def settle_agent(self, expected_requests: int | None = None) -> None:
        deadline = time.monotonic() + 25
        want = expected_requests if expected_requests is not None else 2 * self.triggers
        while time.monotonic() < deadline and self.requests() - self.requests0 < want:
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

    def hub_items(self) -> dict[str, dict[str, Any]]:
        probe = self.probe()
        return {i["id"]: i for i in (probe.get("terminals") or {}).get("items", [])}

    def launch_shell(self, name: str, body: str) -> None:
        marker = f"finish-{name}"
        command = f'echo "> {name}"; i=0; while [ ! -e {marker} ]; do i=$((i+1)); echo "{body} $i"; sleep 1; done; echo "{name} stopped"'
        wsl("rm", "-f", f"{args.runtime}/work/preview/{marker}")
        listed = lambda: any(i.get("name") == name and i.get("status") == "running" and len(i.get("tail") or []) >= 2
                             for i in self.hub_items().values())
        self.trigger("bash", {"command": command, "background": True, "name": name}, listed, f"the view to list {name}")
        self.settle_agent()

    # --- pictures ----------------------------------------------------------------------------------------------------
    def geometry(self) -> None:
        """Frame size, scale and the crop box of the Activity column, from the first native frame of this case."""
        dpi = self.app.window.user.GetDpiForWindow(self.app.window.hwnd)
        self.scale = dpi / 96 if dpi else 1.5

    def shot(self, label: str, full: bool = False) -> Path:
        """A native frame, and its 1:1 crop: the Activity column (width + divider, at the right edge) or, with `full`, the pane."""
        target = self.shots / f"{self.name}-{label}.png"
        self.app.shot(target)
        size = tuple(int(v) for v in wsl("identify", "-format", "%w %h", f"{args.guest_output}/native/{target.name}").split())
        self.frame = (size[0], size[1])
        top = round(CHROME_DIP * self.scale)
        pane_height = size[1] - top
        width = size[0] if full or self.size == "hidden" else min(size[0], round((self.width + DIVIDER_DIP) * self.scale))
        wsl("convert", f"{args.guest_output}/native/{target.name}", "-crop", f"{width}x{pane_height}+{size[0] - width}+{top}", "+repage",
            f"{args.guest_output}/crops/{target.name}")
        return self.crops / target.name

    def region_differs(self, first: str, second: str, region: str) -> int:
        """Differing pixels (2% fuzz) of one region of two full native frames, `region` = WxH+X+Y in native pixels."""
        script = ('convert "$1" -crop "$3" +repage /tmp/lpt2297-a.png && convert "$2" -crop "$3" +repage /tmp/lpt2297-b.png && '
                  'compare -metric AE -fuzz 2% /tmp/lpt2297-a.png /tmp/lpt2297-b.png null: 2>&1; true')
        result = wsl("sh", "-c", script, "sh", f"{args.guest_output}/native/{first}", f"{args.guest_output}/native/{second}", region)
        return int(float(result.strip().split()[0]))

    # --- input: posted to this App's own window; controls found by the accessibility names of its elements -------------
    def uia(self, pattern: str) -> list[dict[str, Any]]:
        """Visible controls of this window whose accessible name matches `pattern` (-like): name and client-pixel rectangle."""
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
    Write-Output ('{{0}} {{1}} {{2}} {{3}} {{4}}' -f [int]$b.Left, [int]$b.Top, [int]$b.Right, [int]$b.Bottom, $element.Name)
}}
"""
        result = subprocess.run([str(POWERSHELL), "-NoProfile", "-NonInteractive", "-Command", command], check=True, capture_output=True,
                                text=True, encoding="utf-8", timeout=40, creationflags=subprocess.CREATE_NO_WINDOW)
        found = []
        for line in result.stdout.splitlines():
            left, top, right, bottom, name = line.split(" ", 4)
            low, high = wintypes.POINT(int(left), int(top)), wintypes.POINT(int(right), int(bottom))
            window.user.ScreenToClient(window.hwnd, ctypes.byref(low))
            window.user.ScreenToClient(window.hwnd, ctypes.byref(high))
            found.append({"left": low.x, "top": low.y, "right": high.x, "bottom": high.y, "name": name.strip()})
        return found

    def uia_retry(self, pattern: str, want: Callable[[list[dict[str, Any]]], bool] = bool, timeout: float = 12) -> list[dict[str, Any]]:
        """UI Automation sometimes answers with an empty tree right after a repaint: ask again until `want` holds."""
        deadline = time.monotonic() + timeout
        found: list[dict[str, Any]] = []
        while time.monotonic() < deadline:
            found = self.uia(pattern)
            if want(found):
                return found
            time.sleep(0.5)
        return found

    def client_width(self) -> int:
        rect = wintypes.RECT()
        self.app.window.user.GetClientRect(self.app.window.hwnd, ctypes.byref(rect))
        return rect.right

    def client_height(self) -> int:
        rect = wintypes.RECT()
        self.app.window.user.GetClientRect(self.app.window.hwnd, ctypes.byref(rect))
        return rect.bottom

    def click_named(self, pattern: str) -> dict[str, Any]:
        found = self.uia_retry(pattern, lambda f: len(f) == 1, 10)
        if len(found) != 1:
            raise RuntimeError(f"Expected one visible control named {pattern!r}; found {found}")
        box = found[0]
        self.click_box(box)
        return box

    def click_box(self, box: dict[str, Any]) -> None:
        self.app.window.click(((box["left"] + box["right"]) // 2, (box["top"] + box["bottom"]) // 2))

    def key(self, keys: str) -> None:
        """Keys through the App's test surface (`ui.key`, keys.json syntax): the same dispatch as OS key messages."""
        self.app.do("ui.key", keys=keys, settle_ms=350)

    def type(self, text: str) -> None:
        """Characters through the App's test surface (`ui.key text=`): real key input into whatever has keyboard focus."""
        self.app.do("ui.key", text=text, settle_ms=350)

    def flow_ids(self, title: str) -> list[str]:
        ids: list[str] = []
        for record in self.hub_records():
            flows = [record["flow"]] if record["type"] == "ask.flow" else record.get("flows", []) if record["type"] == "ask.snapshot" else []
            for flow in flows:
                if flow.get("title") == title and flow["flowId"] not in ids:
                    ids.append(flow["flowId"])
        return ids

    def open_form(self, fixture: dict[str, Any]) -> str:
        """The scripted agent calls ask_user with `fixture`; waits for the form. Returns the new flow's id."""
        known = set(self.flow_ids(fixture["title"]))
        found: list[str] = []

        def seen() -> bool:
            found[:] = [i for i in self.flow_ids(fixture["title"]) if i not in known]
            return bool(found)

        self.trigger("ask_user", fixture, seen, f"the hub to announce {fixture['title']}")
        self.wait_probe(form_open, "the form to open", 25)
        time.sleep(0.8)
        return found[0]

    def closed_record(self, flow_id: str, timeout: float = 30) -> dict[str, Any] | None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            records = self.hub_closed(flow_id)
            if records:
                return records[0] if len(records) == 1 else {"outcome": "MANY", "records": records}
            time.sleep(0.4)
        return None

    def last_result_message(self) -> dict[str, Any]:
        """The newest ask_user tool-result message of the saved session (text and details)."""
        found: dict[str, Any] = {}
        for line in self.session_lines():
            message = line.get("message") or {}
            if message.get("role") == "toolResult" and message.get("toolName") == "ask_user":
                found = message
        return found

    def focused_id(self) -> str:
        """The id of the form control that has keyboard focus ('' when none), from the view's own probe (`FocusHandle.is_focused`)."""
        time.sleep(0.6)
        state = ask_state(self.probe())
        self.focus_controls = state.get("focusControls")
        return str(state.get("focused") or "")

    def tab_to(self, control: str, limit: int = 30, anchor: str = "") -> list[str]:
        """Press Tab until the form control with id `control` has focus; returns the ids visited ('' = focus elsewhere)."""
        trail: list[str] = []
        if anchor and not self.focused_id():
            # Keyboard focus is outside the form (the window opens with none on it): put it on a form control the way a reader
            # does, with clicks on the header arrows. They wrap around, so "Previous question|Next question" leaves the form on
            # the same question with focus on the Next question arrow, from where Tab walks on to the first option.
            for name in anchor.split("|"):
                self.click_named(name)
                trail.append(f"click:{self.focused_id()}")
        for _ in range(limit):
            self.key("tab")
            focused = self.focused_id()
            trail.append(focused)
            if focused == control:
                break
        return trail

    def post_key(self, vk: int) -> None:
        window = self.app.window
        scan = window.user.MapVirtualKeyW(vk, 0)
        for message, flags in ((0x0100, 0x00000001), (0x0101, 0xC0000001)):   # WM_KEYDOWN, WM_KEYUP
            if window.owner(window.hwnd) != window.pid:
                raise RuntimeError("Refusing input: test window ownership changed.")
            window.user.PostMessageW(window.hwnd, message, vk, flags | (scan << 16))
            time.sleep(0.05)
        time.sleep(0.25)

    def type_text(self, text: str) -> None:
        window = self.app.window
        for char in text:
            if window.owner(window.hwnd) != window.pid:
                raise RuntimeError("Refusing input: test window ownership changed.")
            window.user.PostMessageW(window.hwnd, 0x0102, ord(char), 1)
            time.sleep(0.03)
        time.sleep(0.3)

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


# --- reading the probe ---------------------------------------------------------------------------------------------

def occupant(probe: dict[str, Any], ident: str) -> dict[str, Any]:
    dock = probe.get("dock")
    if not isinstance(dock, dict):
        return {}
    return next((o for o in dock.get("occupants", []) if o.get("id") == ident), {})


def ask_state(probe: dict[str, Any]) -> dict[str, Any]:
    return occupant(probe, "ask")


def terminals_state(probe: dict[str, Any]) -> dict[str, Any]:
    return occupant(probe, "terminals")


def form_open(probe: dict[str, Any]) -> bool:
    return ask_state(probe).get("visible") is True and ask_state(probe).get("flowId") is not None


def form_closed(probe: dict[str, Any]) -> bool:
    return ask_state(probe).get("visible") is False


def check_no_overflow(case: Case, label: str, probe: dict[str, Any]) -> None:
    """Every control of the form and of the strip lies inside the pane; in Activity inside the Activity column."""
    width = case.client_width()
    pane_left = 0 if probe.get("placement") == "chat" else width - round(case.width * case.scale)
    boxes = (case.uia_retry("Cancel blocking form", bool, 6) + case.uia("*, go to another question") +
             case.uia("Add *note*") + case.uia("Edit *note*") + case.uia("Write your own*") +
             case.uia("Skip") + case.uia("Next") + case.uia("*answers*") + case.uia("Cancel form*"))
    outside = [box for box in boxes if box["left"] < pane_left - 1 or box["right"] > width + 1]
    check(f"[{case.name}] {label}: every control of the form lies inside the pane (no overflow)", bool(boxes) and not outside,
          {"controls": len(boxes), "pane": [pane_left, width], "outside": outside[:3]})


# --- slice Q scenarios --------------------------------------------------------------------------------------------------

def ask(case: Case) -> dict[str, Any]:
    return ask_state(case.probe())


def present(case: Case, pattern: str, timeout: float = 6) -> bool:
    return bool(case.uia_retry(pattern, bool, timeout))


def absent(case: Case, pattern: str, timeout: float = 2) -> bool:
    return not case.uia_retry(pattern, bool, timeout)


def check_editor_target(case: Case, kind: str, step: int | None) -> None:
    """Do not type if a form shortcut, not the editor, would receive the keys."""
    state = ask(case)
    if state.get("editor") != kind or state.get("step") != step or state.get("focused") not in (None, "rpc-ask-editor"):
        raise RuntimeError(f"Refusing editor input: wanted {kind} on step {step}, got {state}")


def editor_action_box(case: Case, pattern: str, kind: str, when: str) -> dict[str, Any] | None:
    """Reject an action clipped by the fixed footer, even if UIA reports its bounds."""
    controls = case.uia_retry(pattern, lambda f: len(f) == 1, 6)
    regular = case.uia("Skip") + case.uia("Next") + case.uia("Cancel form*") + case.uia("Submit answers*")
    client = [case.client_width(), case.client_height()]
    footer_top = min((item["top"] for item in regular), default=client[1])
    box = controls[0] if len(controls) == 1 else None
    visible = (box is not None and 0 <= box["top"] < box["bottom"] <= min(footer_top + 1, client[1])
               and 0 <= box["left"] < box["right"] <= client[0])
    check(f"[{case.name}] the {kind} editor action ({pattern}) is visible above the footer {when}", visible,
          {"save": controls[:1], "footerTop": footer_top, "client": client})
    return box if visible else None


def check_editor_tab_order(case: Case) -> None:
    """The option note sits between Write your own and Save in the dock's Tab order."""
    case.key("tab")
    focused = case.focused_id()
    check(f"[{case.name}] Tab moves from the note field to Save", focused == "rpc-ask-save", {"focused": focused})
    if focused == "rpc-ask-save":
        case.key("shift-tab")  # Return to the field before testing its reverse binding.
    case.key("shift-tab")
    focused = case.focused_id()
    check(f"[{case.name}] Shift+Tab moves from the note field to Write your own", focused == "rpc-ask-option-3", {"focused": focused})


def write_note(case: Case, opener: str, kind: str, text: str, close: str, frame: str | None = None, enter_check: bool = False) -> list[str]:
    """Open an editor with its button, type with real keys, close it (`close` is a button name, or "escape"), and report problems."""
    problems: list[str] = []
    step = ask(case).get("step")
    case.click_named(opener)
    try:
        case.wait_probe(lambda p: ask_state(p).get("editor") == kind, f"the {kind} editor to open", 8)
    except RuntimeError as error:
        return [str(error)[:200]]
    time.sleep(0.5)
    save_pattern = close if close != "escape" else "Save*"
    editor_action_box(case, save_pattern, kind, "after opening")
    check_editor_target(case, kind, step)
    if enter_check:
        first, second = text.split("|", 1)
        case.type(first)
        case.key("enter")
        check_editor_target(case, kind, step)
        case.type(second)
    else:
        case.type(text)
    check_editor_target(case, kind, step)
    if frame:
        case.shot(frame)
    if enter_check:
        check_editor_tab_order(case)
    box = editor_action_box(case, save_pattern, kind, "after typing")
    if close == "escape":
        case.key("escape")
    elif box:
        case.click_box(box)
    else:
        raise RuntimeError(f"Refusing to click {close!r}: the editor action is clipped after typing.")
    try:
        case.wait_probe(lambda p: ask_state(p).get("editor") is None and ask_state(p).get("step") == step,
                        "the editor to close without moving to another step", 8)
    except RuntimeError:
        problems.append(f"the editor did not close with {close}")
    return problems


def answered_asserts(case: Case, label: str, flow: str, before: dict[str, int], outcome: str, must: list[str], must_not: list[str]) -> str:
    """The flow closed once with `outcome`; the agent got exactly one ask_user tool result without a prompt; returns its text."""
    closed = case.closed_record(flow, 40)
    check(f"[{case.name}] [{label}] exactly one closing record, outcome {outcome}", bool(closed) and closed.get("outcome") == outcome, closed)
    case.settle_agent(before["requests"] - case.requests0 + 2)
    results = case.ask_results()[before["results"]:]
    text = results[0] if results else ""
    check(f"[{case.name}] [{label}] the agent got exactly one real tool result", len(results) == 1, {"count": len(results)})
    # An answer costs the second model request (the tool result goes back to the model); a cancellation may end the turn instead.
    spent = case.requests() - before["requests"]
    check(f"[{case.name}] [{label}] the answer cost at most one model request and no prompt (no user message besides the scripted call)",
          (spent == 2 if outcome == "answered" else spent in (1, 2)) and case.user_messages() - before["users"] == 1,
          {"requests": spent, "userMessages": case.user_messages() - before["users"]})
    missing = [item for item in must if item not in text]
    leaked = [item for item in must_not if item in text]
    check(f"[{case.name}] [{label}] the tool result carries what was written and chosen", not missing, {"missing": missing, "result": text[:1500]})
    check(f"[{case.name}] [{label}] the tool result leaves out what must not travel", not leaked, {"leaked": leaked})
    out = args.output / "results"
    out.mkdir(exist_ok=True)
    (out / f"{case.name}-{label.replace(' ', '-')}.json").write_text(json.dumps(case.last_result_message(), indent=1), encoding="utf-8")
    probe = case.wait_probe(form_closed, "the form to disappear", 15)
    check(f"[{case.name}] [{label}] the form is gone", form_closed(probe), ask_state(probe))
    return text


def before_state(case: Case) -> dict[str, int]:
    return {"requests": case.requests(), "results": len(case.ask_results()), "users": case.user_messages()}


def press_twice(case: Case, first: str, second: str, guard: str, label: str, frame: str | None = None) -> None:
    """A Review action: the first press only asks to confirm (nothing sent), the second one acts. Never retried."""
    case.click_named(first)
    case.wait_probe(lambda p: ask_state(p).get("guard") == guard, f"the confirmation {guard}", 10)
    time.sleep(0.5)
    flow = ask(case).get("flowId")
    check(f"[{case.name}] [{label}] the first press asks to confirm and does not close the flow", bool(flow) and not case.hub_closed(flow), None)
    if frame:
        case.shot(frame)
    case.click_named(second)


def scenario_notes(case: Case) -> None:
    """One single and one multiple question: notes, a custom answer, the type change, Review notes, Submit."""
    n = case.name
    before = before_state(case)
    flow = case.open_form(OPENING)
    probe = case.probe()
    check_no_overflow(case, "notes", probe)
    case.shot("q1-question")
    names = {name: present(case, name, 8) for name in ("Add question note", "Add note for Open the west bench", "Add note for Open the east bench",
                                                       "Open the west bench*", "Write your own*", "Allow multiple", "Skip", "Next")}
    check(f"[{n}] [notes] the question has the note buttons, the type toggle, the own-answer row, Skip and Next", all(names.values()), names)
    # Keyboard: Tab order and rings (real key input).
    trail = case.tab_to("rpc-ask-note", anchor="Previous question|Next question")
    check(f"[{n}] [notes] Tab reaches the question's note button", trail[-1:] == ["rpc-ask-note"], {"trail": trail})
    case.shot("q1-focus-note")
    order: list[str] = []
    for _ in range(14):
        case.key("tab")
        order.append(case.focused_id())
    wanted = ["rpc-ask-type", "rpc-ask-option-0", "rpc-ask-option-note-0", "rpc-ask-option-3", "rpc-ask-skip", "rpc-ask-continue"]
    check(f"[{n}] [notes] Tab walks type toggle, options with their note buttons, the own-answer row, Skip and Next", all(w in order for w in wanted), {"order": order})
    trail = case.tab_to("rpc-ask-option-3", limit=40, anchor="Previous question|Next question")
    case.shot("q1-focus-own")
    check(f"[{n}] [notes] Tab reaches the Write your own row", trail[-1:] == ["rpc-ask-option-3"], {"trail": trail[-4:]})
    # Pointer and typing.
    case.click_named("Open the west bench*")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 1, "the pick", 10)
    case.shot("q1-pick")
    problems = write_note(case, "Add note for Open the east bench", "option",
                          "East has 12 free trays but the label is missing; the aisle is wide enough for two carts.|Ask Dana to reprint the label first.",
                          "Save", frame="q1-option-editor", enter_check=True)
    check(f"[{n}] [notes] a note on an unselected option: editor opens in view, Enter makes a new line, Save closes it", not problems, problems)
    check(f"[{n}] [notes] the saved note shows on its button (Edit note) and the option stays unselected",
          present(case, "Edit note for Open the east bench") and present(case, "Open the east bench"), None)
    for opener, text in (("Add note for Open the west bench", "Ready now. I will confirm the misting schedule with the lead before Monday."),
                         ("Add note for Keep both closed", "Only if the delivery is late.")):
        problems = write_note(case, opener, "option", text, "Save")
        check(f"[{n}] [notes] option note {opener[-20:]}", not problems, problems)
    problems = write_note(case, "Add question note", "question",
                          "Both benches are workable. Visitors should see labeled plants on day one, so I would rather delay the east bench than open it unlabeled.",
                          "escape")
    check(f"[{n}] [notes] a question note typed and closed with Escape (Escape saves)", not problems and present(case, "Edit question note"), problems)
    focused = case.focused_id()
    check(f"[{n}] [notes] after Escape focus returns to the note button that opened the editor", focused == "rpc-ask-note", {"focused": focused})
    case.shot("q1-notes")
    # Next question: multiple, with the type change and the own answer.
    case.click_named("Next")
    case.wait_probe(lambda p: ask_state(p).get("step") == 1, "the second question", 10)
    case.shot("q1-signage")
    case.click_named("Opening hours*")
    case.click_named("Aisle directions*")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 2, "both questions to have an answer", 10)
    case.click_named("Allow only one")
    case.wait_probe(lambda p: ask_state(p).get("guard") == "type", "the type confirmation", 8)
    check(f"[{n}] [notes] switching a multiple question with two choices to one answer asks first (button says Confirm switch)",
          present(case, "Confirm switch") and present(case, "Aisle directions, selected"), None)
    case.shot("q1-type-confirm")
    case.click_named("Confirm switch")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 1, "the signage options to clear", 8)
    check(f"[{n}] [notes] confirming clears the chosen options and the toggle offers Allow multiple again",
          present(case, "Allow multiple") and absent(case, "*, selected"), None)
    case.click_named("Allow multiple")
    case.click_named("Opening hours*")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 2, "both questions to have an answer", 10)
    case.click_named("Write your own*")
    case.wait_probe(lambda p: ask_state(p).get("editor") == "custom", "the custom editor", 8)
    time.sleep(0.5)
    check_editor_target(case, "custom", 1)
    editor_action_box(case, "Save & continue", "custom", "after opening")
    case.type("A QR code that links to the plan")
    check_editor_target(case, "custom", 1)
    case.shot("q1-own-editor")
    box = editor_action_box(case, "Save & continue", "custom", "after typing")
    if not box:
        raise RuntimeError("Refusing to click Save & continue: the editor action is clipped after typing.")
    case.click_box(box)
    case.wait_probe(lambda p: ask_state(p).get("step") == 2, "Review", 10)
    check(f"[{n}] [notes] Save & continue on the own answer saves it and goes on to Review (both questions answered)", ask(case).get("answered") == 2, ask(case))
    case.shot("q1-review")
    for opener, text in (("*note with answers", "Thanks. Please send the final plan to the lead when you are done."),
                         ("*note if cancelled", "If I cancel, keep my notes and do not open any bench.")):
        problems = write_note(case, opener, "comment", text, "Save note")
        check(f"[{n}] [notes] Review note {opener}", not problems, problems)
    case.shot("q1-review-notes")
    press_twice(case, "Submit answers*", "Confirm submit*", "review:submit", "submit", "q1-review-confirm")
    answered_asserts(case, "notes", flow, before, "answered",
                     ["Open the west bench", "Ready now. I will confirm", "East has 12 free trays", "Ask Dana to reprint", "Only if the delivery is late",
                      "Both benches are workable", "A QR code that links to the plan", "Opening hours", "Thanks. Please send the final plan"],
                     ["If I cancel, keep my notes"])


def scenario_skips(case: Case) -> None:
    """Skip with the button and with the key, the counter, the menu without skipped questions, Review and Cancel with a comment."""
    n = case.name
    before = before_state(case)
    flow = case.open_form(PLAN)
    case.click_named("Skip")
    case.wait_probe(lambda p: ask_state(p).get("skipped") == 1 and ask_state(p).get("step") == 1, "the skip", 10)
    case.shot("q2-skipped")
    check(f"[{n}] [skips] Skip moves on to the next question", ask(case).get("step") == 1, ask(case))
    case.key("t")   # focus is on the header's Next question arrow after a step change: the key handler of every control sees it
    time.sleep(0.8)
    check(f"[{n}] [skips] t changes the type of the question (multiple to one answer)", present(case, "Allow multiple") and absent(case, "Allow only one"), None)
    case.key("t")
    time.sleep(0.8)
    check(f"[{n}] [skips] t again changes it back", present(case, "Allow only one"), None)
    case.key("d")
    case.wait_probe(lambda p: ask_state(p).get("skipped") == 2 and ask_state(p).get("step") == 2, "the key d to skip", 10)
    check(f"[{n}] [skips] d skips the question", ask(case).get("skipped") == 2, ask(case))
    case.click_named("Use a handwritten tag*")
    case.click_named("Next")
    case.wait_probe(lambda p: ask_state(p).get("step") == 3, "Review", 10)
    case.shot("q2-review-skipped")
    case.click_named("Review, go to another question")
    case.wait_probe(lambda p: ask_state(p).get("jump") is True, "the question menu", 8)
    check(f"[{n}] [skips] the question menu lists only the question that is left and Review",
          present(case, "Labels*") and present(case, "Review, current") and absent(case, "Bench*") and absent(case, "Signage*"), None)
    case.shot("q2-jump-skipped")
    case.key("escape")
    case.wait_probe(lambda p: ask_state(p).get("jump") is False, "Escape to close the menu", 8)
    check(f"[{n}] [skips] Escape closes the menu first and does not dismiss the form", ask(case).get("visible") is True and not case.hub_closed(flow), ask(case))
    # A click on a menu row must navigate (the row must be on top of the form's body).
    case.click_named("Review, go to another question")
    case.wait_probe(lambda p: ask_state(p).get("jump") is True, "the question menu", 8)
    case.click_named("Labels, answered")
    time.sleep(1.0)
    step = ask(case).get("step")
    check(f"[{n}] [skips] a click on a row of the question menu goes to that question", step == 2, {"step": step, "state": ask(case)})
    for _ in range(6):    # whatever the click did, get back to Review for the rest of the scenario
        if ask(case).get("step") == 3 and ask(case).get("jump") is False:
            break
        if ask(case).get("jump"):
            case.key("escape")
        else:
            case.click_named("Next question")
        time.sleep(0.8)
    problems = write_note(case, "*note if cancelled", "comment", "Order placed by phone, so no bench decision is needed today.", "Save note")
    check(f"[{n}] [skips] Note if cancelled written", not problems, problems)
    press_twice(case, "Cancel form*", "Confirm cancel*", "review:cancel", "cancel", "q2-cancel-confirm")
    answered_asserts(case, "cancel", flow, before, "cancelled", ["Order placed by phone"], ["handwritten tag"])


def scenario_all_skipped(case: Case) -> None:
    n = case.name
    before = before_state(case)
    flow = case.open_form(PLAN)
    for _ in range(3):
        case.click_named("Skip")
        time.sleep(0.5)
    case.wait_probe(lambda p: ask_state(p).get("skipped") == 3 and ask_state(p).get("step") == 3, "all three skips", 12)
    check(f"[{n}] [all-skipped] skipping every question lands on Review with nothing answered", ask(case).get("answered") == 0, ask(case))
    case.shot("q3-all-skipped")
    press_twice(case, "Submit answers*", "Confirm submit*", "review:submit", "submit")
    answered_asserts(case, "all-skipped", flow, before, "answered", ["Bench", "Signage", "Labels"], [])


def scenario_types(case: Case) -> None:
    """A single question presented as multiple: the agent's result says which type was presented."""
    n = case.name
    before = before_state(case)
    flow = case.open_form(PLAN)
    case.click_named("Allow multiple")
    case.click_named("Open the west bench*")
    case.click_named("Open the east bench*")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 1, "two picks", 10)
    check(f"[{n}] [types] a single question changed to Allow multiple takes two choices", present(case, "Open the west bench, selected") and present(case, "Open the east bench, selected"), None)
    case.click_named("Next")
    case.click_named("Skip")
    case.click_named("Skip")
    case.wait_probe(lambda p: ask_state(p).get("step") == 3, "Review", 10)
    press_twice(case, "Submit answers*", "Confirm submit*", "review:submit", "submit")
    text = answered_asserts(case, "types", flow, before, "answered", ["Open the west bench", "Open the east bench"], [])
    details = json.dumps(case.last_result_message().get("details", {}))
    check(f"[{n}] [types] the result tells that the question was presented as multiple", "presentedType" in details and "multi" in details, details[:400])
    del text


def jump_state(case: Case, action: str, step: int, focus: str, counts: tuple[int, int], *, opened: bool) -> dict[str, Any]:
    """Record the native focus target separately from the active question and draft."""
    def matches(state: dict[str, Any]) -> bool:
        return state.get("visible") is True and state.get("jump") is opened and state.get("step") == step and state.get("focused") == focus

    try:
        state = ask_state(case.wait_probe(lambda p: matches(ask_state(p)), f"the menu state after {action}", 5))
    except RuntimeError:
        state = ask(case)
    detail = {key: state.get(key) for key in ("jump", "step", "focused", "answered", "skipped")}
    ok = matches(state) and (state.get("answered"), state.get("skipped")) == counts
    check(f"[{case.name}] [many] {action}: focus {focus}, menu {'open' if opened else 'closed'}, step {step + 1}, no answer changes",
          ok, detail)
    return state


def move_jump(case: Case, moves: list[tuple[str, int]], step: int, counts: tuple[int, int]) -> None:
    for key, index in moves:
        case.key(key)
        focus = f"rpc-ask-jump-{index}"
        state = jump_state(case, key, step, focus, counts, opened=True)
        if state.get("jump") is not True or state.get("focused") != focus or state.get("step") != step:
            raise RuntimeError(f"Cannot continue from the wrong menu target after {key}: {state}")


def check_jump_revealed(case: Case, target: str) -> None:
    """Check native UIA geometry; the frame also records the real scroll viewport and focus ring."""
    menu = case.uia("Questions and review")
    crumb = case.uia("*, go to another question")
    rows = case.uia_retry(target)
    box = menu[0] if len(menu) == 1 else None
    top = box["top"] if box else (crumb[0]["bottom"] if len(crumb) == 1 else 0)
    bottom = box["bottom"] if box else case.client_height()
    left, right = (box["left"], box["right"]) if box else (0, case.client_width())
    visible = any(left <= row["left"] < row["right"] <= right and top <= row["top"] < row["bottom"] <= bottom for row in rows)
    check(f"[{case.name}] [many] the menu reveals {target!r}", visible,
          {"row": rows, "menu": menu, "bounds": [left, top, right, bottom]})


def scenario_many(case: Case) -> None:
    """Fourteen questions: the menu from the crumb, jumping, check marks, Review, no overflow, the Escape order."""
    n = case.name
    before = before_state(case)
    flow = case.open_form(MANY)
    initial = ask(case)
    check(f"[{n}] [many] the form opens on the first of fourteen questions with no answers",
          initial.get("step") == 0 and initial.get("answered") == 0, initial)
    empty = (0, 0)
    one_answer = (1, 0)
    crumb = "rpc-ask-jump"
    case.click_named("Bench, go to another question")
    jump_state(case, "open on Bench", 0, "rpc-ask-jump-0", empty, opened=True)
    check_no_overflow(case, "menu", case.probe())
    case.shot("q5-jump")
    check_jump_revealed(case, "Bench, current")
    move_jump(case, [("up", 14)], 0, empty)
    case.shot("q5-jump-wrap-review")
    check_jump_revealed(case, "Review")
    move_jump(case, [("down", 0), ("end", 14), ("home", 0)], 0, empty)
    case.shot("q5-jump-home")
    check_jump_revealed(case, "Bench, current")

    for key in ("escape", "tab", "shift-tab"):
        case.key(key)
        closed = jump_state(case, key, 0, crumb, empty, opened=False)
        if closed.get("jump") or closed.get("focused") != crumb:
            case.shot(f"q5-jump-close-{key}-failed")
        if closed.get("step") != 0 or closed.get("visible") is not True:
            raise RuntimeError(f"{key} left the current form: {closed}")
        if closed.get("jump"):  # record the failure, then close with the still-visible crumb before testing the next key
            case.click_named("Bench, go to another question")
            case.wait_probe(lambda p: ask_state(p).get("jump") is False, "the menu closed by its crumb", 8)
        case.click_named("Bench, go to another question")
        jump_state(case, f"reopen after {key}", 0, "rpc-ask-jump-0", empty, opened=True)

    row = case.click_named("Irrigation*")
    jumped = jump_state(case, "click Irrigation", 2, crumb, empty, opened=False)
    click_only_navigates = (jumped.get("answered"), jumped.get("skipped")) == empty
    check(f"[{n}] [many] clicking a jump row does not pick or skip an answer underneath it",
          click_only_navigates, {"jumpRow": row, "state": jumped})
    if not click_only_navigates:
        case.shot("q5-unexpected-answer")
    if jumped.get("jump") is not False or jumped.get("step") != 2:
        raise RuntimeError(f"Click did not navigate to Irrigation: {jumped}")

    case.click_named("Irrigation, go to another question")
    jump_state(case, "open on Irrigation", 2, "rpc-ask-jump-2", empty, opened=True)
    move_jump(case, [("end", 14)], 2, empty)
    check_jump_revealed(case, "Review")
    move_jump(case, [("up", index) for index in range(13, 9, -1)], 2, empty)
    check_jump_revealed(case, "Safety briefing")
    case.key("enter")
    safety = jump_state(case, "Enter on Safety briefing", 10, crumb, empty, opened=False)
    if safety.get("jump") is not False or safety.get("step") != 10:
        raise RuntimeError(f"Enter did not navigate to Safety briefing: {safety}")
    case.shot("q5-jumped")
    answered_before_pick = safety.get("answered", 0)
    case.click_named("The greenhouse lead*")
    case.wait_probe(lambda p: ask_state(p).get("answered") == answered_before_pick + 1, "the pick", 10)
    case.click_named("Safety briefing, go to another question")
    jump_state(case, "open on answered Safety briefing", 10, "rpc-ask-jump-10", one_answer, opened=True)
    check_jump_revealed(case, "Safety briefing, answered, current")
    case.shot("q5-jump-answered")
    move_jump(case, [("end", 14)], 10, one_answer)
    case.key("enter")
    jump_state(case, "Enter on Review", 14, crumb, one_answer, opened=False)
    check_no_overflow(case, "review14", case.probe())
    case.shot("q5-review14")

    # Escape closes the editor before it asks to dismiss a form with a draft.
    case.click_named("Review, go to another question")
    jump_state(case, "open on Review", 14, "rpc-ask-jump-14", one_answer, opened=True)
    check_jump_revealed(case, "Review, current")
    case.shot("q5-jump-review-current")
    move_jump(case, [("up", 13)], 14, one_answer)
    case.key("enter")
    jump_state(case, "Enter on Closing routine", 13, crumb, one_answer, opened=False)
    case.wait_probe(lambda p: ask_state(p).get("step") == 13 and ask_state(p).get("jump") is False, "the last question", 8)
    case.click_named("Add question note")
    case.wait_probe(lambda p: ask_state(p).get("editor") == "question", "the editor", 8)
    time.sleep(0.5)
    check_editor_target(case, "question", 13)
    case.type("Escape order check")
    check_editor_target(case, "question", 13)
    case.key("escape")
    case.wait_probe(lambda p: ask_state(p).get("editor") is None, "Escape to close the editor", 8)
    check(f"[{n}] [many] Escape closes the editor and keeps the form open", ask(case).get("visible") is True and not case.hub_closed(flow), ask(case))
    case.key("escape")
    case.wait_probe(lambda p: ask_state(p).get("guard") == "dismiss", "the dismiss confirmation", 8)
    time.sleep(0.4)
    check(f"[{n}] [many] a second Escape on a form with something written only asks to confirm (nothing cancelled yet)", not case.hub_closed(flow), ask(case))
    case.shot("q5-dismiss-confirm")
    case.key("escape")
    answered_asserts(case, "many-dismiss", flow, before, "cancelled", [], [])


def crumb_hover_frames(case: Case, label: str, suffix: str) -> None:
    """Capture a before/hover pair for visual inspection, without moving the real pointer."""
    boxes = case.uia_retry(f"{label}, go to another question", lambda found: len(found) == 1)
    if len(boxes) != 1:
        raise RuntimeError(f"Expected one question crumb for {label!r}, found {boxes}")
    box = boxes[0]
    x = (box["left"] + box["right"]) // 2
    y = (box["top"] + box["bottom"]) // 2
    window = case.app.window
    case.shot(f"q6-{suffix}-before")
    try:
        # OwnedWindow.post verifies our App's HWND/PID and client bounds before posting.
        window.post(0x0200, 0, x, y)  # WM_MOUSEMOVE
        time.sleep(1.0)
        case.shot(f"q6-{suffix}-hover")
    finally:
        window.post(0x0200, 0, 3, 3)


def scenario_tooltip(case: Case) -> None:
    """Optional narrow smoke: actual truncated label vs full Review, with posted hover evidence."""
    before = before_state(case)
    flow = case.open_form(MANY)
    case.click_named("Bench, go to another question")
    case.wait_probe(lambda p: ask_state(p).get("jump") is True, "the question menu", 8)
    case.click_named("Supplies and deliveries")
    case.wait_probe(lambda p: ask_state(p).get("step") == 5 and ask_state(p).get("jump") is False, "Supplies and deliveries", 8)
    crumb_hover_frames(case, "Supplies and deliveries", "long-crumb")
    case.click_named("Supplies and deliveries, go to another question")
    move_jump(case, [("end", 14)], 5, (0, 0))
    case.key("enter")
    case.wait_probe(lambda p: ask_state(p).get("step") == 14 and ask_state(p).get("jump") is False, "Review", 8)
    crumb_hover_frames(case, "Review", "review-crumb")
    press_twice(case, "Cancel form*", "Confirm cancel*", "review:cancel", "tooltip")
    answered_asserts(case, "tooltip-dismiss", flow, before, "cancelled", [], [])


def scenario_hidden(case: Case) -> None:
    """The same form fits in Chat with Activity hidden, then reappears in Activity at its original call."""
    before = before_state(case)
    flow = case.open_form(OPENING)
    probe = case.wait_probe(lambda p: form_open(p) and p.get("placement") == "chat", "the form docked in Chat", 12)
    check(f"[{case.name}] Activity hidden: the form is docked in Chat", probe.get("dockHeight") == 0, ask_state(probe))
    check_no_overflow(case, "Chat dock", probe)
    case.shot("q1-question")
    case.click_named("Open the west bench*")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 1, "the choice", 8)
    case.shot("q1-pick")
    case.click_named("Next")
    case.wait_probe(lambda p: ask_state(p).get("step") == 1, "the second question", 8)
    case.click_named("Skip")
    case.wait_probe(lambda p: ask_state(p).get("step") == 2, "Review", 8)
    case.shot("q2-review-hidden")
    case.click_named("Show Activity")
    probe = case.wait_probe(lambda p: form_open(p) and p.get("placement") == "activity", "the form moved to Activity", 12)
    tools = [t for t in probe.get("tools") or [] if t.get("name") == "ask_user"]
    check(f"[{case.name}] the reply stays at the original ask_user call: the history has one running row", len(tools) == 1, tools)
    press_twice(case, "Submit answers*", "Confirm submit*", "review:submit", "hidden")
    answered_asserts(case, "hidden", flow, before, "answered", ["Open the west bench", "Signage [signage]: (skipped)"], [])
    skipped = case.last_result_message().get("details", {}).get("skippedQuestionIds")
    check(f"[{case.name}] [hidden] the result records the skipped question by id", skipped == ["signage"], skipped)
    probe = case.wait_probe(lambda p: any(t.get("name") == "ask_user" and t.get("status") == "completed" for t in p.get("tools") or []), "the original tool row to finish", 10)
    after = [t for t in probe.get("tools") or [] if t.get("name") == "ask_user"]
    check(f"[{case.name}] the history finished the same original call row (no second ask_user row)", len(tools) == len(after) == 1 and tools[0]["id"] == after[0]["id"], after)


SCENARIOS = {"notes": scenario_notes, "skips": scenario_skips, "all-skipped": scenario_all_skipped,
             "types": scenario_types, "many": scenario_many, "tooltip": scenario_tooltip, "hidden": scenario_hidden}


def run_q(theme: str, size: str, first: bool, selected: list[str]) -> None:
    case = Case(theme, size)
    try:
        case.start_fresh()
        dpi = case.app.window.user.GetDpiForWindow(case.app.window.hwnd)
        case.geometry()
        check(f"[{case.name}] the App window exists and the view reports the ask channel connected", dpi > 0, {"dpi": dpi})
        case.start_hub_probe()
        case.wait_probe(lambda p: p.get("rows", 0) >= 10, "seeded history rows", 60)
        case.requests0 = case.requests()
        if selected:
            flows = [SCENARIOS[name] for name in selected if (name == "hidden") == (size == "hidden")]
        elif size == "hidden":
            flows = [scenario_hidden]
        else:
            flows = [scenario_notes, scenario_skips, scenario_all_skipped, scenario_types, scenario_many] if first else [scenario_notes, scenario_skips, scenario_many]
        for scenario in flows:
            try:
                scenario(case)
            except Exception as error:   # keep the evidence, go on with the next scenario
                check(f"[{case.name}] {scenario.__name__} completed", False, str(error)[:900])
                try:
                    case.shot(f"failure-{scenario.__name__}")
                except Exception:
                    pass
                # Do not retry an uncertain input or inject another ask onto a still-open form. End this isolated case.
                if ask(case).get("visible"):
                    break
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:
        check(f"[{case.name}] case completed", False, str(error)[:900])
    finally:
        case.close()


def main() -> None:
    # The fork App checks GitHub for App and Core updates ~10 s after start: point it at a local feed that says "up to date".
    for kind, body in (("app", {"version": "0.0.1"}), ("core", {"version": "0.0.1", "generation": 0})):
        feed = args.output / "releases" / kind
        feed.mkdir(parents=True, exist_ok=True)
        (feed / "latest.json").write_text(json.dumps(body), encoding="utf-8")
    os.environ["HERDR_RELEASES_URL"] = "file:///" + str((args.output / "releases").resolve()).replace("\\", "/")
    selected = [] if args.scenarios == "q" else args.scenarios.split(",")
    if any(name not in SCENARIOS for name in selected):
        raise RuntimeError(f"Unknown scenarios: {args.scenarios}")
    sizes = args.sizes.split(",")
    if selected and any(not any((name == "hidden") == (size == "hidden") for size in sizes) for name in selected):
        raise RuntimeError("The chosen scenarios and lane sizes do not match (use hidden only with the hidden scenario).")
    first = True
    for theme in args.themes.split(","):
        for size in sizes:
            if selected and not any((name == "hidden") == (size == "hidden") for name in selected):
                continue
            run_q(theme, size, first, selected)
            first = False
            (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=1), encoding="utf-8")
    failed = [entry for entry in assert_log if entry["result"] == "FAIL"]
    skipped = [entry for entry in assert_log if entry["result"] == "SKIP"]
    print(f"{len(assert_log) - len(failed) - len(skipped)} passed, {len(failed)} failed, {len(skipped)} skipped", flush=True)
    (args.output / "asserts.log").write_text("\n".join(f"{e['result']} {e['check']}" + (f" {json.dumps(e['detail'])[:400]}" if "detail" in e else "") for e in assert_log) + "\n", encoding="utf-8")
    sys.exit(1 if failed else 0)


try:
    main()
except SystemExit:
    raise
except BaseException:
    import traceback
    with (args.output / "driver.log").open("a", encoding="utf-8") as _log:
        _log.write("CRASH " + traceback.format_exc())
    raise
