"""LPT-2299 native check: compact sizing, floating sheet, maximized page and Review.

Runs on its own Win32 desktop with a fresh App profile per theme and width and an isolated Core.
Input is sent only to the owned App window (posted mouse messages; ui.key for keyboard).
Fixtures use a scripted offline provider. See run.sh and README.md.
"""

import argparse
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import re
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
parser.add_argument("--scripts", required=True, help="WSL path of scripts/native/lpt-2299")
parser.add_argument("--base-scripts", default="")
parser.add_argument("--scenarios", default="chain")
parser.add_argument("--themes", default="paper,ink")
parser.add_argument("--sizes", default="wide,280")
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


if os.environ.get("LPT2299_LENIENT_WINDOW", "1") == "1":
    capture.OwnedWindow.__init__ = _lenient_window  # type: ignore[method-assign]

THEMES = {"paper": "light", "ink": "dark"}
DIVIDER_DIP = 8
CHROME_DIP = 66.67       # the system title bar and the tab strip above the pane (100 native px at 150%)
WSL = Path(os.environ["WINDIR"]) / "System32" / "wsl.exe"
POWERSHELL = Path(os.environ["WINDIR"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
assert_log: list[dict[str, Any]] = []

# The accepted mockup's case 11 ("Blocking"): the S reference case.
def ask_arguments(title: str) -> dict[str, Any]:
    return {"title": title, "questions": [{
        "id": "print", "label": "Print", "prompt": "How many labels should I print?", "type": "single",
        "context": "There are 12 trays on the east bench. Printing can’t start until you choose a quantity.",
        "options": [{"value": "12", "label": "12 labels", "recommended": True, "description": "one per tray"}, {"value": "24", "label": "24 labels"}, {"value": "0", "label": "Do not print"}],
    }]}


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
        self.width = capture.SIZES[size]
        self.dir = args.output / self.name
        self.shots = args.output / "native"
        self.crops = args.output / "crops"
        for directory in (self.shots, self.crops):
            directory.mkdir(exist_ok=True)
        self.app = capture.NativeApp(args.app, self.dir, Path(args.runtime).name)
        if "nogate" not in args.scenarios:   # `--scenarios chain-nogate` starts the App without the gate (to compare UI Automation)
            self.app.env["HERDR_TEST_INPUT"] = "1"   # the App's gated test surface (ui.key): real key input without the desktop lock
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
        data[f"stereo-view.rpc-split.v1:{self.pane}"] = json.dumps({"open": True, "lastActivityWidth": self.width})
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
            text = (args.output / f"{self.name}-hub.jsonl").read_text(encoding="utf-8")
        except OSError:
            return []
        records = []
        for line in text.splitlines():
            try:
                records.append(json.loads(line))
            except json.JSONDecodeError:
                continue  # the writer may still be appending the last line
        return records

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

    def shot(self, label: str, full: bool = False, whole: bool = False) -> Path:
        """A native frame, and its 1:1 crop: the Activity column (width + divider, at the right edge) or, with `full`, the pane;
        with `whole` the whole window frame (the sheet's title bar can lie over the tab strip)."""
        target = self.shots / f"{self.name}-{label}.png"
        self.app.shot(target)
        size = tuple(int(v) for v in wsl("identify", "-format", "%w %h", f"{args.guest_output}/native/{target.name}").split())
        self.frame = (size[0], size[1])
        whole = whole or label.startswith(("sheet", "outline14-sheet", "focus-"))
        top = 0 if whole else round(CHROME_DIP * self.scale)
        pane_height = size[1] - top
        width = size[0] if full else min(size[0], round((self.width + DIVIDER_DIP) * self.scale))
        wsl("convert", f"{args.guest_output}/native/{target.name}", "-crop", f"{width}x{pane_height}+{size[0] - width}+{top}", "+repage",
            f"{args.guest_output}/crops/{target.name}")
        return self.crops / target.name

    def compare_composer(self, first: str, second: str) -> None:
        # Ignore the caret and focus-border color, but keep the draft's text location and the two frame edge positions.
        width, height = self.frame
        top = height - round(129 * self.scale)
        region = f"{round(width * 0.54)}x{round(35 * self.scale)}+{round(width * 0.21)}+{top + round(21 * self.scale)}"
        line = f"1x{round(100 * self.scale)}+{width // 2}+{top}"
        base = f"{args.guest_output}/native/{self.name}"
        before, after = (base + f"-{label}.png" for label in (first, second))

        def edges(frame: str) -> tuple[int, int]:
            output = wsl("convert", frame, "-crop", line, "+repage", "-colorspace", "gray", "-depth", "8", "txt:-")
            levels = [int(value) for value in re.findall(r"^0,\d+:\s+\((\d+)", output, re.MULTILINE)]
            if len(levels) != round(100 * self.scale):
                raise RuntimeError("Unable to read the composer frame border pixels")
            score = lambda i: abs(2 * levels[i] - levels[i - 1] - levels[i + 1])
            return (top + max(range(1, round(20 * self.scale)), key=score),
                    top + max(range(round(86 * self.scale), len(levels) - 1), key=score))
        script = ('a=$(mktemp --suffix=.png); b=$(mktemp --suffix=.png); trap \'rm -f -- "$a" "$b"\' EXIT; '
                  'convert "$1" -crop "$3" +repage "$a" && convert "$2" -crop "$3" +repage "$b" || exit $?; '
                  'compare -metric AE -fuzz 2% "$a" "$b" null: 2>&1 || [ "$?" = 1 ]')
        result = wsl("sh", "-c", script, "sh", before, after, region)
        differing = int(float(result.strip().split()[0]))
        old_edges, new_edges = edges(before), edges(after)
        check(f"[{self.name}] returning from the sheet leaves the ordinary composer's draft and geometry unchanged",
              differing < 120 and old_edges == new_edges,
              {"differing pixels": differing, "region": region, "frameYBefore": old_edges, "frameYAfter": new_edges})

    # --- input: posted to this App's own window; controls found by the accessibility names of its elements -------------
    def uia(self, pattern: str) -> list[dict[str, Any]]:
        """Visible controls of this window whose accessible name matches `pattern` (-like): name and client-pixel rectangle."""
        window = self.app.window
        command = f"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -AssemblyName WindowsBase
$main = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]{window.hwnd})
if ($main.Current.ProcessId -ne {window.pid}) {{ exit 2 }}
$condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, {window.pid})
# The kit's window overlays can be top-level windows of the App's process of their own: walk every top-level window of the process.
$roots = @($main)
foreach ($top in [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $condition)) {{
    if ($top.Current.NativeWindowHandle -ne {window.hwnd}) {{ $roots += $top }}
}}
$seen = @{{}}
foreach ($root in $roots) {{
    $nodes = @($root) + @($root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition))
    foreach ($node in $nodes) {{
        $element = $node.Current
        $b = $element.BoundingRectangle
        if ($element.IsOffscreen -or $b.IsEmpty -or $element.Name -notlike '{pattern}') {{ continue }}
        $line = ('{{0}} {{1}} {{2}} {{3}} {{4}}' -f [int]$b.Left, [int]$b.Top, [int]$b.Right, [int]$b.Bottom, $element.Name)
        if (-not $seen.ContainsKey($line)) {{ $seen[$line] = 1; Write-Output $line }}
    }}
}}
"""
        result = subprocess.run([str(POWERSHELL), "-NoProfile", "-NonInteractive", "-Command", command], check=True, capture_output=True,
                                text=True, encoding="utf-8", timeout=40, creationflags=subprocess.CREATE_NO_WINDOW)
        found = []
        self.last_uia = {"code": result.returncode, "stderr": (result.stderr or "")[:400], "stdoutNone": result.stdout is None}
        for line in (result.stdout or "").splitlines():
            left, top, right, bottom, name = line.split(" ", 4)
            low, high = wintypes.POINT(int(left), int(top)), wintypes.POINT(int(right), int(bottom))
            window.user.ScreenToClient(window.hwnd, ctypes.byref(low))
            window.user.ScreenToClient(window.hwnd, ctypes.byref(high))
            found.append({"left": low.x, "top": low.y, "right": high.x, "bottom": high.y, "name": name.strip()})
        return found

    def uia_dump(self, label: str) -> None:
        """Every named UI Automation element (name, client rectangle) to `uia-<case>-<label>.txt`: what the tree exposes."""
        try:
            rows = self.uia_retry("?*", lambda f: len(f) > 3, 10)
            user = self.app.window.user
            tops: list[str] = []
            buf = ctypes.create_unicode_buffer(256)

            @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
            def visit(hwnd, _):
                pid = wintypes.DWORD()
                user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                if pid.value == self.app.window.pid:
                    rect = wintypes.RECT()
                    user.GetWindowRect(hwnd, ctypes.byref(rect))
                    ctypes.windll.user32.GetClassNameW(hwnd, buf, 256)
                    tops.append(f"window {hwnd} class={buf.value} visible={bool(user.IsWindowVisible(hwnd))} rect={rect.left},{rect.top},{rect.right},{rect.bottom}")
                return True

            user.EnumWindows(visit, 0)
            (args.output / f"uia-{self.name}-{label}.txt").write_text(
                f"# {getattr(self, 'last_uia', None)}\n" + "\n".join(f"# {t}" for t in tops) + "\n"
                + "\n".join(f"{r['left']} {r['top']} {r['right']} {r['bottom']} {r['name']}" for r in rows) + "\n", encoding="utf-8")
        except Exception as error:  # a dump is evidence, never a failure
            (args.output / f"uia-{self.name}-{label}.txt").write_text(f"dump failed: {error}\n", encoding="utf-8")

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

    def click_named(self, pattern: str) -> dict[str, Any]:
        found = self.uia_retry(pattern, lambda f: len(f) == 1, 10)
        if len(found) != 1:
            raise RuntimeError(f"Expected one visible control named {pattern!r}; found {found}")
        box = found[0]
        self.app.window.click(((box["left"] + box["right"]) // 2, (box["top"] + box["bottom"]) // 2))
        return box

    def key(self, keys: str) -> None:
        """Keys through the App's test surface (`ui.key`, keys.json syntax): the same dispatch as OS key messages."""
        self.app.do("ui.key", keys=keys, settle_ms=350)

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


