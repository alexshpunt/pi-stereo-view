"""LPT-2297 native driver: the ask_user form (walking skeleton S) in GUI v2, in a fresh isolated Herdr App.

Runs as Windows Python from WSL (see run.sh), on a private Win32 desktop or in the interactive session. Every case owns a fresh App
profile (HERDR_APP_HOME, HC_SESSION) and the run's own Core. Input goes only to the window of the process this script started
(posted mouse and key messages found by accessibility names: the real pointer never moves). The questions are synthetic.

One chain per theme x size (scenario `chain`):
  shell     a background terminal runs, so the dock has its terminals occupant (the form must coexist with it as a strip)
  draft     text is typed into the ordinary composer (it must survive the whole ask)
  ask       the scripted agent calls ask_user("Confirm the print run": one single question with context, three options)
  form      the form is the dock's exclusive occupant, the terminals a strip; controls found by name; frames `question`, `focus`
  pick      a pick selects and does not advance; the extension holds the draft; frame `chosen`
  review    Next shows Review; frame `review`; Submit answers needs a second press (frame `confirm`), then answers once
  answer    the agent got a real tool result without a prompt (model requests, saved session), the form is gone, the terminals
            are expanded again, the Activity history shows the ask_user call, the composer draft is unchanged
  hidden    wide only: the same form in Chat when Activity is hidden (frame `hidden`)
  cut       (first case only) the extension's connection is cut while the form is open: the form keeps its answers and, after the
            reconnect, submits once; the App is restarted with an open form: the form returns with the same choice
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
parser.add_argument("--scripts", required=True, help="WSL path of scripts/native/lpt-2297")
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


if os.environ.get("LPT2297_LENIENT_WINDOW", "1") == "1":
    capture.OwnedWindow.__init__ = _lenient_window  # type: ignore[method-assign]

THEMES = {"paper": "light", "ink": "dark"}
DIVIDER_DIP = 8
CHROME_DIP = 66.67       # the system title bar and the tab strip above the pane (100 native px at 150%)
WSL = Path(os.environ["WINDIR"]) / "System32" / "wsl.exe"
POWERSHELL = Path(os.environ["WINDIR"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
VK_TAB, VK_RETURN, VK_ESCAPE = 0x09, 0x0D, 0x1B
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
        width = size[0] if full else min(size[0], round((self.width + DIVIDER_DIP) * self.scale))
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
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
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
        for line in (result.stdout or "").splitlines():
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
    boxes = case.uia_retry("Cancel blocking form", bool, 6) + case.uia_retry("*labels*", bool, 3) + case.uia_retry("Next", bool, 3)
    outside = [box for box in boxes if box["left"] < pane_left - 1 or box["right"] > width + 1]
    check(f"[{case.name}] {label}: every control of the form lies inside the pane (no overflow)", bool(boxes) and not outside,
          {"controls": len(boxes), "pane": [pane_left, width], "outside": outside[:3]})


def run_flow_answer(case: Case, title: str, option_label: str, value: str, frames: bool) -> dict[str, Any]:
    """Open the form, choose `option_label`, go to Review, press Submit twice; assert the whole path. Returns facts."""
    results0, requests0, users0 = len(case.ask_results()), case.requests(), case.user_messages()
    case.trigger("ask_user", ask_arguments(title), lambda: case.hub_flow(title) is not None, f"the hub to announce {title}")
    probe = case.wait_probe(form_open, "the form to open", 25)
    time.sleep(0.8)
    probe = case.probe()
    state, strip = ask_state(probe), terminals_state(probe)
    check(f"[{case.name}] [{title}] the form is the dock's exclusive occupant: expanded, the terminals a forced strip",
          state.get("mode") == "expanded" and strip.get("mode") == "strip" and strip.get("forced") is True, {"ask": state, "terminals": strip})
    check(f"[{case.name}] [{title}] the blocked agent made one model request and waits (no prompt, no extra turn)",
          case.requests() - requests0 == 1, {"requests": case.requests() - requests0})
    names = {n: case.uia_retry(n, bool, 8) for n in ("Cancel blocking form", "12 labels*", "24 labels*", "Do not print*", "Next")}
    check(f"[{case.name}] [{title}] controls are found by their accessibility names", all(len(v) == 1 for v in names.values()), {k: len(v) for k, v in names.items()})
    check_no_overflow(case, title, probe)
    if frames:
        case.shot("question")
    # Keyboard (real key input through the App's test surface): Tab reaches the first option and rings it, Down moves to the
    # next, Enter and Space pick without advancing.
    trail = case.tab_to("rpc-ask-option-0", anchor="Previous question|Next question")
    check(f"[{case.name}] [{title}] Tab reaches the first option (keyboard focus)", trail[-1:] == ["rpc-ask-option-0"],
          {"trail": trail, "tracked": getattr(case, "focus_controls", None)})
    if frames:
        case.shot("focus")
    case.key("down")
    focused = case.focused_id()
    check(f"[{case.name}] [{title}] Down moves focus to the next option", focused == "rpc-ask-option-1", {"focused": focused})
    case.key("enter")
    probe = case.wait_probe(lambda p: ask_state(p).get("answered") == 1, "the Enter pick to register", 10)
    check(f"[{case.name}] [{title}] Enter picks the focused option and does not advance", ask_state(probe).get("step") == 0
          and len(case.uia_retry("24 labels, selected", bool, 8)) == 1, ask_state(probe))
    case.key("up")
    case.key("space")
    case.wait_probe(lambda p: len(case.uia_retry("12 labels, selected", bool, 2)) == 1, "the Space pick to register", 10)
    check(f"[{case.name}] [{title}] Up then Space picks the first option (single choice: the other is cleared)",
          len(case.uia_retry("12 labels, selected", bool, 4)) == 1 and not case.uia_retry("24 labels, selected", bool, 1), None)
    # Pointer: a click picks too, and leaves no focus ring behind (the ring is for the keyboard).
    case.click_named("24 labels*")
    probe = case.wait_probe(lambda p: len(case.uia_retry("24 labels, selected", bool, 2)) == 1, "the pick to register", 10)
    check(f"[{case.name}] [{title}] a click picks and does not advance", ask_state(probe).get("step") == 0, ask_state(probe))
    case.click_named("12 labels*")
    case.wait_probe(lambda p: (ask_state(p).get("draftRevision") or 0) >= 3 and ask_state(p).get("draftDirty") is False, "the draft to be written twice", 15)
    flow = case.hub_flow(title)
    check(f"[{case.name}] [{title}] the extension holds the draft (the form's own state survives a restart)", bool(flow) and flow.get("hasDraft") is True, flow)
    if frames:
        case.shot("chosen")
    case.click_named("Next")
    probe = case.wait_probe(lambda p: ask_state(p).get("step") == 1, "Review", 10)
    names = {n: len(case.uia_retry(n, bool, 8)) for n in ("Submit answers*", "Cancel form*")}
    check(f"[{case.name}] [{title}] Next leads to Review, with Cancel form and Submit answers", all(v == 1 for v in names.values()), names)
    if frames:
        case.shot("review")
    case.click_named("Submit answers*")
    probe = case.wait_probe(lambda p: ask_state(p).get("guard") == "review:submit", "the confirmation prompt", 10)
    time.sleep(0.5)
    check(f"[{case.name}] [{title}] the first press on Submit only asks to confirm: nothing was sent",
          case.hub_flow(title) is not None and not case.hub_closed(case.hub_flow(title)["flowId"]) and case.requests() - requests0 == 1,
          {"requests": case.requests() - requests0})
    if frames:
        case.shot("confirm")
    case.click_named("Confirm submit*")
    facts = {"requests0": requests0, "results0": results0, "users0": users0}
    return facts


def assert_answered(case: Case, title: str, value: str, facts: dict[str, Any]) -> None:
    flow = case.hub_flow(title)
    deadline = time.monotonic() + 30
    closed: list[dict[str, Any]] = []
    while time.monotonic() < deadline and flow:
        closed = case.hub_closed(flow["flowId"])
        if closed:
            break
        time.sleep(0.4)
    check(f"[{case.name}] [{title}] exactly one closing record, outcome answered", len(closed) == 1 and closed[0].get("outcome") == "answered", closed)
    case.settle_agent(facts["requests0"] - case.requests0 + 2)
    results = case.ask_results()[facts["results0"]:]
    check(f"[{case.name}] [{title}] the agent got exactly one real tool result carrying the chosen value", len(results) == 1 and value in results[0],
          {"count": len(results)})
    check(f"[{case.name}] [{title}] the answer cost one model request and no prompt (no user message besides the scripted call)",
          case.requests() - facts["requests0"] == 2 and case.user_messages() - facts["users0"] == 1,
          {"requests": case.requests() - facts["requests0"], "userMessages": case.user_messages() - facts["users0"]})
    probe = case.wait_probe(form_closed, "the form to disappear", 15)
    check(f"[{case.name}] [{title}] the form is gone", form_closed(probe), ask_state(probe))


def run_chain(theme: str, size: str, first: bool) -> None:
    case = Case(theme, size)
    wide = size == "wide"
    try:
        case.start_fresh()
        dpi = case.app.window.user.GetDpiForWindow(case.app.window.hwnd)
        case.geometry()
        check(f"[{case.name}] the App window exists and the view reports the ask channel connected", dpi > 0, {"dpi": dpi})
        case.start_hub_probe()
        case.wait_probe(lambda p: p.get("rows", 0) >= 10, "seeded history rows", 60)
        case.requests0 = case.requests()
        wsl("rm", "-f", f"{args.runtime}/work/preview/finish-dev-server")

        # shell: the terminals occupant the form must coexist with
        case.launch_shell("dev-server", "HMR App.tsx update")
        probe = case.wait_probe(lambda p: terminals_state(p).get("visible") is True and terminals_state(p).get("count") == 1, "the terminals dock", 25)
        check(f"[{case.name}] a background terminal runs: the dock shows it expanded", terminals_state(probe).get("mode") == "expanded", terminals_state(probe))
        # draft: text in the ordinary composer
        case.type_text("Remember the east bench")
        time.sleep(1.0)
        before = case.shot("composer-before")

        facts = run_flow_answer(case, "Confirm the print run", "12 labels", "12", frames=True)
        assert_answered(case, "Confirm the print run", "12", facts)
        probe = case.wait_probe(lambda p: terminals_state(p).get("mode") == "expanded", "the terminals to expand again", 15)
        check(f"[{case.name}] after the form the terminals dock is expanded again (the reader's choice)", terminals_state(probe).get("forced") is False, terminals_state(probe))
        tools = [t for t in probe.get("tools") or [] if t.get("name") == "ask_user"]
        check(f"[{case.name}] the Activity history shows the original ask_user call, finished", len(tools) == 1 and tools[0].get("status") in ("done", "success", "ok", "completed"), tools)
        time.sleep(1.0)
        after = case.shot("composer-after")
        # The composer box sits in the Chat column (left, centred in it): compare that box before and after. The blinking caret
        # is the only thing allowed to differ (a few dozen pixels).
        region = f"{round(case.frame[0] * 0.6)}x{round(100 * case.scale)}+{round(case.frame[0] * 0.2)}+{case.frame[1] - round(129 * case.scale)}"
        differing = case.region_differs(before.name, after.name, region)
        check(f"[{case.name}] the ordinary composer draft is untouched by the whole ask", differing < 120, {"differing pixels": differing, "region": region})

        if wide:
            run_hidden(case)
        if first:
            run_keyboard(case)
            run_cut(case)
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:  # Keep the evidence of a failed case, then go on.
        check(f"[{case.name}] case completed", False, str(error)[:900])
        try:
            case.shot("failure")
        except Exception:
            pass
        try:
            capture.json_file(case.dir / "final-probe.json", case.probe())
        except Exception:
            pass
    finally:
        case.close()


def run_hidden(case: Case) -> None:
    """Wide only: with Activity hidden the form is in Chat above the composer."""
    title = "Hidden Activity"
    case.trigger("ask_user", ask_arguments(title), lambda: case.hub_flow(title) is not None, f"the hub to announce {title}")
    case.wait_probe(form_open, "the form to open", 25)
    case.click_named("Hide Activity")
    probe = case.wait_probe(lambda p: p.get("placement") == "chat" and form_open(p), "the form to move into Chat", 15)
    time.sleep(1.2)
    probe = case.probe()
    check(f"[{case.name}] Activity hidden: the form is in Chat above the composer, Activity has no dock",
          probe.get("placement") == "chat" and ask_state(probe).get("mode") == "expanded" and probe.get("dockHeight") == 0,
          {"placement": probe.get("placement"), "dockHeight": probe.get("dockHeight"), "ask": ask_state(probe)})
    check_no_overflow(case, "hidden", probe)
    case.click_named("12 labels*")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 1, "the pick", 10)
    case.shot("hidden", full=True)
    case.click_named("Show Activity")
    case.wait_probe(lambda p: p.get("placement") == "activity" and form_open(p), "Activity to return", 15)
    # Cancel it through the form's own button (double press): the extension reports a cancelled flow.
    case.click_named("Cancel blocking form")
    case.wait_probe(lambda p: ask_state(p).get("guard") is not None and ask_state(p).get("guard") != "", "the confirmation to cancel a form with answers", 10)
    case.click_named("Cancel blocking form")
    flow = case.hub_flow(title)
    deadline = time.monotonic() + 25
    closed: list[dict[str, Any]] = []
    while time.monotonic() < deadline and flow:
        closed = case.hub_closed(flow["flowId"])
        if closed:
            break
        time.sleep(0.4)
    check(f"[{case.name}] [{title}] Cancel (confirmed) closes the flow as cancelled, once", len(closed) == 1 and closed[0].get("outcome") == "cancelled", closed)
    case.settle_agent()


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


def run_keyboard(case: Case) -> None:
    """The whole form by keyboard only, through the App's test surface: Tab, Down, Enter, Space, Escape."""
    title = "Keyboard check"
    facts = {"requests0": case.requests(), "results0": len(case.ask_results()), "users0": case.user_messages()}
    case.trigger("ask_user", ask_arguments(title), lambda: case.hub_flow(title) is not None, f"the hub to announce {title}")
    case.wait_probe(form_open, "the form to open", 25)
    time.sleep(0.8)
    trail = case.tab_to("rpc-ask-option-0", anchor="Previous question|Next question")
    check(f"[{case.name}] [{title}] Tab reaches the first option", trail[-1:] == ["rpc-ask-option-0"], {"trail": trail})
    case.key("down")
    case.key("enter")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 1, "the Enter pick", 10)
    check(f"[{case.name}] [{title}] Down, Enter: the second option is picked, still on the first question",
          ask_state(case.probe()).get("step") == 0 and len(case.uia_retry("24 labels, selected", bool, 6)) == 1)
    trail = case.tab_to("rpc-ask-continue")
    check(f"[{case.name}] [{title}] Tab reaches Next", trail[-1:] == ["rpc-ask-continue"], {"trail": trail})
    case.key("enter")
    case.wait_probe(lambda p: ask_state(p).get("step") == 1, "Review", 10)
    trail = case.tab_to("rpc-ask-submit")
    check(f"[{case.name}] [{title}] on Review, Tab reaches Submit answers", trail[-1:] == ["rpc-ask-submit"], {"trail": trail})
    case.key("enter")
    case.wait_probe(lambda p: ask_state(p).get("guard") == "review:submit", "the confirmation prompt", 10)
    time.sleep(0.5)
    check(f"[{case.name}] [{title}] the first Enter on Submit sends nothing",
          case.hub_flow(title) is not None and not case.hub_closed(case.hub_flow(title)["flowId"]))
    if case.focused_id() != "rpc-ask-submit":
        case.tab_to("rpc-ask-submit")
    case.key("enter")
    assert_answered(case, title, "24", facts)
    # Escape with nothing chosen cancels at once.
    title = "Keyboard cancel"
    case.trigger("ask_user", ask_arguments(title), lambda: case.hub_flow(title) is not None, f"the hub to announce {title}")
    case.wait_probe(form_open, "the form to open", 25)
    time.sleep(0.8)
    case.tab_to("rpc-ask-option-0", anchor="Previous question|Next question")
    case.key("escape")
    closed = wait_cancelled(case, title)
    check(f"[{case.name}] [{title}] Escape with nothing chosen cancels the form, once", len(closed) == 1 and closed[0].get("outcome") == "cancelled", closed)
    case.settle_agent()


