"""Native slice C checks in a fresh App and Core, run as Windows Python from WSL.

Clicks are posted to an owned window, keys use the App's gated test surface, and an isolated staged-mod mailbox
injects synthetic image bytes into the real upload path. Nothing reads or writes the user's clipboard.
"""

import argparse
import base64
import hashlib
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
parser.add_argument("--scripts", required=True, help="WSL path of this harness")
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


if os.environ.get("LPT2301_LENIENT_WINDOW", "1") == "1":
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
    result = subprocess.run([str(WSL), "-d", args.distro, "--exec", *command], input=stdin.encode("utf-8") if stdin is not None else None,
                            capture_output=True, timeout=timeout, creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        raise RuntimeError(f"wsl {command[:2]}: {result.stderr.decode('utf-8', 'replace').strip()[:300]}")
    return result.stdout.decode("utf-8", "replace")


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
        self.wait_probe(lambda p: bool(p.get("ready")) and bool((p.get("asks") or {}).get("connected")),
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

    def click_named(self, pattern: str) -> dict[str, Any]:
        found = self.uia_retry(pattern, lambda f: len(f) == 1, 10)
        if len(found) != 1:
            raise RuntimeError(f"Expected one visible control named {pattern!r}; found {found}")
        box = found[0]
        self.app.window.click(((box["left"] + box["right"]) // 2, (box["top"] + box["bottom"]) // 2))
        return box

    def wheel_form(self, notches: int) -> None:
        """Scroll the dock body above its fixed footer, using this App's own HWND."""
        box = self.uia_retry("Next", lambda found: len(found) == 1, 6)
        if len(box) != 1:
            raise RuntimeError(f"No form footer to scroll over: {box}")
        window = self.app.window
        point = ((box[0]["left"] + box[0]["right"]) // 2, box[0]["top"] - round(80 * self.scale))
        window.post(0x0200, 0, *point)
        target = wintypes.POINT(*point)
        if not window.user.ClientToScreen(window.hwnd, ctypes.byref(target)) or not window.user.PostMessageW(
                window.hwnd, 0x020A, ((120 * notches) & 0xFFFF) << 16, (target.x & 0xFFFF) | ((target.y & 0xFFFF) << 16)):
            raise ctypes.WinError(ctypes.get_last_error())
        time.sleep(0.5)

    def key(self, keys: str) -> None:
        """Keys through the App's test surface (`ui.key`, keys.json syntax): the same dispatch as OS key messages."""
        self.app.do("ui.key", keys=keys, settle_ms=350)

    def focused_id(self) -> str:
        """The id of the form control that has keyboard focus ('' when none), from the view's own probe (`FocusHandle.is_focused`)."""
        time.sleep(0.6)
        state = ask_state(self.probe())
        self.focus_controls = state.get("focusControls")
        return str(state.get("focused") or "")

    def tab_to(self, control: str, limit: int = 30, anchor: str = "", backward: bool = False) -> list[str]:
        """Traverse focus until `control` is reached; returns the ids visited ('' = focus elsewhere)."""
        trail: list[str] = []
        if anchor and not self.focused_id():
            # Keyboard focus is outside the form (the window opens with none on it): put it on a form control the way a reader
            # does, with clicks on the header arrows. They wrap around, so "Previous question|Next question" leaves the form on
            # the same question with focus on the Next question arrow, from where Tab walks on to the first option.
            for name in anchor.split("|"):
                self.click_named(name)
                trail.append(f"click:{self.focused_id()}")
        for _ in range(limit):
            self.key("shift-tab" if backward else "tab")
            focused = self.focused_id()
            trail.append(focused)
            if focused == control:
                break
        return trail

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


def form_open(probe: dict[str, Any]) -> bool:
    return ask_state(probe).get("visible") is True and ask_state(probe).get("flowId") is not None


def form_closed(probe: dict[str, Any]) -> bool:
    return not form_open(probe)


def opened_context(probe: dict[str, Any]) -> bool:
    return (((probe.get("kit") or {}).get("wins") or {}).get("context") or {}).get("open") is True


def context_ready(probe: dict[str, Any], length: int) -> bool:
    return any(c.get("state") == "done" and c.get("length") == length and c.get("total") == length
               for c in probe.get("contexts") or [])


def image_state(probe: dict[str, Any]) -> dict[str, Any]:
    return probe.get("askImages") or {}


def tiles(probe: dict[str, Any]) -> dict[str, str]:
    return {t["id"]: t["state"] for g in image_state(probe).get("groups", []) for t in g["tiles"]}


def current_images(case: Case, title: str) -> set[str]:
    return {im["id"] for im in (case.hub_flow(title) or {}).get("images", [])}


def wait_for(predicate: Callable[[], Any], label: str, timeout: float = 25) -> Any:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        found = predicate()
        if found:
            return found
        time.sleep(0.25)
    raise RuntimeError(f"Timed out: {label}")


def ask_context(case: Case, title: str, lines: int, file_context: bool) -> int:
    ask = ask_arguments(title)
    text = "There are 12 trays on the east bench.\nPrinting can’t start until you choose a quantity.\nUse the west bench if trays spill over.\n"
    text += "".join(f"    Tray {i:05d}\tEast bench | labels still to print | stock: matte\n" for i in range(lines))
    text += "[END-2301]"
    if file_context:
        path = f"{args.runtime}/work/preview/{case.name}-trays.txt"
        write_wsl(path, text)
        ask["questions"][0]["context"] = path
    else:
        ask["questions"][0]["context"] = text
    case.trigger("ask_user", ask, lambda: case.hub_flow(title) is not None, f"the hub to announce {title}")
    case.wait_probe(form_open, "the ask form", 25)
    return len(text)


def open_and_scroll(case: Case, length: int, suffix: str) -> None:
    full = suffix == "-hidden"
    case.shot("peek" + suffix, full=full)
    trail = case.tab_to("rpc-ask-context-open", limit=24, anchor="Previous question|Next question")
    focused = trail[-1:] == ["rpc-ask-context-open"]
    check(f"[{case.name}{suffix}] Tab reaches context Open", focused, {"trail": trail})
    if focused:
        case.shot("context-focus" + suffix, full=full)
        case.key("enter")
    else:
        case.click_named("Open")
    case.wait_probe(opened_context, "the context window in the kit", 12)
    ready = case.wait_probe(lambda p: context_ready(p, length) and (p.get("contextWindow") or {}).get("layoutDone"),
                            f"the complete layout of the {length}-character context", 55)
    check(f"[{case.name}{suffix}] the window reads the whole context", context_ready(ready, length), {"length": length})
    dialog_focus = ready.get("contextWindow") or {}
    check(f"[{case.name}{suffix}] keyboard Open focuses Close, not the drag title",
          focused and dialog_focus.get("closeFocused") is True and dialog_focus.get("titleFocused") is False,
          {k: dialog_focus.get(k) for k in ("closeFocused", "titleFocused")})
    case.shot("context-window-keyboard" + suffix, full=True, whole=True)
    for _ in range(10):
        if (case.probe().get("contextWindow") or {}).get("focused"):
            break
        case.key("tab")
    if length > 8192:
        case.key("pagedown")
        try:
            page = case.wait_probe(lambda p: abs((p.get("contextWindow") or {}).get("offset") or 0) > 0,
                                   "Page Down to change the context offset", 4)
            probe = page.get("contextWindow") or {}
        except RuntimeError:
            probe = case.probe().get("contextWindow") or {}
        check(f"[{case.name}{suffix}] Page Down scrolls the long context", abs(probe.get("offset") or 0) > 0, probe)
        case.key("end")
        final = case.wait_probe(lambda p: (p.get("contextWindow") or {}).get("endVisible") is True, "End to draw the final context row", 8)
        check(f"[{case.name}{suffix}] End draws the final row with the synthetic marker", True, final.get("contextWindow"))
        case.shot("context-end" + suffix, full=True, whole=True)
    case.key("escape")
    case.wait_probe(lambda p: not opened_context(p), "Escape to close the context window", 10)
    check(f"[{case.name}{suffix}] Escape closes and returns focus to Open", case.focused_id() == "rpc-ask-context-open", case.focused_id())

    case.click_named("Open")
    pointer = case.wait_probe(
        lambda p: opened_context(p) and context_ready(p, length) and (p.get("contextWindow") or {}).get("layoutDone"),
        "the context window after a pointer click", 55,
    )
    check(f"[{case.name}{suffix}] Pointer Open shows the whole context", context_ready(pointer, length))
    case.shot("context-window" + suffix, full=True, whole=True)
    case.key("escape")
    case.wait_probe(lambda p: not opened_context(p), "Escape to close the pointer-opened context", 10)


def png_fixture(side: int, seed: int) -> bytes:
    """Deterministic RGB data; non-flat, so larger fixtures really cross the 64 KiB chunk boundary."""
    from random import Random
    from struct import pack
    from zlib import compress, crc32

    def chunk(tag: bytes, body: bytes) -> bytes:
        return pack(">I", len(body)) + tag + body + pack(">I", crc32(tag + body))

    rng = Random(seed)
    pixels = b"".join(b"\0" + rng.randbytes(3 * side) for _ in range(side))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", pack(">IIBBBBB", side, side, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", compress(pixels, 1)) + chunk(b"IEND", b""))


def request_attach(case: Case, mime: str, data: str, fault: bool = False) -> dict[str, Any]:
    mailbox = case.app.profile / "native-ask-command.json"
    tmp = mailbox.with_suffix(".tmp")
    serial = time.time_ns()
    tmp.write_text(json.dumps({"serial": str(serial), "operation": "attach", "mimeType": mime, "data": data, "fail": fault}), encoding="ascii")
    tmp.replace(mailbox)
    try:
        probe = case.wait_probe(lambda p: (image_state(p).get("result") or {}).get("serial") == str(serial),
                                "the staged image attach request", 15)
        return image_state(probe)["result"]
    finally:
        mailbox.unlink(missing_ok=True)


def attach(case: Case, mime: str, blob: bytes, fault: bool = False) -> str:
    result = request_attach(case, mime, base64.b64encode(blob).decode("ascii"), fault)
    if not result.get("ok"):
        raise RuntimeError(f"Synthetic attachment refused: {result}")
    return str(result["id"])


def wait_ready(case: Case, image_id: str) -> None:
    case.wait_probe(lambda p: tiles(p).get(image_id) == "ready", f"ready thumbnail for {image_id}", 45)


def image_hash(image: dict[str, Any]) -> tuple[str, str]:
    return (image.get("mimeType") or "", hashlib.sha256(base64.b64decode(image["data"])).hexdigest())


def nested_images(value: Any) -> list[tuple[str, str]]:
    if isinstance(value, dict):
        if "data" in value and str(value.get("mimeType", "")).startswith("image/"):
            return [image_hash(value)]
        return [im for item in value.values() for im in nested_images(item)]
    return [im for item in value for im in nested_images(item)] if isinstance(value, list) else []


def verify_image_submission(case: Case, title: str, expected: list[tuple[str, str]], review_shot: str) -> None:
    case.click_named("Next")
    case.wait_probe(lambda p: ask_state(p).get("step") == 1, "Review", 15)
    case.shot(review_shot)
    case.click_named("Submit answers")
    case.click_named("Confirm submit")
    flow = case.hub_flow(title)
    closed = wait_for(lambda: case.hub_closed(flow["flowId"]), "the real extension to close answered")
    case.settle_agent()
    result = wait_for(lambda: next((line["message"] for line in reversed(case.session_lines())
                                   if (line.get("message") or {}).get("role") == "toolResult" and line["message"].get("toolName") == "ask_user"), None),
                      "the real ask_user tool result")
    content, details = nested_images(result.get("content", [])), nested_images(result.get("details") or {})
    check(f"[{case.name}] exact MIME and bytes in real tool result blocks and typed history",
          closed[-1].get("outcome") == "answered" and sorted(content) == sorted(expected) and sorted(details) == sorted(expected),
          {"content": content, "details": details})
    case.wait_probe(form_closed, "the form to close", 15)
    check(f"[{case.name}] the Activity keeps the ask_user history row", any(t.get("name") == "ask_user" for t in case.probe().get("tools") or []))


def capture_preview(case: Case, label: str, title: str) -> bool:
    try:
        opened = case.wait_probe(lambda p: p.get("imageDialogs") == 1, "the native image dialog", 6)
    except RuntimeError:
        opened = case.probe()
    shown = opened.get("imageDialogs") == 1
    check(f"[{case.name}] {label} opens the image preview", shown,
          {"dialogs": opened.get("imageDialogs"), "notice": image_state(opened).get("notice"),
           "images": case.hub_flow(title).get("images")})
    case.shot(f"preview-{label.lower()}" if shown else "preview-not-detected", full=True, whole=True)
    if shown:
        case.key("escape")
        closed = case.wait_probe(lambda p: p.get("imageDialogs") == 0, "Escape to close the image dialog", 8)
        check(f"[{case.name}] Escape closes the {label.lower()} preview", closed.get("imageDialogs") == 0)
    return shown


def verify_preview(case: Case, title: str, after_attach_click: bool = False) -> None:
    chip = "rpc-ask-image-open-0"
    # Question navigation and the jump menu commit the editor. Traverse from current focus without either.
    # The Attach button follows the preview and Remove controls in tab order.
    trail = case.tab_to(chip, limit=8, backward=True) if after_attach_click else []
    if trail[-1:] != [chip]:
        trail += case.tab_to(chip, limit=100)
    check(f"[{case.name}] Tab traversal reaches the preview chip", trail[-1:] == [chip], {"trail": trail})
    if trail[-1:] == [chip]:
        case.key("enter")
        capture_preview(case, "Keyboard", title)
    case.wait_probe(lambda p: image_state(p).get("editor") == "custom", "the custom editor stays open after preview", 8)


def click_x11_thumbnail(case: Case) -> None:
    """Locate the synthetic yellow gradient on the dock before clicking that thumbnail."""
    case.shot("clipboard-thumbnail", full=True, whole=True)
    width, height = case.frame
    column = round((case.width + DIVIDER_DIP) * case.scale)
    result = wsl("convert", f"{args.guest_output}/native/{case.name}-clipboard-thumbnail.png",
                 "-gravity", "east", "-crop", f"{column}x{height}+0+0", "+repage",
                 "-alpha", "off", "-fuzz", "3%", "-transparent", "#facc15", "-alpha", "extract", "-negate", "-format", "%@", "info:")
    box = re.fullmatch(r"(\d+)x(\d+)\+(\d+)\+(\d+)", result.strip())
    if not box:
        raise RuntimeError(f"Synthetic thumbnail not found: {result}")
    w, h, x, y = map(int, box.groups())
    if not (abs(w - round(56 * case.scale)) <= 4 and 0 < h <= 8):
        raise RuntimeError(f"Unexpected synthetic gradient bounds: {result}")
    case.app.window.click((width - column + x + w // 2, y + h // 2))


def exercise_x11_attach(case: Case, title: str) -> None:
    fixture = (args.output / "x11-fixture.png").read_bytes()
    expected = hashlib.sha256(fixture).hexdigest()
    case.click_named("Write your own")
    case.wait_probe(lambda p: image_state(p).get("editor") == "custom", "the custom editor", 12)
    case.wheel_form(-16)
    case.click_named("Attach the clipboard image")
    images = wait_for(lambda: (case.hub_flow(title) or {}).get("images"), "the real extension to stage the private X11 clipboard")
    check(f"[{case.name}] Attach reads the exact private X11 selection",
          len(images) == 1 and images[0]["bytes"] == len(fixture) and images[0]["sha256"] == expected
          and images[0]["mimeType"] == "image/png", images)
    wait_ready(case, images[0]["id"])
    case.wheel_form(-16)
    case.shot("clipboard-attached", full=True)
    verify_preview(case, title, after_attach_click=True)
    case.wheel_form(-16)
    click_x11_thumbnail(case)
    capture_preview(case, "Pointer", title)
    case.click_named("Save draft")
    verify_image_submission(case, title, [("image/png", expected)], "clipboard-review")


def exercise_images(case: Case, title: str, extensive: bool) -> None:
    case.click_named("Write your own")
    case.wait_probe(lambda p: image_state(p).get("editor") == "custom", "the custom editor", 12)
    small, large = png_fixture(1000 if extensive else 41, 2301), png_fixture(176, 2302)
    fault = extensive and args.scenarios != "images-no-fault"
    own = attach(case, "image/png", large, fault=fault)
    if fault:
        failed = case.wait_probe(lambda p: tiles(p).get(own) == "failed", "a refused later chunk", 20)
        evidence = image_state(failed)
        trace = evidence.get("trace") or []
        check(f"[{case.name}] a real first chunk followed by a refusal keeps the chip and shows Retry",
              any(row.get("index") == 0 and row.get("code") == "ok" for row in trace)
              and any(row.get("index") == 1 and row.get("code") == "injected" for row in trace),
              {"notice": evidence.get("notice"), "calls": trace})
        case.wheel_form(-16)
        case.shot("editor-failed", full=True)
        box = case.click_named("Retry")
        check(f"[{case.name}] Retry actually sends the missing chunk",
              bool(case.wait_probe(lambda p: any(row.get("index") == 1 and row.get("code") != "injected"
                                                 for row in image_state(p).get("trace") or []), "Retry to enter transport", 8)),
              box)
    wait_ready(case, own)
    wait_for(lambda: own in current_images(case, title), "the hub to list the staged multi-chunk PNG")
    check(f"[{case.name}] multi-chunk PNG stages and has a ready thumbnail", True, {"bytes": len(large)})
    case.wheel_form(-16)
    case.shot("editor-images", full=True)
    verify_preview(case, title)
    case.wheel_form(-16)
    if extensive:
        error_cases = [("image/png", "AAAA" * (3 * 1024 * 1024), "larger"), ("image/png", "invalid!", "cannot be read"),
                       ("image/bmp", "AAAA", "Only PNG")]
        for mime, data, wording in error_cases:
            result = request_attach(case, mime, data)
            message = result.get("message", "")
            check(f"[{case.name}] refuses {wording} attachment", not result.get("ok") and wording in message, message)
            if wording == "larger":
                case.wheel_form(-16)
                case.shot("error", full=True)
        extra = attach(case, "image/png", png_fixture(43, 2305))
        wait_ready(case, extra)
        case.wheel_form(-16)
        remove = "rpc-ask-image-remove-1"
        trail = case.tab_to(remove, limit=62)
        if trail[-1:] != [remove]:
            raise RuntimeError(f"No keyboard focus on the second image's Remove: {trail}")
        case.key("enter")
        wait_for(lambda: extra not in current_images(case, title), "the removed image to disappear from the extension")
        check(f"[{case.name}] Remove frees the image in the extension", current_images(case, title) == {own})
    case.click_named("Save draft")
    case.wheel_form(16)
    case.click_named("Add question note")
    case.wait_probe(lambda p: image_state(p).get("editor") == "question", "the question note editor", 12)
    note = attach(case, "image/png", small)
    wait_ready(case, note)
    case.wheel_form(-16)
    case.click_named("Save")
    case.wheel_form(16)
    case.click_named("Add note for 12 labels")
    case.wait_probe(lambda p: image_state(p).get("editor") == "option", "the option note editor", 12)
    # JPEG exercises MIME preservation independently of the two PNGs. The large PNG in the note also tests 60+ chunks.
    jpeg_name = f"{case.name}-option.jpg"
    wsl("convert", "-size", "200x140", "gradient:#1b7189-#a5e6b2", f"{args.guest_output}/{jpeg_name}")
    option_blob = (args.output / jpeg_name).read_bytes()
    option = attach(case, "image/jpeg", option_blob)
    wait_ready(case, option)
    case.wheel_form(-16)
    case.click_named("Save")
    case.wheel_form(16)
    case.click_named("Allow multiple")
    case.click_named("12 labels")
    staged = {own, note, option}
    check(f"[{case.name}] three editors stage their own images", current_images(case, title) == staged, {"bytes": [len(large), len(small), len(option_blob)]})
    case.wait_probe(lambda p: ask_state(p).get("draftDirty") is False, "the staged refs saved as draft", 15)
    if extensive:
        cut_at = len(case.hub_records())
        case.cut_extension()
        wait_for(lambda: any(r.get("type") == "ask.state" and r.get("connected") is False for r in case.hub_records()[cut_at:]),
                 "the extension disconnect record")
        case.wait_probe(lambda p: (p.get("asks") or {}).get("connected") and set(tiles(p)) == staged,
                        "the same three images after a real extension reconnect", 35)
        check(f"[{case.name}] all image refs survive a real extension reconnect", current_images(case, title) == staged)
        case.app.close()
        case.start_app_gui_v2(restart=True)
        case.wait_probe(lambda p: {i for i, state in tiles(p).items() if state == "ready"} == staged,
                        "the restarted App to read three thumbnails back", 45)
        check(f"[{case.name}] the restarted App finds the three image refs and thumbnails", True)
    expected = [(mime, hashlib.sha256(data).hexdigest()) for mime, data in
                (("image/png", large), ("image/png", small), ("image/jpeg", option_blob))]
    verify_image_submission(case, title, expected, "review-images")


def exercise_hidden_context(case: Case) -> None:
    case.click_named("Hide Activity")
    short = ask_context(case, "Confirm the print run", 0, file_context=False)
    case.wait_probe(lambda p: p.get("placement") == "chat" and form_open(p), "the form in Chat", 15)
    open_and_scroll(case, short, "-hidden")
    case.click_named("Open")
    case.wait_probe(opened_context, "the short context to reopen", 10)
    case.click_named("Cancel blocking form")
    if ask_state(case.probe()).get("guard") == "dismiss":
        case.click_named("Cancel blocking form")
    case.wait_probe(lambda p: not opened_context(p) and form_closed(p), "the flow and its window to close together", 15)
    check(f"[{case.name}-hidden] context closes when the flow ends", True)


def run_chain_c(theme: str, size: str, first: bool) -> None:
    case = Case(theme, size)
    title = "Confirm the print run"
    try:
        case.start_fresh()
        case.geometry()
        case.start_hub_probe()
        case.requests0 = case.requests()
        if args.scenarios == "hidden-context":
            exercise_hidden_context(case)
            capture.json_file(case.dir / "final-probe.json", case.probe())
            return
        length = ask_context(case, title, 12600 if args.scenarios == "long-context" else 320, file_context=True)
        flow = case.hub_flow(title) or {}
        check(f"[{case.name}] long context is clipped inline", (flow.get("context") or [None])[0] == {"clipped": True, "total": length})
        if args.scenarios not in ("images", "images-no-fault", "x11-attach"):
            try:
                open_and_scroll(case, length, "")
            except RuntimeError as error:
                check(f"[{case.name}] context open/scroll/close chain", False, str(error)[:900])
                if args.scenarios != "chain":
                    raise
                if opened_context(case.probe()):
                    case.click_named("Close")
                    case.wait_probe(lambda p: not opened_context(p), "close the context before image checks", 10)
        if args.scenarios in ("context", "long-context"):
            capture.json_file(case.dir / "final-probe.json", case.probe())
            return
        if args.scenarios == "x11-attach":
            exercise_x11_attach(case, title)
        else:
            exercise_images(case, title, first)
        if size == "wide" and args.scenarios == "chain":
            exercise_hidden_context(case)
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:
        check(f"[{case.name}] case completed", False, str(error)[:900])
        try:
            case.shot("failure", full=True, whole=True)
            case.uia_dump("failure")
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
    if args.scenarios not in ("chain", "context", "long-context", "hidden-context", "images", "images-no-fault", "x11-attach"):
        raise RuntimeError(f"Unknown scenarios: {args.scenarios}")
    first = True
    for theme in args.themes.split(","):
        for size in args.sizes.split(","):
            run_chain_c(theme, size, first)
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