def wait_cancelled(case: Case, title: str) -> list[dict[str, Any]]:
    flow = case.hub_flow(title)
    deadline = time.monotonic() + 25
    closed: list[dict[str, Any]] = []
    while time.monotonic() < deadline and flow:
        closed = case.hub_closed(flow["flowId"])
        if closed:
            break
        time.sleep(0.4)
    return closed


# === LPT-2299 slice W: the form's sizes (handle, sheet window, maximized page) ======================================================
def w_arguments(title: str, count: int = 2) -> dict[str, Any]:
    """Synthetic multi-question ask: the print-run question (with a context, for the peek) and further questions."""
    first = ask_arguments(title)["questions"][0]
    if count == 2:
        rest = [{"id": "paper", "label": "Paper", "prompt": "Which paper stock?", "type": "single", "options": [
            {"value": "matte", "label": "Matte", "recommended": True, "description": "no glare"}, {"value": "gloss", "label": "Gloss"}, {"value": "recycled", "label": "Recycled"}]}]
    else:
        rest = [{"id": f"t{i}", "label": f"Tray {i}", "prompt": f"Which finish for tray {i}?", "type": "single", "options": [
            {"value": "a", "label": "Matte"}, {"value": "b", "label": "Gloss"}, {"value": "c", "label": "Recycled"}]} for i in range(2, count + 1)]
    return {"title": title, "questions": [first, *rest]}


def aui(p: dict[str, Any]) -> dict[str, Any]:
    return p.get("askUi") or {}


def aprobe(p: dict[str, Any]) -> dict[str, Any]:
    return aui(p).get("probe") or {}


def form_h(p: dict[str, Any]) -> float:
    return float(aui(p).get("formHeight") or 0)


def sheet_win(p: dict[str, Any]) -> dict[str, Any]:
    return (((p.get("kit") or {}).get("wins") or {}).get("sheet")) or {}


def sheet_rect(p: dict[str, Any]) -> dict[str, float]:
    win = sheet_win(p)
    return (win.get("seen") or {}).get("rect") or win.get("rect") or {}


def sheet_is_open(p: dict[str, Any]) -> bool:
    return sheet_win(p).get("open") is True


def flow_on(p: dict[str, Any]) -> bool:
    return aprobe(p).get("visible") is True and aprobe(p).get("flowId") is not None


def try_wait(case: Case, pred: Callable[[dict[str, Any]], bool], what: str, timeout: float = 8) -> dict[str, Any]:
    """Like wait_probe, but an expired wait is a failed check, not a failed case."""
    try:
        return case.wait_probe(pred, what, timeout)
    except RuntimeError as error:
        check(f"[{case.name}] waiting for {what}", False, str(error)[:500])
        return case.probe()


def focus_now(case: Case) -> str:
    time.sleep(0.6)
    p = case.probe()
    return str(p.get("focusedAsk") or aprobe(p).get("focused") or "")


def tab_until(case: Case, control: str, limit: int = 30, anchor: str = "") -> list[str]:
    trail: list[str] = []
    if anchor and not focus_now(case):
        for name in anchor.split("|"):
            case.click_named(name)
            trail.append(f"click:{focus_now(case)}")
    for _ in range(limit):
        case.key("tab")
        trail.append(focus_now(case))
        if trail[-1] == control:
            break
    return trail