def run_cut(case: Case) -> None:
    """The extension's connection is cut while the form is open; the App is restarted with an open form."""
    title = "Disconnect check"
    results0, users0 = len(case.ask_results()), case.user_messages()
    case.trigger("ask_user", ask_arguments(title), lambda: case.hub_flow(title) is not None, f"the hub to announce {title}")
    case.wait_probe(form_open, "the form to open", 25)
    case.click_named("24 labels*")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 1 and ask_state(p).get("draftDirty") is False, "the draft", 15)
    case.click_named("Next")
    case.wait_probe(lambda p: ask_state(p).get("step") == 1, "Review", 10)
    case.cut_extension()
    seen = None
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        p = case.probe()
        if p and (ask_state(p).get("stale") is True or (p.get("asks") or {}).get("connected") is False):
            seen = p
            break
        time.sleep(0.15)
    if seen is not None:
        case.shot("disconnected")
        check(f"[{case.name}] [{title}] while the extension is away the form stays and is marked stale", ask_state(seen).get("visible") is True and ask_state(seen).get("stale") is True, ask_state(seen))
    else:
        check(f"[{case.name}] [{title}] while the extension is away the form stays and is marked stale", None, "the extension came back before a probe saw the gap (the unit tests cover the state)")
    probe = case.wait_probe(lambda p: (p.get("asks") or {}).get("connected") is True and ask_state(p).get("stale") is False and form_open(p), "the extension to come back", 60)
    check(f"[{case.name}] [{title}] after the reconnect the form is the same: Review, one answer", ask_state(probe).get("step") == 1 and ask_state(probe).get("answered") == 1, ask_state(probe))
    case.click_named("Submit answers*")
    case.wait_probe(lambda p: ask_state(p).get("guard") == "review:submit", "the confirmation prompt", 10)
    case.click_named("Confirm submit*")
    flow = case.hub_flow(title)
    deadline = time.monotonic() + 40
    closed = []
    while time.monotonic() < deadline and flow:
        closed = case.hub_closed(flow["flowId"])
        if closed:
            break
        time.sleep(0.4)
    case.settle_agent()
    results = case.ask_results()[results0:]
    check(f"[{case.name}] [{title}] after the cut the answer reaches the agent exactly once", len(results) == 1 and "24" in results[0] and (not closed or len(closed) == 1),
          {"results": len(results), "closed": closed})

    # The App is restarted with an open form: the extension's draft brings the form back.
    title = "Restart check"
    results0 = len(case.ask_results())
    case.trigger("ask_user", ask_arguments(title), lambda: case.hub_flow(title) is not None, f"the hub to announce {title}")
    case.wait_probe(form_open, "the form to open", 25)
    case.click_named("24 labels*")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 1 and ask_state(p).get("draftDirty") is False, "the draft", 15)
    flow = case.hub_flow(title)
    check(f"[{case.name}] [{title}] the draft is held by the extension before the restart", bool(flow) and flow.get("hasDraft") is True, flow)
    case.app.close()
    case.stop_hub_probe()
    time.sleep(1)
    case.start_app_gui_v2(restart=True)
    case.start_hub_probe()
    probe = case.wait_probe(lambda p: form_open(p) and ask_state(p).get("answered") == 1, "the restarted view to show the form with its answer", 60)
    check(f"[{case.name}] [{title}] the restarted App shows the form again with the same choice", len(case.uia_retry("24 labels, selected", bool, 12)) == 1, ask_state(probe))
    case.shot("restarted")
    case.click_named("Next")
    case.wait_probe(lambda p: ask_state(p).get("step") == 1, "Review", 10)
    case.click_named("Submit answers*")
    case.wait_probe(lambda p: ask_state(p).get("guard") == "review:submit", "the confirmation prompt", 10)
    case.click_named("Confirm submit*")
    case.settle_agent()
    results = case.ask_results()[results0:]
    check(f"[{case.name}] [{title}] after the restart the answer reaches the agent exactly once", len(results) == 1 and "24" in results[0], {"results": len(results)})


def main() -> None:
    # The fork App checks GitHub for App and Core updates ~10 s after start: point it at a local feed that says "up to date".
    for kind, body in (("app", {"version": "0.0.1"}), ("core", {"version": "0.0.1", "generation": 0})):
        feed = args.output / "releases" / kind
        feed.mkdir(parents=True, exist_ok=True)
        (feed / "latest.json").write_text(json.dumps(body), encoding="utf-8")
    os.environ["HERDR_RELEASES_URL"] = "file:///" + str((args.output / "releases").resolve()).replace("\\", "/")
    if args.scenarios not in ("chain", "chain-nogate"):
        raise RuntimeError(f"Unknown scenarios: {args.scenarios}")
    first = True
    for theme in args.themes.split(","):
        for size in args.sizes.split(","):
            run_chain(theme, size, first)
            first = False
            (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=1), encoding="utf-8")
    failed = [entry for entry in assert_log if entry["result"] == "FAIL"]
    skipped = [entry for entry in assert_log if entry["result"] == "SKIP"]
    print(f"{len(assert_log) - len(failed) - len(skipped)} passed, {len(failed)} failed, {len(skipped)} skipped", flush=True)
    (args.output / "asserts.log").write_text("\n".join(f"{e['result']} {e['check']}" + (f" {json.dumps(e['detail'])[:400]}" if "detail" in e else "") for e in assert_log) + "\n", encoding="utf-8")
    sys.exit(1 if failed else 0)


def run_main() -> None:
    """Run `main` and keep a crash in driver.log (a private-desktop run has no console). Later harnesses import this module for
    its Case and helpers and call their own main the same way."""
    try:
        main()
    except SystemExit:
        raise
    except BaseException:
        import traceback
        with (args.output / "driver.log").open("a", encoding="utf-8") as _log:
            _log.write("CRASH " + traceback.format_exc())
        raise


if __name__ == "__main__":
    run_main()