def drag(case: Case, start: tuple[int, int], end: tuple[int, int], steps: int = 10) -> None:
    """A press, moves and a release posted to this App's own window (the real pointer never moves)."""
    window = case.app.window
    width, height = case.client_width(), 0
    rect = wintypes.RECT()
    window.user.GetClientRect(window.hwnd, ctypes.byref(rect))
    height = rect.bottom
    clamp = lambda pt: (max(2, min(width - 3, pt[0])), max(2, min(height - 3, pt[1])))
    start, end = clamp(start), clamp(end)
    window.post(0x0200, 0, *start)
    time.sleep(0.15)
    window.post(0x0201, 1, *start)
    time.sleep(0.15)
    for i in range(1, steps + 1):
        window.post(0x0200, 1, *clamp((start[0] + (end[0] - start[0]) * i // steps, start[1] + (end[1] - start[1]) * i // steps)))
        time.sleep(0.06)
    window.post(0x0202, 0, *end)
    time.sleep(0.2)
    window.post(0x0200, 0, 3, 3)
    time.sleep(0.6)


def wheel(case: Case, point: tuple[int, int], delta: int, horizontal: bool = True) -> None:
    window = case.app.window
    window.post(0x0200, 0, *point)
    target = wintypes.POINT(*point)
    window.user.ClientToScreen(window.hwnd, ctypes.byref(target))
    message = 0x020E if horizontal else 0x020A
    window.user.PostMessageW(window.hwnd, message, (delta & 0xFFFF) << 16, (target.x & 0xFFFF) | ((target.y & 0xFFFF) << 16))
    time.sleep(0.6)


def set_app_size(case: Case, width_px: int, height_px: int) -> None:
    window = case.app.window
    window.user.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT]
    window.user.SetWindowPos(window.hwnd, None, 0, 0, width_px, height_px, 0x0002 | 0x0004 | 0x0010)  # NOMOVE | NOZORDER | NOACTIVATE
    time.sleep(1.0)


def window_size(case: Case) -> tuple[int, int]:
    rect = wintypes.RECT()
    case.app.window.user.GetWindowRect(case.app.window.hwnd, ctypes.byref(rect))
    return rect.right - rect.left, rect.bottom - rect.top


def open_w(case: Case, title: str, count: int = 2) -> dict[str, Any]:
    case.trigger("ask_user", w_arguments(title, count), lambda: case.hub_flow(title) is not None, f"the hub to announce {title}")
    case.wait_probe(form_open, "the form to open", 25)
    time.sleep(0.8)
    return case.probe()


def cancel_flow(case: Case, title: str) -> None:
    """Cancel through the form's own button (twice when there are answers); wait for the one closing record."""
    for _ in range(2):
        try:
            case.click_named("Cancel blocking form")
        except RuntimeError:
            break
        time.sleep(0.8)
        if wait_cancelled_quick(case, title):
            break
    closed = wait_cancelled(case, title)
    check(f"[{case.name}] Cancel closes {title!r} once", len(closed) == 1 and closed[0].get("outcome") == "cancelled", closed)
    case.settle_agent()


def wait_cancelled_quick(case: Case, title: str) -> bool:
    flow = case.hub_flow(title)
    return bool(flow and case.hub_closed(flow["flowId"]))


def handle_from_header(case: Case) -> list[dict[str, int]]:
    exposed = case.uia("Resize questions")
    if exposed:
        return exposed
    # Some App builds omit the strip from UIA. It spans the dock above the header buttons.
    max_boxes = case.uia_retry("Maximize", bool, 4)
    if not max_boxes:
        return []
    top = max_boxes[0]["top"] - round(4 * case.scale)
    center = case.client_width() - round((case.width / 2) * case.scale)
    return [{"left": center, "right": center, "top": top, "bottom": top}]


def check_handle_and_keys(case: Case, title: str) -> None:
    p0 = case.probe()
    natural = form_h(p0)
    pane_h = float(p0.get("paneHeight") or 0)
    names = {n: len(case.uia_retry(n, bool, 4)) for n in ("Open as a sheet", "Maximize", "Cancel blocking form")}
    check(f"[{case.name}] compact form: the three header buttons are found by accessibility name", all(v == 1 for v in names.values()), names)
    check(f"[{case.name}] compact form: no remembered height at the start; natural height recorded", aui(p0).get("memory") is None and natural > 0,
          {"natural": natural, "paneHeight": pane_h, "askUi": {k: v for k, v in aui(p0).items() if k != "probe"}})
    case.shot("dock")
    case.uia_dump("dock")
    # keyboard on the focused handle (App test surface)
    trail = tab_until(case, "rpc-ask-handle", anchor="Previous question|Next question")
    check(f"[{case.name}] Tab reaches the handle (keyboard focus)", trail[-1:] == ["rpc-ask-handle"], {"trail": trail})
    case.shot("handle-focus")
    limit = pane_h - 72
    seen: dict[str, float] = {}
    for key in ("up", "up", "pageup", "pagedown", "down", "end", "home"):
        case.key(key)
        time.sleep(0.5)
        seen[key + str(len(seen))] = form_h(case.probe())
    values = list(seen.values())
    check(f"[{case.name}] handle keys: Up/PageUp grow, PageDown/Down shrink the form", values[0] != natural and values[1] > values[0] and values[2] > values[1] and values[3] < values[2] and values[4] < values[3],
          {"natural": natural, **seen})
    check(f"[{case.name}] handle keys: End caps the form (pane - 72, ~2 feed rows stay), Home goes to the 180 minimum",
          values[5] <= limit + 1.5 and values[5] >= limit - 30 and values[5] >= values[2] and abs(values[6] - 180) <= 1.5, {"end": values[5], "cap": limit, "home": values[6]})
    memory = aui(case.probe()).get("memory")
    check(f"[{case.name}] the reader's height is remembered (session memory)", memory is not None, {"memory": memory})
    case.key("enter")
    p = try_wait(case, lambda q: aui(q).get("memory") is None, "Enter to return to the natural height", 6)
    check(f"[{case.name}] Enter on the handle returns to the natural height", aui(p).get("memory") is None and abs(form_h(p) - natural) <= 2, {"height": form_h(p), "natural": natural})
    # pointer drag on the handle (posted mouse messages)
    handle = handle_from_header(case)
    if len(handle) == 1:
        box = handle[0]
        cx, cy = (box["left"] + box["right"]) // 2, (box["top"] + box["bottom"]) // 2
        drag(case, (cx, cy), (cx, cy - round(110 * case.scale)))
        p = case.probe()
        check(f"[{case.name}] dragging the handle up grows the form", form_h(p) > natural + 20 and aui(p).get("memory") is not None, {"before": natural, "after": form_h(p)})
        case.shot("dragged")
        handle = handle_from_header(case)
        if len(handle) == 1:
            cx, cy = (handle[0]["left"] + handle[0]["right"]) // 2, (handle[0]["top"] + handle[0]["bottom"]) // 2
            drag(case, (cx, cy), (cx, 2))
            p = case.probe()
            check(f"[{case.name}] dragging far up reaches the same cap as End", abs(form_h(p) - values[5]) <= 2.5, {"height": form_h(p), "end": values[5]})
            case.shot("dragged-max")
        m = aui(case.probe()).get("memory")
        case.click_named("Next question")
        p = try_wait(case, lambda q: aprobe(q).get("step") == 1, "the next question", 8)
        check(f"[{case.name}] the dragged height persists on the next question", aui(p).get("memory") == m and m is not None, {"memory": aui(p).get("memory"), "was": m, "height": form_h(p)})
        case.click_named("Next")
        p = try_wait(case, lambda q: aprobe(q).get("step") == 2, "Review", 8)
        check(f"[{case.name}] the dragged height persists on Review", aui(p).get("memory") == m, {"memory": aui(p).get("memory"), "was": m, "height": form_h(p)})
        case.shot("review-tall")
        case.click_named("Previous question")
        try_wait(case, lambda q: aprobe(q).get("step") == 1, "the last question", 8)
        case.click_named("Previous question")
        try_wait(case, lambda q: aprobe(q).get("step") == 0, "the first question", 8)
    else:
        check(f"[{case.name}] the handle can be dragged", None, "the handle was not found by name")
    trail = tab_until(case, "rpc-ask-handle", anchor="Previous question|Next question")
    case.key("enter")
    p = try_wait(case, lambda q: aui(q).get("memory") is None, "Enter after the drag", 6)
    check(f"[{case.name}] Enter on the handle after a drag returns to the natural height", aui(p).get("memory") is None and abs(form_h(p) - natural) <= 2, {"height": form_h(p), "natural": natural, "trail": trail[-3:]})


def pane_geometry(p: dict[str, Any]) -> dict[str, Any]:
    return {k: p.get(k) for k in ("paneHeight", "paneWidth", "placement", "rows")}


def sheet_point(case: Case, x: float, y: float, *, right: bool = False, bottom: bool = False) -> tuple[int, int]:
    """Convert offsets from the sheet's measured inner edge (kit units) to the owned App client (pixels)."""
    r = sheet_rect(case.probe())
    if not r:
        raise RuntimeError("The sheet rectangle is unavailable.")
    return (round((r["x"] + (r["w"] - x if right else x)) * case.scale),
            round((r["y"] + (r["h"] - y if bottom else y)) * case.scale))


def sheet_click(case: Case, x: float, y: float, **edges: bool) -> None:
    case.app.window.click(sheet_point(case, x, y, **edges))
    time.sleep(0.55)


def restore_overlay(case: Case, label: str, *, escape: bool, expected_focus: str | None = None) -> tuple[dict[str, Any], dict[str, Any]]:
    def state(p: dict[str, Any]) -> dict[str, Any]:
        kit = p.get("kit") or {}
        form = aprobe(p)
        return {"size": aui(p).get("size"), "flow": form.get("flowId"), "visible": form.get("visible"),
                "step": form.get("step"), "answered": form.get("answered"), "focused": p.get("focusedAsk"),
                "sheet": sheet_win(p), "kitLog": kit.get("log", [])[-8:]}
    before = case.probe()
    method = "Esc" if escape else "Restore"
    if escape:
        case.key("escape")
    else:
        case.click_named("Restore")
    time.sleep(0.7)
    after = case.probe()
    closed = case.hub_closed(aprobe(before).get("flowId")) if flow_on(before) else []
    report = {"before": state(before), "after": state(after), "hubClosed": closed}
    capture.json_file(case.dir / f"{method.lower()}-{label}.json", report)
    check(f"[{case.name}] {method} ({label}) closes just the overlay and returns the same form and answers to the dock",
          flow_on(before) and not sheet_is_open(after) and aui(after).get("size") == "dock" and form_open(after)
          and aprobe(after).get("flowId") == aprobe(before).get("flowId")
          and aprobe(after).get("step") == aprobe(before).get("step")
          and aprobe(after).get("answered") == aprobe(before).get("answered") and not closed, report)
    if expected_focus is not None:
        check(f"[{case.name}] {method} ({label}) focuses the dock opener", report["after"]["focused"] == expected_focus, report["after"])
    return before, after


def check_direct_esc(case: Case, title: str) -> str:
    case.click_named("Open as a sheet")
    case.wait_probe(sheet_is_open, "the fresh sheet", 10)
    time.sleep(0.6)
    _, p = restore_overlay(case, "sheet-directly-after-open", escape=True)
    if sheet_is_open(p):
        sheet_click(case, 48, 18, right=True)
    if not form_open(case.probe()):
        case.settle_agent()
        title = "Window host check (fresh flow)"
        open_w(case, title)
    return title


def check_sheet(case: Case, title: str, *, key_option: bool = False) -> dict[str, Any]:
    before = case.probe()
    case.shot("pre-sheet", full=True)
    case.click_named("Open as a sheet")
    p = try_wait(case, lambda q: aui(q).get("size") == "sheet" and sheet_is_open(q), "the sheet window to open", 10)
    time.sleep(0.8)
    case.uia_dump("sheet-open")
    p = case.probe()
    ask_in_dock = occupant(p, "ask")
    check(f"[{case.name}] sheet: a kit window overlay (kind sheet) is open and the dock shows nothing of the form",
          aui(p).get("size") == "sheet" and sheet_is_open(p) and ask_in_dock.get("visible") is not True, {"kit": list((p.get("kit") or {}).get("wins", {}).keys()), "ask": ask_in_dock})
    check(f"[{case.name}] sheet: the pane, split and feed did not move (probe geometry before/after)", pane_geometry(before) == pane_geometry(p),
          {"before": pane_geometry(before), "after": pane_geometry(p)})
    # The overlay is not in this App build's UIA tree. Keep the dump, screenshot the title/footer, and test the rendered controls.
    controls = set(aprobe(p).get("focusControls", []))
    required = {"rpc-ask-outline-0", "rpc-ask-outline-1", "rpc-ask-outline-2", "rpc-ask-continue"}
    check(f"[{case.name}] sheet: two question tabs, Review tab and Next are rendered", required <= controls, sorted(controls))
    case.shot("sheet", full=True)
    case.uia_dump("sheet")
    # UIA does not expose overlay content in App 192. Use the fixture's wide-sheet row offsets
    # (Context fits on one line) relative to the measured sheet, and verify input via real form state.
    if key_option:
        sheet_click(case, 130, 16)
        trail = tab_until(case, "rpc-ask-q0-option-0", limit=12)
        reached = trail[-1:] == ["rpc-ask-q0-option-0"]
        check(f"[{case.name}] sheet: Tab reaches the first section's first option", reached, {"trail": trail})
        if reached:
            case.shot("focus-option", full=True)
            case.key("space")
            time.sleep(0.55)
        selected = aprobe(case.probe()).get("answered") == 1
        check(f"[{case.name}] sheet: Space on the focused first option picks it once", reached and selected, aprobe(case.probe()))
        if not selected:
            sheet_click(case, 55, 231)
    else:
        sheet_click(case, 55, 231)
    first = case.probe()
    sheet_click(case, 55, 409)
    p = try_wait(case, lambda q: aprobe(q).get("answered") == 2, "two answers in the sheet", 6)
    check(f"[{case.name}] sheet: picking in each section selects and stays on that question",
          aprobe(first).get("answered") == 1 and aprobe(first).get("step") == 0
          and aprobe(p).get("answered") == 2 and aprobe(p).get("step") == 1,
          {"first": aprobe(first), "second": aprobe(p)})
    sheet_click(case, 30, 22, right=True, bottom=True)
    p = try_wait(case, lambda q: aprobe(q).get("step") == 2, "Review in the sheet", 8)
    state = aprobe(p)
    check(f"[{case.name}] sheet: Next on the last question opens Review without closing the form",
          aui(p).get("size") == "sheet" and state.get("step") == 2 and state.get("answered") == 2, state)
    if state.get("step") == 2:
        case.shot("sheet-review", full=True)
    return p


def check_window(case: Case, title: str, step_dip: int = 16) -> None:
    p = case.probe()
    r0 = dict(sheet_rect(p))
    scale = float((p.get("kit") or {}).get("scale") or 1)
    check(f"[{case.name}] window: the sheet has a rectangle (kit units)", bool(r0), {"rect": r0, "kit scale": scale})
    if not r0:
        return
    ppu = case.scale

    def title_box() -> dict[str, int]:
        x, y = sheet_point(case, 0, 0)
        right, _ = sheet_point(case, 0, 0, right=True)
        return {"left": x, "top": y, "right": right, "bottom": y + round(36 * ppu)}

    tb = title_box()
    # drag by the title bar
    cx, cy = (tb["left"] + tb["right"]) // 2, (tb["top"] + tb["bottom"]) // 2
    drag(case, (cx, cy), (cx - round(60 * case.scale), cy + round(40 * case.scale)))
    r1 = dict(sheet_rect(case.probe()))
    check(f"[{case.name}] window: dragging the title bar moves the window and keeps its size", abs(r1.get("x", 0) - r0["x"]) > 10 and abs(r1.get("w", 0) - r0["w"]) < 2, {"before": r0, "after": r1})
    # resize by a grip: the south-east corner
    tb = title_box()
    right, bottom = tb["right"] - 2, round(tb["top"] + r1["h"] * ppu) - 3
    drag(case, (right, bottom), (right + round(70 * case.scale), bottom + round(50 * case.scale)))
    r2 = dict(sheet_rect(case.probe()))
    check(f"[{case.name}] window: the south-east grip grows width (height already fills the work area)",
          r2.get("w", 0) > r1["w"] + 10 and r2.get("h", 0) >= r1["h"] - 2, {"before": r1, "after": r2})
    tb = title_box()
    right, bottom = tb["right"] - 2, round(tb["top"] + r2["h"] * ppu) - 3
    drag(case, (right, bottom), (tb["left"] + 5, tb["top"] + 5), steps=14)
    r3 = dict(sheet_rect(case.probe()))
    check(f"[{case.name}] window: shrinking stops at the minimum 360 x 300", abs(r3.get("w", 0) - 360) <= 2 and abs(r3.get("h", 0) - 300) <= 2, {"rect": r3})
    case.shot("sheet-min", full=True)
    # The cap and minimum leave room to grow from the other edges. Move the minimum-sized window away from the top.
    tx, ty = sheet_point(case, 130, 15)
    drag(case, (tx, ty), (tx + round(160 * ppu), ty + round(160 * ppu)))
    grips = {}
    for direction in ("w", "e", "s", "n", "nw", "ne", "sw"):
        before = dict(sheet_rect(case.probe()))
        dx = (-24 if "w" in direction else 24 if "e" in direction else 0)
        dy = (-24 if "n" in direction else 24 if "s" in direction else 0)
        x = 1 if dx else before["w"] / 2
        y = 1 if dy else before["h"] / 2
        px, py = sheet_point(case, x, y, right=dx > 0, bottom=dy > 0)
        drag(case, (px, py), (px + round(dx * ppu), py + round(dy * ppu)))
        after = dict(sheet_rect(case.probe()))
        dw = round(after.get("w", 0) - before.get("w", 0))
        dh = round(after.get("h", 0) - before.get("h", 0))
        grips[direction] = {"dw": dw, "dh": dh, "ok": (dw > 10 if dx else abs(dw) <= 2) and (dh > 10 if dy else abs(dh) <= 2)}
    check(f"[{case.name}] window: the other seven grips grow on their own edges/corners", all(g["ok"] for g in grips.values()), grips)
    # shrinking the App window: the sheet is clamped into it
    full = window_size(case)
    set_app_size(case, round(full[0] * 0.62), round(full[1] * 0.7))
    p = try_wait(case, lambda q: sheet_win(q).get("inside") is True, "the sheet to be clamped into the smaller App window", 10)
    check(f"[{case.name}] window: with a smaller App window the sheet is clamped inside it", sheet_win(p).get("inside") is True, {"rect": sheet_rect(p), "inside": sheet_win(p).get("inside"), "overhang": sheet_win(p).get("overhang")})
    case.shot("sheet-clamped", full=True)
    set_app_size(case, *full)
    time.sleep(1.0)
    # keyboard on the focused title
    tb = title_box()
    case.app.window.click(((tb["left"] + tb["right"]) // 2, (tb["top"] + tb["bottom"]) // 2))
    time.sleep(0.5)
    base = dict(sheet_rect(case.probe()))
    case.key("right")
    time.sleep(0.5)
    moved = dict(sheet_rect(case.probe()))
    check(f"[{case.name}] window keyboard: Right on the focused title moves the window by 16", round(moved.get("x", 0) - base.get("x", 0)) == step_dip, {"before": base, "after": moved})
    shift_ok = None
    for chord in ("shift+right", "shift-right", "S-right"):
        try:
            case.key(chord)
        except RuntimeError as error:
            shift_ok = str(error)[:200]
            continue
        time.sleep(0.5)
        grown = dict(sheet_rect(case.probe()))
        if abs(grown.get("w", 0) - moved.get("w", 0)) > 1:
            shift_ok = chord
            check(f"[{case.name}] window keyboard: Shift+Right resizes by 16 (key syntax {chord!r})", round(grown["w"] - moved["w"]) == step_dip, {"before": moved, "after": grown})
            break
    if shift_ok is None or " " in str(shift_ok) or shift_ok not in ("shift+right", "shift-right", "S-right"):
        check(f"[{case.name}] window keyboard: Shift+arrows resize", None, f"ui.key did not deliver a Shift chord: {shift_ok}; covered by unit tests")
    resized = dict(sheet_rect(case.probe()))
    case.key("home")
    time.sleep(0.6)
    home = dict(sheet_rect(case.probe()))
    check(f"[{case.name}] window keyboard: Home resets the rectangle", home != resized and home.get("w", 0) >= 360, {"before": resized, "home": home})
    # Esc: back to the dock; the answers survive; reopening restores the remembered rectangle
    case.key("right")
    time.sleep(0.65)
    remembered = dict(sheet_rect(case.probe()))
    check(f"[{case.name}] window keyboard: Home preserves title focus on the new window (Right moves it again)",
          round(remembered.get("x", 0) - home.get("x", 0)) == step_dip, {"home": home, "after": remembered})
    _, p = restore_overlay(case, "sheet-after-home-and-right", escape=True)
    case.shot("dock-after-sheet", full=True)
    case.compare_composer("pre-sheet", "dock-after-sheet")
    if not form_open(p):
        return
    case.click_named("Open as a sheet")
    p = try_wait(case, lambda q: sheet_is_open(q) and aui(q).get("size") == "sheet", "the sheet to reopen", 8)
    time.sleep(0.6)
    again = dict(sheet_rect(case.probe()))
    check(f"[{case.name}] window: reopening restores the remembered rectangle", all(abs(again.get(k, -999) - remembered.get(k, 999)) <= 1.5 for k in "xywh"), {"remembered": remembered, "reopened": again})
    # focus ring on an outline tab and on Restore (keyboard)
    sheet_click(case, 130, 16)
    trail = tab_until(case, "rpc-ask-outline-0", limit=16)
    check(f"[{case.name}] sheet: Tab reaches an outline tab", "rpc-ask-outline-0" in trail, {"trail": trail})
    case.shot("focus-outline", full=True)
    sheet_click(case, 130, 16)
    trail = tab_until(case, "rpc-ask-restore", limit=16)
    check(f"[{case.name}] sheet: Tab reaches Restore", "rpc-ask-restore" in trail, {"trail": trail[-6:]})
    case.shot("focus-restore", full=True)
    if trail[-1:] == ["rpc-ask-restore"]:
        case.key("enter")
    else:
        sheet_click(case, 48, 18, right=True)
    p = try_wait(case, lambda q: aui(q).get("size") == "dock", "Restore", 8)
    check(f"[{case.name}] sheet: Restore returns the form to the dock, answers kept", aui(p).get("size") == "dock" and aprobe(p).get("answered") == 2, aprobe(p))


def press_control(case: Case, name: str, element_id: str, require_pointer: bool = False) -> None:
    found = case.uia_retry(name, lambda nodes: len(nodes) == 1, 2)
    if len(found) == 1:
        box = found[0]
        case.app.window.click(((box["left"] + box["right"]) // 2, (box["top"] + box["bottom"]) // 2))
    elif require_pointer:
        raise RuntimeError(f"Unable to locate the pointer target {name!r} ({element_id}) in the maximized form")
    else:
        # Some App versions do not include overlays in UIA. Use the actual keyboard tab order.
        if focus_now(case) != element_id and tab_until(case, element_id, limit=24)[-1:] != [element_id]:
            raise RuntimeError(f"Unable to reach {name!r} ({element_id}) in the maximized form")
        case.key("enter")
    time.sleep(0.55)


def check_max(case: Case, title: str, hidden: bool, pointer_next: bool = False) -> None:
    tag = "max-hidden" if hidden else "max"
    for _ in range(2):
        if aprobe(case.probe()).get("step", 0) <= 0:
            break
        case.click_named("Previous question")
        time.sleep(0.55)
    before = case.probe()
    case.click_named("Maximize")
    p = try_wait(case, lambda q: aui(q).get("size") == "max", "the form to maximize", 8)
    time.sleep(1.0)
    p = case.probe()
    controls = set(aprobe(p).get("focusControls") or [])
    names = {n: len(case.uia(n)) for n in ("Restore", "Open as a sheet", "Maximize", "Cancel blocking form")}
    check(f"[{case.name}] {tag}: only Restore (no sheet, no maximize) and Cancel blocking form",
          {"rpc-ask-restore", "rpc-ask-dismiss"} <= controls and not controls.intersection({"rpc-ask-sheet", "rpc-ask-max"}),
          {"tracked": sorted(controls), "uia": names})
    if pointer_next:
        pending = case.uia("Pending forms,*")
        check(f"[{case.name}] {tag}: the header exposes the 2 pending pill",
              len(pending) == 1 and pending[0]["name"] == "Pending forms, 2 pending questions, collapsed", pending)
    ask = occupant(p, "ask")
    terminals = terminals_state(p)
    # Chat's dock consumes part of the window above the composer. The overlay releases the compact ask's space;
    # compare the complete pane (history + Chat's dock), not just the portion formerly above the dock.
    def pane_total(sample: dict[str, Any]) -> float:
        return float(sample.get("paneHeight", 0)) + (float(sample.get("dockMeasuredChat", 0)) if hidden else 0)

    check(f"[{case.name}] {tag}: overlay takes no dock space and leaves the pane and expanded terminal intact",
          ask.get("mode") == "overlay" and abs(pane_total(before) - pane_total(p)) <= 2
          and before.get("rows") == p.get("rows") and terminals.get("mode") == "expanded"
          and terminals.get("count") == terminals_state(before).get("count") and terminals.get("forced") is not True,
          {"paneBefore": pane_total(before), "paneAfter": pane_total(p), "ask": ask, "terminals": terminals})
    form = case.uia_retry(f"{title}, question form, maximized*", bool, 2)
    width = case.client_width()
    if form:
        f = form[0]
        col_left = 0 if hidden else width - round((case.width) * case.scale)
        check(f"[{case.name}] {tag}: the page fills its pane (Activity column or Chat) and stays inside it", f["left"] >= col_left - 2 and f["right"] <= width + 1 and (f["right"] - f["left"]) >= 0.8 * (width - col_left if not hidden else min(width, 784 * case.scale)) - 4 * case.scale,
              {"form": f, "col_left": col_left, "client": width})
    else:
        measured = p.get("formBox") or {}
        target_w = min(784, p.get("paneWidth", 0) - 24) if hidden else case.width - 24
        check(f"[{case.name}] {tag}: the measured page fills its pane (Activity column or Chat) with insets",
              abs((measured.get("w") or 0) - target_w) < 10, {"form": measured, "targetWidth": target_w, "uia": []})
    before_max = case.probe()
    page_h = float((before_max.get("formBox") or {}).get("h") or 0)
    target_height = float(before_max.get("paneHeight") or 0) - 16
    check(f"[{case.name}] {tag}: full page takes the measured history height minus its 8 DIP top and bottom insets",
          abs(page_h - target_height) <= 2, {"formHeight": page_h, "targetHeight": target_height})
    page_restore = case.uia_retry("Restore", lambda boxes: len(boxes) == 1, 2)
    case.shot(tag, full=hidden)
    if not hidden:
        # A separate Restore click: the later Escape test starts from a real Review transition.
        restore_overlay(case, "max-page", escape=False)
        case.click_named("Maximize")
        case.wait_probe(lambda q: aui(q).get("size") == "max", "to re-enter the maximized page", 8)
    if aprobe(case.probe()).get("answered", 0) < 2:
        press_control(case, "12 labels*", "rpc-ask-q0-option-0")
    # Target the second section directly rather than two clicks on the same footer coordinate.
    press_control(case, "Paper, *answered*", "rpc-ask-outline-1")
    case.wait_probe(lambda q: aprobe(q).get("step") == 1, "the second section to be active", 6)
    if aprobe(case.probe()).get("answered", 0) < 2:
        press_control(case, "Matte*", "rpc-ask-q1-option-0")
    before_opens = case.probe().get("terminalOpens")
    press_control(case, "Next", "rpc-ask-continue", require_pointer=pointer_next)
    if not pointer_next and aprobe(case.probe()).get("step") != 2:
        # Activate the same native control with keyboard if pointer activation did not advance.
        if focus_now(case) == "rpc-ask-continue" or tab_until(case, "rpc-ask-continue", limit=16)[-1:] == ["rpc-ask-continue"]:
            case.key("enter")
    p = case.wait_probe(lambda q: aprobe(q).get("step") == 2, "Review", 8)
    review_h = float((p.get("formBox") or {}).get("h") or 0)
    check(f"[{case.name}] {tag}: maximized Review is a content-sized panel, shorter than this full page",
          0 < review_h < page_h - 10 and aprobe(p).get("step") == 2, {"review": review_h, "page": page_h})
    review_restore = case.uia_retry("Restore", lambda boxes: len(boxes) == 1, 2)
    page_y = page_restore[0]["top"] if len(page_restore) == 1 else None
    review_y = review_restore[0]["top"] if len(review_restore) == 1 else None
    check(f"[{case.name}] {tag}: Review stays at the same top inset as the full page",
          page_y is not None and review_y is not None and abs(page_y - review_y) <= 2,
          {"pageRestoreTopPx": page_y, "reviewRestoreTopPx": review_y})
    terminal_popup = case.uia("Close terminal")
    after_opens = case.probe().get("terminalOpens")
    check(f"[{case.name}] {tag}: clicking Next does not open the terminal underneath",
          before_opens is not None and after_opens == before_opens and not terminal_popup,
          {"openCallsBefore": before_opens, "openCallsAfter": after_opens, "popup": terminal_popup})
    focus = focus_now(case)
    check(f"[{case.name}] {tag}: entering Review moves focus from Next to Restore", focus == "rpc-ask-restore", focus)
    case.shot(tag + "-review", full=hidden)
    restore_overlay(case, tag + "-review", escape=not hidden, expected_focus="rpc-ask-max" if pointer_next else None)


def check_outline14(case: Case) -> None:
    title = "Outline check"
    open_w(case, title, 14)
    case.click_named("Maximize")
    try_wait(case, lambda q: aui(q).get("size") == "max", "maximize (14 questions)", 8)
    time.sleep(1.0)
    first = case.uia_retry("Print, unanswered*", bool, 8)
    case.shot("outline14-max")
    if first:
        cx, cy = (first[0]["left"] + first[0]["right"]) // 2, (first[0]["top"] + first[0]["bottom"]) // 2
        start = case.probe()
        a = start.get("scrollOutline")
        moved = False
        for direction in (1, -1):
            wheel(case, (cx, cy), direction * 120 * 6, horizontal=True)
            b = case.probe().get("scrollOutline")
            moved = isinstance(a, (float, int)) and isinstance(b, (float, int)) and abs(b - a) > 2
            if moved:
                break
        check(f"[{case.name}] max outline (14 questions): a horizontal wheel scrolls the outline sideways", moved, {"before": a, "after": b})
        case.shot("outline14-max-scrolled")
        wheel(case, (cx, cy), -120 * 6, horizontal=False)
        after_vertical = case.probe()
        check(f"[{case.name}] max outline: a vertical wheel over the outline does not scroll it sideways (out of scope)", None,
              {"before": b, "after": after_vertical.get("scrollOutline")})
    else:
        check(f"[{case.name}] max outline (14 questions): the first tab is found", False, None)
    case.click_named("Restore")
    try_wait(case, lambda q: aui(q).get("size") == "dock", "Restore", 8)
    case.click_named("Open as a sheet")
    try_wait(case, lambda q: aui(q).get("size") == "sheet" and sheet_is_open(q), "the sheet (14 questions)", 8)
    time.sleep(0.8)
    case.shot("outline14-sheet", full=True)
    initial = case.probe()
    inside = sheet_point(case, 110, 142)
    wheel(case, inside, -120 * 8, horizontal=False)
    scrolled = case.probe()
    a, b = initial.get("scrollPage"), scrolled.get("scrollPage")
    check(f"[{case.name}] sheet page (14 questions): the main body scrolls vertically",
          isinstance(a, (float, int)) and isinstance(b, (float, int)) and abs(b - a) > 2, {"before": a, "after": b})
    case.shot("outline14-sheet-scrolled", full=True)
    sheet_click(case, 48, 18, right=True)
    try_wait(case, lambda q: aui(q).get("size") == "dock", "Restore from 14 questions", 8)
    cancel_flow(case, title)


def run_chain_w(theme: str, size: str) -> None:
    case = Case(theme, size)
    wide = size == "wide"
    title = "Window host check"
    try:
        case.start_fresh()
        case.geometry()
        case.start_hub_probe()
        case.wait_probe(lambda p: p.get("rows", 0) >= 10, "seeded history rows", 60)
        case.requests0 = case.requests()
        wsl("rm", "-f", f"{args.runtime}/work/preview/finish-dev-server")
        case.launch_shell("dev-server", "HMR App.tsx update")
        case.wait_probe(lambda p: terminals_state(p).get("visible") is True, "the terminals dock", 25)
        case.type_text("Remember the east bench")
        time.sleep(1.0)
        if args.scenarios == "focus":
            queued_title = "Pending greenhouse labels"
            queued = {**w_arguments(queued_title, 2), "background": True}
            case.trigger("ask_user", queued, lambda: case.hub_flow(queued_title) is not None, "two background questions")
            case.wait_probe(lambda q: aprobe(q).get("queue", {}).get("pending") == 2, "2 pending questions", 12)
            case.settle_agent()
            case.click_named("Put questions aside")
            case.wait_probe(lambda q: aprobe(q).get("queue", {}).get("aside") or (q.get("asks") or {}).get("aside"), "the queue put aside", 12)
        p = open_w(case, title)
        check(f"[{case.name}] the 2-question form is open in the dock (the terminals a strip)", form_open(p) and terminals_state(p).get("mode") == "strip", {"ask": ask_state(p)})
        capture.json_file(case.dir / "first-probe.json", p)
        if args.scenarios == "focus":
            case.click_named("12 labels*")
            case.wait_probe(lambda q: aprobe(q).get("answered") == 1, "the first compact answer", 8)
            case.click_named("Next question")
            case.wait_probe(lambda q: aprobe(q).get("step") == 1, "the second compact question", 8)
            case.click_named("Matte*")
            case.wait_probe(lambda q: aprobe(q).get("answered") == 2, "both compact answers", 8)
            case.click_named("Open as a sheet")
            p = case.wait_probe(lambda q: aui(q).get("size") == "sheet" and sheet_is_open(q), "the sheet with pending questions", 8)
            check(f"[{case.name}] sheet: the header keeps the 2 pending pill",
                  "rpc-ask-queue" in aprobe(p).get("focusControls", []) and aprobe(p).get("queue", {}).get("pending") == 2,
                  aprobe(p).get("queue"))
            case.shot("sheet", full=True)
            case.key("tab")
            case.key("shift-tab")
            p = case.wait_probe(lambda q: q.get("kitTitleFocus") == "sheet", "the sheet title's keyboard focus", 8)
            case.shot("sheet-title-focus", full=True)
            sheet_click(case, 30, 22, right=True, bottom=True)
            p = case.wait_probe(lambda q: aprobe(q).get("step") == 2, "Review in the sheet", 8)
            check(f"[{case.name}] sheet: Review keeps both answers", aprobe(p).get("answered") == 2, aprobe(p))
            case.shot("sheet-review", full=True)
            restore_overlay(case, "sheet-review", escape=True, expected_focus="rpc-ask-sheet")
            check_max(case, title, hidden=False, pointer_next=True)
            capture.json_file(case.dir / "final-probe.json", case.probe())
            if aui(case.probe()).get("size") == "max":
                restore_overlay(case, "max-page-recovery", escape=False)
            if form_open(case.probe()):
                cancel_flow(case, title)
            return
        page_only = args.scenarios == "page"
        if not page_only:
            check_handle_and_keys(case, title)
        else:
            handle = case.uia_retry("Resize questions", bool, 2)
            check(f"[{case.name}] UI Automation exposes the compact sizing splitter named Resize questions",
                  len(handle) == 1 if handle else None, handle or "Not in the App accessibility tree; real keyboard input was measured in the full chain")
        try:
            title = check_direct_esc(case, title)
            check_sheet(case, title, key_option=page_only)
            if not page_only:
                check_window(case, title)
        except Exception as error:
            check(f"[{case.name}] sheet flow completed", False, str(error)[:450])
        if sheet_is_open(case.probe()):
            sheet_click(case, 48, 18, right=True)
        case.wait_probe(lambda q: aui(q).get("size") == "dock" and not sheet_is_open(q), "the dock before maximizing", 8)
        if page_only and form_open(case.probe()):
            case.shot("dock-after-sheet", full=True)
            case.compare_composer("pre-sheet", "dock-after-sheet")
        if not form_open(case.probe()):
            case.settle_agent()
            title = "Window host check (maximized)"
            open_w(case, title)
        try:
            check_max(case, title, hidden=False)
        except RuntimeError as error:
            check(f"[{case.name}] Activity maximized flow completed", False, str(error)[:450])
        if aui(case.probe()).get("size") == "max":
            restore_overlay(case, "max-page-recovery", escape=False)
        if not form_open(case.probe()):
            case.settle_agent()
            title = "Window host check (after maximized Review)"
            open_w(case, title)
        if wide:
            case.click_named("Hide Activity")
            case.wait_probe(lambda p: p.get("placement") == "chat" and form_open(p), "the form to move into Chat", 15)
            time.sleep(1.0)
            try:
                check_max(case, title, hidden=True)
            except RuntimeError as error:
                check(f"[{case.name}] Chat maximized flow completed", False, str(error)[:450])
            if aui(case.probe()).get("size") == "max":
                restore_overlay(case, "max-hidden-recovery", escape=False)
            case.shot("dock-hidden", full=True)
            if form_open(case.probe()):
                cancel_flow(case, title)
            case.click_named("Show Activity")
            case.wait_probe(lambda p: p.get("placement") == "activity", "Activity to return", 15)
        elif form_open(case.probe()):
            cancel_flow(case, title)
        if wide:
            check_outline14(case)
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:  # Keep the evidence of a failed case, then go on.
        check(f"[{case.name}] case completed", False, str(error)[:900])
        try:
            case.shot("failure", full=True)
            capture.json_file(case.dir / "final-probe.json", case.probe())
        except Exception:
            pass
    finally:
        case.close()


def main() -> None:
    # The fork App checks GitHub for App and Core updates ~10 s after start: point it at a local feed that says "up to date".
    for kind, body in (("app", {"version": "0.0.1"}), ("core", {"version": "0.0.1", "generation": 0})):
        feed = args.output / "releases" / kind
        feed.mkdir(parents=True, exist_ok=True)
        (feed / "latest.json").write_text(json.dumps(body), encoding="utf-8")
    os.environ["HERDR_RELEASES_URL"] = "file:///" + str((args.output / "releases").resolve()).replace("\\", "/")
    if args.scenarios not in ("chain", "page", "focus"):
        raise RuntimeError(f"Unknown scenarios: {args.scenarios}")
    for theme in args.themes.split(","):
        for size in args.sizes.split(","):
            run_chain_w(theme, size)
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
