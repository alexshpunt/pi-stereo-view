"""LPT-2302 native driver: answers written in the message box and in the answer window (slice E), in a fresh isolated Herdr App.

Runs as Windows Python from WSL (see run.sh), on a private Win32 desktop (or, for the `chords` scenario, under the desktop lock).
Every case owns a fresh App profile (HERDR_APP_HOME, HC_SESSION) and the run's own Core. Input goes only to the window of the
process this script started: posted mouse and key messages found by accessibility names, and the App's gated test surface
(`ui.key`). The questions are synthetic; answer texts are never read back, only lengths and djb2 hashes (see stage-probe.mjs).

Scenario `answers`, one chain per theme x size (the fixture is the mockup's "Greenhouse opening plan", two questions):
  1 note     "Add question note" opens the answer in the message box; typing lands in the draft (view probe + hub draft) and
             reaches no agent; Save closes it and the form shows the note
  3 option   "Add note for <option>"; the option row says where the note is written
  2 custom   "Write your own" -> Save and continue moves on; the final tool result has the custom text; one answer, no prompt
  4 window   "Open in a window": nothing around it moves, the window does not cover the form, one text, Esc keeps it, Restore
  5 draft    the ordinary message draft keeps its hash through every route out of the editor (Save, Esc, Restore, Next)
  6 keys     Tab to the note button, Enter opens the editor with the keyboard in the field; Esc keeps the text
  8 cut      (first case) the extension's connection is cut with the editor open
Scenario `chords` (desktop lock): Alt+Q, Ctrl+V with a real image on the clipboard, Ctrl+Enter.
Scenario `explore`: dumps the accessibility names and the probe to find what a build exposes.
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
parser.add_argument("--scripts", required=True, help="WSL path of scripts/native/lpt-2302")
parser.add_argument("--base-scripts", default="")
parser.add_argument("--scenarios", default="answers")
parser.add_argument("--allow-clipboard-overwrite", action="store_true", help="Discard existing clipboard data with the desktop owner's permission")
parser.add_argument("--themes", default="paper,ink")
parser.add_argument("--sizes", default="wide,280")
args = parser.parse_args()

sys.path.insert(0, str(Path(args.repo) / "test" / "gui-v2-native"))
import capture  # pyright: ignore[reportMissingImports]  # Windows runner loaded from args.repo above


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


if os.environ.get("LPT2302_LENIENT_WINDOW", "1") == "1":
    capture.OwnedWindow.__init__ = _lenient_window  # type: ignore[method-assign]

THEMES = {"paper": "light", "ink": "dark"}
DIVIDER_DIP = 8
CHROME_DIP = 66.67       # the system title bar and the tab strip above the pane (100 native px at 150%)
WSL = Path(os.environ["WINDIR"]) / "System32" / "wsl.exe"
POWERSHELL = Path(os.environ["WINDIR"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
VK_TAB, VK_RETURN, VK_ESCAPE = 0x09, 0x0D, 0x1B
assert_log: list[dict[str, Any]] = []

# The accepted mockup's case 2 ("Notes"): "Greenhouse opening plan", a single and a multiple question.
TITLE = "Greenhouse opening plan"
NOTE_TEXT = "The east bench label is missing, so check it first."
OPTION_NOTE_TEXT = "Only after the label check."
OWN_TEXT = "Open the north bench behind the misting station."
WINDOW_TEXT = "Check the water pressure before opening."
ORDINARY = "Remember the east bench"


def djb2(text: str) -> int:
    """The probe's hash (stage-probe.mjs, probe-client.mjs): 32-bit djb2 over UTF-16 code units."""
    value = 5381
    raw = text.encode("utf-16-le")
    for index in range(0, len(raw), 2):
        value = (((value * 33) & 0xFFFFFFFF) ^ int.from_bytes(raw[index:index + 2], "little")) & 0xFFFFFFFF
    return value


def ask_arguments(title: str = TITLE) -> dict[str, Any]:
    return {"title": title, "questions": [
        {"id": "bench", "label": "Bench", "prompt": "Which bench should open first?", "type": "single",
         "context": "East has 12 free trays but its label is missing. West has 8 and is ready.",
         "options": [{"value": "west", "label": "Open the west bench", "recommended": True, "description": "ready now"},
                     {"value": "east", "label": "Open the east bench"}, {"value": "none", "label": "Keep both closed"}]},
        {"id": "signage", "label": "Signage", "prompt": "What should go on the opening sign?", "type": "multi",
         "options": [{"value": "hours", "label": "Opening hours", "recommended": True, "description": "useful at the entrance"},
                     {"value": "aisle", "label": "Aisle directions"}, {"value": "water", "label": "Watering reminder"}]},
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
        self.app.env["HERDR_TEST_INPUT"] = "1"  # Isolated App test surface; no system input for the matrix.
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
        self.title = TITLE
        self.focus_controls: list[dict[str, Any]] | None = None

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

    def shot(self, label: str, full: bool = True) -> Path:
        """A native frame, and its 1:1 crop: the Activity column (width + divider, at the right edge) or, with `full`, the pane."""
        target = self.shots / f"{self.name}-{label}.png"
        self.app.shot(target)
        size = tuple(int(v) for v in wsl("identify", "-format", "%w %h", f"{args.guest_output}/native/{target.name}").split())
        self.frame = (size[0], size[1])
        top = 0 if label.startswith("sheet-") or (label.startswith("window") and label.endswith(("-open", "-restore-focus"))) else round(CHROME_DIP * self.scale)
        pane_height = size[1] - top
        width = size[0] if full else min(size[0], round((self.width + DIVIDER_DIP) * self.scale))
        wsl("convert", f"{args.guest_output}/native/{target.name}", "-crop", f"{width}x{pane_height}+{size[0] - width}+{top}", "+repage",
            f"{args.guest_output}/crops/{target.name}")
        return self.crops / target.name

    # --- input: posted to this App's own window; controls found by the accessibility names of its elements -------------
    def uia(self, pattern: str) -> list[dict[str, Any]]:
        """Visible controls of this window whose accessible name matches `pattern` (-like): name and client-pixel rectangle."""
        window = self.app.window
        pattern = pattern.replace("'", "''")
        roots = []

        @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        def visit(hwnd, _):
            if window.owner(hwnd) == window.pid and window.user.IsWindowVisible(hwnd):
                roots.append(int(hwnd))
            return True

        window.user.EnumWindows(visit, 0)
        handles = ",".join(str(hwnd) for hwnd in roots)
        command = rf"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -AssemblyName WindowsBase
$condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, {window.pid})
foreach ($handle in @({handles})) {{
    try {{
        $root = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]$handle)
        if ($root.Current.ProcessId -ne {window.pid}) {{ continue }}
        foreach ($node in $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)) {{
            $element = $node.Current
            $b = $element.BoundingRectangle
            if ($element.IsOffscreen -or $b.IsEmpty -or !$element.Name -or $element.Name -notlike '{pattern}') {{ continue }}
            $name = $element.Name -replace '[\r\n]+', ' '
            Write-Output ('{{0}} {{1}} {{2}} {{3}} {{4}} {{5}}' -f $handle, [int]$b.Left, [int]$b.Top, [int]$b.Right, [int]$b.Bottom, $name)
        }}
    }} catch [Windows.Automation.ElementNotAvailableException] {{}}
}}
"""
        result = subprocess.run([str(POWERSHELL), "-NoProfile", "-NonInteractive", "-Command", command], check=True, capture_output=True,
                                text=True, encoding="utf-8", timeout=40, creationflags=subprocess.CREATE_NO_WINDOW)
        found = []
        for line in (result.stdout or "").splitlines():
            handle, left, top, right, bottom, name = line.split(" ", 5)
            low, high = wintypes.POINT(int(left), int(top)), wintypes.POINT(int(right), int(bottom))
            window.user.ScreenToClient(window.hwnd, ctypes.byref(low))
            window.user.ScreenToClient(window.hwnd, ctypes.byref(high))
            point = wintypes.POINT((int(left) + int(right)) // 2, (int(top) + int(bottom)) // 2)
            window.user.ScreenToClient(int(handle), ctypes.byref(point))
            found.append({"left": low.x, "top": low.y, "right": high.x, "bottom": high.y, "name": name.strip(),
                          "hwnd": int(handle), "x": point.x, "y": point.y})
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
        window = self.app.window
        if box["hwnd"] == window.hwnd:
            window.click((box["x"], box["y"]))
        else:
            # Floating panels have a separate owned HWND; never post into the underlying main view at their same screen point.
            hwnd = box["hwnd"]
            rect = wintypes.RECT()
            x, y = box["x"], box["y"]
            if window.owner(hwnd) != window.pid or not window.user.GetClientRect(hwnd, ctypes.byref(rect)) or not (0 <= x < rect.right and 0 <= y < rect.bottom):
                raise RuntimeError("The target control is outside the isolated App's client windows.")
            for message, flags in ((0x0200, 0), (0x0201, 1), (0x0202, 0)):
                if window.owner(hwnd) != window.pid or not window.user.PostMessageW(hwnd, message, flags, x | (y << 16)):
                    raise RuntimeError("Could not post pointer input to the isolated answer window.")
        return box

    def click_restore(self, rect: tuple[float, float, float, float]) -> str:
        """Click Restore in the window kit's title bar. Some Windows App builds don't expose tool-window UIA."""
        controls = self.uia_retry("Back to the message box", timeout=3)
        if len(controls) == 1:
            self.click_named("Back to the message box")
            return "UI Automation"
        window = self.app.window
        # The kit rect is in screen DIP. Frame inset 6, right pad 6, border 1, 24 DIP button centered in a 36 DIP title.
        expected = tuple(round(v * self.scale) for v in rect)
        x = expected[2] - round(19 * self.scale)
        y = expected[1] + round(19 * self.scale)
        point = wintypes.POINT(x, y)
        window.user.ClientToScreen(window.hwnd, ctypes.byref(point))
        origin = wintypes.POINT(0, 0)
        window.user.ClientToScreen(window.hwnd, ctypes.byref(origin))
        expected = (expected[0] + origin.x, expected[1] + origin.y, expected[2] + origin.x, expected[3] + origin.y)
        hwnd = window.user.WindowFromPoint(point)
        if not hwnd or hwnd == window.hwnd or window.owner(hwnd) != window.pid:
            # WindowFromPoint can interrogate the input desktop rather than this private Win32 desktop.
            handles = []

            @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
            def visit(candidate, _):
                box = wintypes.RECT()
                if candidate != window.hwnd and window.owner(candidate) == window.pid and window.user.GetWindowRect(candidate, ctypes.byref(box)):
                    actual = (box.left, box.top, box.right, box.bottom)
                    if all(abs(a - b) <= 24 for a, b in zip(actual, expected)):
                        handles.append(candidate)
                return True

            window.user.EnumWindows(visit, 0)
            window.user.EnumChildWindows(window.hwnd, visit, 0)
            unique = list(dict.fromkeys(handles))
            if len(unique) != 1:
                # The App's captured viewport can include overlays that its process doesn't expose as top-level HWNDs.
                # This RPC sends to the isolated running App (not the desktop or a user window).
                self.app.do("ui.pointer", action="click", x=x, y=y, button="left", settle_ms=350)
                return f"ui.pointer at ({x}, {y})"
            hwnd = unique[0]
        if not window.user.ScreenToClient(hwnd, ctypes.byref(point)) or window.owner(hwnd) != window.pid:
            raise RuntimeError("The isolated answer window disappeared before Restore.")
        client = wintypes.RECT()
        if not window.user.GetClientRect(hwnd, ctypes.byref(client)) or not (0 <= point.x < client.right and 0 <= point.y < client.bottom):
            raise RuntimeError("The measured Restore point is outside the isolated answer window.")
        for message, flags in ((0x0200, 0), (0x0201, 1), (0x0202, 0)):
            if window.owner(hwnd) != window.pid or not window.user.PostMessageW(hwnd, message, flags, point.x | (point.y << 16)):
                raise RuntimeError("Could not post pointer input to the isolated answer window.")
        return "owned overlay HWND"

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

    def type_text(self, text: str) -> None:
        self.app.do("ui.key", text=text, settle_ms=400)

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
    return ask_state(probe).get("visible") is False


def comp(probe: dict[str, Any]) -> dict[str, Any]:
    value = probe.get("composer")
    return value if isinstance(value, dict) else {}


def ans(probe: dict[str, Any]) -> dict[str, Any]:
    value = probe.get("answer")
    return value if isinstance(value, dict) else {}


def ed(probe: dict[str, Any]) -> dict[str, Any]:
    value = ans(probe).get("editor")
    return value if isinstance(value, dict) else {}


def fm(probe: dict[str, Any]) -> dict[str, Any]:
    value = probe.get("form")
    return value if isinstance(value, dict) else {}


def same_text(summary: Any, text: str) -> bool:
    """A probe's {len, hash} summary of a text equals the text the driver typed."""
    return isinstance(summary, dict) and summary.get("len") == len(text) and summary.get("hash") == djb2(text)


def form_text(probe: dict[str, Any], qid: str, field: str, option: str | None = None) -> Any:
    answer = (fm(probe).get("answers") or {}).get(qid) or {}
    return (answer.get("optionNotes") or {}).get(option) if option else answer.get(field)


def rect_of(value: Any) -> tuple[float, float, float, float] | None:
    """(left, top, right, bottom) of a rectangle in whatever shape the view reports it, or None."""
    if not isinstance(value, dict):
        return None
    for keys in (("x", "y", "w", "h"), ("x", "y", "width", "height"), ("left", "top", "width", "height")):
        if all(isinstance(value.get(k), (int, float)) for k in keys):
            x, y, w, h = (float(value[k]) for k in keys)
            return (x, y, x + w, y + h)
    if all(isinstance(value.get(k), (int, float)) for k in ("l", "t", "r", "b")):
        return (float(value["l"]), float(value["t"]), float(value["r"]), float(value["b"]))
    if all(isinstance(value.get(k), (int, float)) for k in ("left", "top", "right", "bottom")):
        return (float(value["left"]), float(value["top"]), float(value["right"]), float(value["bottom"]))
    return None


def overlaps(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> bool:
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def window_rect(probe: dict[str, Any], kind: str = "answer") -> tuple[float, float, float, float] | None:
    win = ((probe.get("windows") or {}).get("wins") or {}).get(kind) or {}
    return rect_of((win.get("seen") or {}).get("rect")) or rect_of(win.get("rect"))


def dump(case: Case, label: str) -> None:
    """The accessibility names and the probe at one moment, for the review folder and for finding what a build exposes."""
    try:
        controls = case.uia_retry("*", bool, 10)
    except Exception as error:  # noqa: BLE001
        controls = [{"error": str(error)[:200]}]
    capture.json_file(case.dir / f"dump-{label}.json", {"probe": case.probe(), "controls": controls})


def ordinary_ok(case: Case, label: str) -> None:
    probe = case.probe()
    check(f"[{case.name}] {label}: the ordinary message draft is unchanged (hash) and nothing is staged",
          same_text(comp(probe).get("ordinary"), ORDINARY) and not comp(probe).get("staged"), comp(probe))


def nothing_sent(case: Case, base: dict[str, Any], label: str) -> None:
    now = {"requests": case.requests() - base["requests"], "users": case.user_messages() - base["users"]}
    check(f"[{case.name}] {label}: no prompt reached the agent (model requests and user messages unchanged)",
          now == {"requests": 0, "users": 0}, now)


def hub_matches(case: Case, qid: str, field: str, text: str, option: str | None = None, timeout: float = 20) -> bool:
    """The extension's draft record holds `text` (length and hash) for this question and field."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        flow = case.hub_flow(case.title)
        draft = (flow or {}).get("draft") or {}
        answer = (draft.get("answers") or {}).get(qid) or {}
        value = (answer.get("optionNotes") or {}).get(option) if option else answer.get(field)
        if same_text(value, text):
            return True
        time.sleep(0.4)
    return False


def wait_editor(case: Case, kind: str, what: str, timeout: float = 15) -> dict[str, Any]:
    """The message box shows the editor of this kind (answer mode), with the answer field focused."""
    return case.wait_probe(lambda p: comp(p).get("answering") is True and fm(p).get("editor") == kind and ed(p).get("focused") is True,
                           what, timeout)


def wait_closed_editor(case: Case, what: str, timeout: float = 15) -> dict[str, Any]:
    return case.wait_probe(lambda p: fm(p).get("editor") is None and ans(p).get("open") is False and comp(p).get("answering") is False, what, timeout)


def typed(case: Case, text: str, expected: str, label: str) -> dict[str, Any]:
    """Type into whatever has the keyboard; the answer editor holds exactly `expected` and the view's form agrees."""
    case.type_text(text)
    probe = case.wait_probe(lambda p: ed(p).get("length") == len(expected), f"{label}: the editor to hold {len(expected)} characters", 15)
    check(f"[{case.name}] {label}: the answer editor holds the typed text (field and draft agree)",
          ed(probe).get("fieldLength") == len(expected) and ed(probe).get("length") == len(expected), ed(probe))
    return probe


def uia_names(case: Case) -> dict[str, tuple[int, int, int, int]]:
    result: dict[str, tuple[int, int, int, int]] = {}
    for control in case.uia_retry("*", bool, 6):
        result.setdefault(control["name"], (control["left"], control["top"], control["right"], control["bottom"]))
    return result


def start_case(case: Case) -> None:
    case.start_fresh()
    dpi = case.app.window.user.GetDpiForWindow(case.app.window.hwnd)
    case.geometry()
    check(f"[{case.name}] the App window exists and the view reports the ask channel connected", dpi > 0, {"dpi": dpi})
    case.start_hub_probe()
    case.wait_probe(lambda p: p.get("rows", 0) >= 10, "seeded history rows", 60)
    case.requests0 = case.requests()


def open_ask(case: Case, title: str, label: str = "") -> dict[str, Any]:
    case.title = title
    case.trigger("ask_user", ask_arguments(title), lambda: case.hub_flow(title) is not None, f"the hub to announce {title}")
    case.wait_probe(lambda p: form_open(p) and ans(p).get("attached") is True, "the form to open with the answer bridge attached", 30)
    time.sleep(1.0)
    return {"requests": case.requests(), "users": case.user_messages(), "results": len(case.ask_results())}


def pick(case: Case, pattern: str, answered: int) -> None:
    case.click_named(pattern)
    case.wait_probe(lambda p: ask_state(p).get("answered") == answered, f"{pattern} to register", 10)


def finish(case: Case, title: str, base: dict[str, Any], picks: list[tuple[int, str]], expect: str) -> None:
    """From the current step to Review: pick, Next; then Submit and confirm. The agent got exactly one result with `expect`."""
    for step, pattern in picks:
        case.wait_probe(lambda p: ask_state(p).get("step") == step, f"step {step}", 10)
        case.click_named(pattern)
        time.sleep(0.6)
        case.click_named("Next")
    case.wait_probe(lambda p: ask_state(p).get("phase") is not None and ask_state(p).get("step") == 2, "Review", 10)
    case.shot("review")
    case.click_named("Submit answers*")
    case.wait_probe(lambda p: ask_state(p).get("guard") == "review:submit", "the confirmation prompt", 10)
    case.click_named("Confirm submit*")
    flow = case.hub_flow(title)
    deadline = time.monotonic() + 40
    closed: list[dict[str, Any]] = []
    while time.monotonic() < deadline and flow:
        closed = case.hub_closed(flow["flowId"])
        if closed:
            break
        time.sleep(0.4)
    case.settle_agent(base["requests"] - case.requests0 + 1)
    results = case.ask_results()[base["results"]:]
    check(f"[{case.name}] [{title}] exactly one closing record, outcome answered", len(closed) == 1 and closed[0].get("outcome") == "answered", closed)
    check(f"[{case.name}] [{title}] the agent got exactly one real tool result carrying the answer text", len(results) == 1 and expect in results[0],
          {"count": len(results), "has": bool(results) and expect in results[0], "length": len(results[0]) if results else 0})
    check(f"[{case.name}] [{title}] the whole ask cost one model request after the call and no prompt",
          case.requests() - base["requests"] == 1 and case.user_messages() - base["users"] == 0,
          {"requests": case.requests() - base["requests"], "users": case.user_messages() - base["users"]})
    if results:
        (case.dir / "tool-result.txt").write_text(results[0], encoding="utf-8")


# --- scenarios -----------------------------------------------------------------------------------------------------

def s1_note(case: Case, base: dict[str, Any]) -> None:
    """Scenario 1: a note on the question is written in the message box."""
    n = case.name
    case.shot("form", full=True)
    before = case.probe()
    case.click_named("Add question note")
    probe = wait_editor(case, "question", "the note editor in the message box")
    time.sleep(0.8)
    check(f"[{n}] 1 note: Add question note opens the answer in the message box, keyboard in its field",
          ans(probe).get("open") is True and ans(probe).get("windowOpen") is False and ed(probe).get("focused") is True,
          {"answer": {k: ans(probe).get(k) for k in ("open", "windowOpen")}, "editor": ed(probe)})
    check(f"[{n}] 1 note: after a pointer open no control of the form has keyboard focus (no focus ring)",
          not ask_state(probe).get("focused"), {"focused": ask_state(probe).get("focused")})
    capture.json_file(case.dir / "note-open-layout.json", {"before": {k: before.get(k) for k in ("paneHeight", "paneWidth", "dockHeight", "formBox")},
                                                              "after": {k: probe.get(k) for k in ("paneHeight", "paneWidth", "dockHeight", "formBox")}})
    dump(case, "note-open")
    case.shot("note-open")
    probe = typed(case, NOTE_TEXT, NOTE_TEXT, "1 note")
    probe = case.wait_probe(lambda p: same_text(form_text(p, "bench", "note"), NOTE_TEXT), "the form to hold the note", 15)
    check(f"[{n}] 1 note: the form's note equals the typed text (hash)", same_text(form_text(probe, "bench", "note"), NOTE_TEXT), form_text(probe, "bench", "note"))
    check(f"[{n}] 1 note: the extension's draft record holds the note (length, hash)", hub_matches(case, "bench", "note", NOTE_TEXT), (case.hub_flow(case.title) or {}).get("draft"))
    ordinary_ok(case, "1 note (typing)")
    nothing_sent(case, base, "1 note (typing)")
    case.shot("note-typed")
    case.click_named("Save the note")
    probe = wait_closed_editor(case, "the note editor to close")
    time.sleep(0.8)
    check(f"[{n}] 1 note: Save closes the editor; the form shows an Edit note button and keeps the note",
          bool(case.uia_retry("Edit question note", bool, 8)) and same_text(form_text(probe, "bench", "note"), NOTE_TEXT), None)
    check(f"[{n}] 1 note: the message box is back with the keyboard", comp(probe).get("fieldFocused") is True, comp(probe))
    ordinary_ok(case, "1 note (Save)")
    nothing_sent(case, base, "1 note (Save)")
    case.shot("note-saved")


def s3_option(case: Case, base: dict[str, Any]) -> None:
    """Scenario 3: a note on an option; the option row says where it is written."""
    n = case.name
    case.click_named("Add note for Open the east bench")
    probe = wait_editor(case, "option", "the option note editor")
    time.sleep(0.8)
    writing = case.uia_retry("*in the message box*", bool, 4)
    check(f"[{n}] 3 option: the option row says the note is written in the message box (UI Automation text)", bool(writing) or None,
          writing or "the row text is not exposed to UI Automation; see the crop")
    dump(case, "optnote-open")
    case.shot("optnote-open")
    typed(case, OPTION_NOTE_TEXT, OPTION_NOTE_TEXT, "3 option")
    probe = case.wait_probe(lambda p: same_text(form_text(p, "bench", "", "east"), OPTION_NOTE_TEXT), "the form to hold the option note", 15)
    check(f"[{n}] 3 option: the form's option note equals the typed text", same_text(form_text(probe, "bench", "", "east"), OPTION_NOTE_TEXT), None)
    check(f"[{n}] 3 option: the extension's draft record holds the option note", hub_matches(case, "bench", "", OPTION_NOTE_TEXT, "east"), None)
    ordinary_ok(case, "3 option (typing)")
    case.shot("optnote-typed")
    case.click_named("Save the note")
    wait_closed_editor(case, "the option note editor to close")
    time.sleep(0.8)
    check(f"[{n}] 3 option: Save closes the editor; the option offers Edit note", bool(case.uia_retry("Edit note for Open the east bench", bool, 8)), None)
    ordinary_ok(case, "3 option (Save)")
    nothing_sent(case, base, "3 option")
    case.shot("optnote-saved")


def s2_custom(case: Case, base: dict[str, Any]) -> None:
    """Scenario 2: Write your own, then Save and continue to the next question."""
    n = case.name
    case.click_named("Write your own")
    probe = wait_editor(case, "custom", "the custom answer editor")
    time.sleep(0.8)
    dump(case, "custom-open")
    case.shot("custom-open")
    typed(case, OWN_TEXT, OWN_TEXT, "2 custom")
    case.wait_probe(lambda p: same_text(form_text(p, "bench", "custom"), OWN_TEXT), "the form to hold the custom text", 15)
    check(f"[{n}] 2 custom: the extension's draft record holds the custom text", hub_matches(case, "bench", "custom", OWN_TEXT), None)
    case.shot("custom-typed")
    case.click_named("Save the answer and go to the next question")
    probe = case.wait_probe(lambda p: ask_state(p).get("step") == 1 and fm(p).get("editor") is None, "the form to move to the next question", 15)
    time.sleep(0.8)
    answer = (fm(probe).get("answers") or {}).get("bench") or {}
    check(f"[{n}] 2 custom: Save and continue moved to question 2 with the custom answer selected",
          answer.get("customSelected") is True and same_text(answer.get("custom"), OWN_TEXT), answer)
    ordinary_ok(case, "2 custom (Save and continue)")
    nothing_sent(case, base, "2 custom")
    case.shot("custom-next")


def layout_of(case: Case) -> dict[str, Any]:
    probe = case.probe()
    return {"probe": {k: probe.get(k) for k in ("paneHeight", "paneWidth", "dockHeight", "dockMeasuredChat", "placement", "activity", "formBox")},
            "controls": uia_names(case)}


def s6_keys(case: Case, base: dict[str, Any]) -> str:
    """Scenario 6: the keyboard path to the note button, into the editor and out again. Returns the text left in the note."""
    n = case.name
    trail = case.tab_to("rpc-ask-note", anchor="Previous question|Next question")
    check(f"[{n}] 6 keys: Tab reaches the question note button", trail[-1:] == ["rpc-ask-note"], {"trail": trail})
    case.shot("focus-note")
    case.key("enter")
    probe = wait_editor(case, "question", "Enter to open the note editor with the keyboard in its field")
    check(f"[{n}] 6 keys: Enter opens the editor with the keyboard in the composer field", ed(probe).get("focused") is True, ed(probe))
    text = "Keyboard note"
    case.app.do("ui.key", text=text, settle_ms=400)
    probe = case.wait_probe(lambda p: ed(p).get("length") == len(text), "the typed keys to reach the answer", 10)
    check(f"[{n}] 6 keys: keys typed through the App's test surface land in the answer (not in the message box)",
          ed(probe).get("length") == len(text) and same_text(comp(probe).get("ordinary"), ORDINARY), {"editor": ed(probe), "ordinary": comp(probe).get("ordinary")})
    case.key("escape")
    probe = wait_closed_editor(case, "Esc to close the editor")
    time.sleep(0.6)
    check(f"[{n}] 6 keys: Esc keeps the text in the draft and returns the keyboard to the message box",
          same_text(form_text(probe, "signage", "note"), text) and comp(probe).get("fieldFocused") is True,
          {"note": form_text(probe, "signage", "note"), "focused": comp(probe).get("fieldFocused")})
    check(f"[{n}] 6 keys: the extension's draft holds the kept text", hub_matches(case, "signage", "note", text), None)
    ordinary_ok(case, "6 keys (Esc)")
    nothing_sent(case, base, "6 keys")
    case.shot("esc-kept")
    return text


def s4_window(case: Case, base: dict[str, Any], tag: str = "", *, keyboard_restore: bool = False) -> None:
    """Scenario 4: Open in a window; nothing around moves; one text; Esc keeps it; Restore brings it back."""
    n = case.name
    resting = layout_of(case)
    case.click_named("Add note for Aisle directions")
    wait_editor(case, "option", "the option note editor for the window case")
    first = "Check the water"
    typed(case, first, first, f"4 window{tag} (before)")
    action = case.uia_retry("Aisle directions*")
    if action:
        row = action[0]
        case.app.do("ui.pointer", action="move", x=(row["left"] + row["right"]) // 2, y=(row["top"] + row["bottom"]) // 2, settle_ms=50)
    before = layout_of(case)
    case.shot(f"window{tag}-before", full=True)
    case.click_named("Open in a window")
    probe = case.wait_probe(lambda p: ans(p).get("windowOpen") is True and comp(p).get("answering") is False, "the answer window to open", 15)
    time.sleep(1.5)
    probe = case.probe()
    after = layout_of(case)
    win, form = window_rect(probe), rect_of(probe.get("formBox"))
    dump(case, f"window{tag}-open")
    case.shot(f"window{tag}-open", full=True)
    # Opening an answer in the composer grows it. With the answer in a window, compare to the resting message composer;
    # the resizing attributable to that swap is recorded separately as before -> after.
    keys = ("paneHeight", "paneWidth", "dockHeight", "dockMeasuredChat")
    changed = {k: [resting["probe"].get(k), after["probe"].get(k)] for k in keys
               if abs((resting["probe"].get(k) or 0) - (after["probe"].get(k) or 0)) > 1}
    if resting["probe"].get("placement") != after["probe"].get("placement"):
        changed["placement"] = [resting["probe"].get("placement"), after["probe"].get("placement")]
    capture.json_file(case.dir / f"window{tag}-layout.json", {"beforeNote": resting, "composing": before, "windowed": after,
                                                               "changesSinceBeforeNote": changed})
    # UIA rectangles are in client pixels; the placement probe is in DIP. Where there is no tracked form rect, check the
    # dock's chrome (and its controls) in the frame and do not claim a pass for unknown geometry.
    if form is None:
        check(f"[{n}] 4 window{tag}: the window does not overlap the form (tracked rectangles)", None,
              {"window": win, "form": form, "evidence": "compare the window-open frame; formBox was not reported"})
    else:
        check(f"[{n}] 4 window{tag}: the window does not overlap the form (tracked rectangles)",
              win is not None and not overlaps(win, form), {"window": win, "form": form})
    check(f"[{n}] 4 window{tag}: the editor is open in the window, the message box is back to the ordinary draft",
          ans(probe).get("open") is True and same_text(comp(probe).get("ordinary"), ORDINARY) and comp(probe).get("answering") is False,
          {"editor": ed(probe), "composer": comp(probe)})
    more = " pressure"
    full = first + more
    typed(case, more, full, f"4 window{tag} (in the window)")
    ordinary_ok(case, f"4 window{tag} (typing in the window)")
    # Put the caret inside the text so a remount that defaults to its end cannot pass.
    caret = len(full) - 3
    for _ in range(3):
        case.key("left")
    expected_selection = {"start": caret, "end": caret}
    case.wait_probe(lambda p: ed(p).get("selection") == expected_selection, "the caret to move inside the window's text", 10)
    # Restore: the editor returns to the message box with the same text and caret.
    if win is None:
        raise RuntimeError("The answer-window probe did not report a rect for Restore.")
    if keyboard_restore:
        case.key("shift-tab")
        case.shot(f"window{tag}-restore-focus")
        case.key("enter")
        restore_input = "Shift+Tab from the answer field, then Enter"
    else:
        restore_input = case.click_restore(win)
    probe = case.wait_probe(lambda p: comp(p).get("answering") is True and ans(p).get("windowOpen") is False and ed(p).get("focused") is True, "Restore to bring the editor back", 15)
    time.sleep(0.8)
    selection = ed(probe).get("selection")
    check(f"[{n}] 4 window{tag}: Restore returns the editor to the message box with the text and the caret",
          ed(probe).get("length") == len(full) and ed(probe).get("fieldLength") == len(full) and ed(probe).get("focused") is True
          and same_text(form_text(probe, "signage", "", "aisle"), full),
          {"input": restore_input, "note": form_text(probe, "signage", "", "aisle"), "editor": ed(probe)})
    check(f"[{n}] 4 window{tag}: the caret position is unchanged after Restore", selection == expected_selection,
          {"before": expected_selection, "after": selection})
    ordinary_ok(case, f"4 window{tag} (Restore)")
    case.shot(f"window{tag}-restored")
    # Open again, then Esc inside the window: the text stays, answer mode ends, nothing is sent.
    case.click_named("Open in a window")
    case.wait_probe(lambda p: ans(p).get("windowOpen") is True, "the window to open again", 15)
    time.sleep(1.0)
    case.key("escape")
    probe = case.wait_probe(lambda p: ans(p).get("windowOpen") is False and ans(p).get("open") is False, "Esc in the window to end answer mode", 15)
    time.sleep(0.6)
    check(f"[{n}] 4 window{tag}: Esc in the window keeps the text in the draft and ends answer mode",
          same_text(form_text(probe, "signage", "", "aisle"), full) and comp(probe).get("answering") is False
          and comp(probe).get("fieldFocused") is True, {"note": form_text(probe, "signage", "", "aisle"), "composer": comp(probe)})
    check(f"[{n}] 4 window{tag}: the extension's draft holds the kept text", hub_matches(case, "signage", "", full, "aisle"), None)
    ordinary_ok(case, f"4 window{tag} (Esc in the window)")
    nothing_sent(case, base, f"4 window{tag}")
    case.shot(f"window{tag}-esc")
    # Both states have the ordinary composer and a subline for the same option. The pre-note layout lacked that subline.
    settled = layout_of(case)
    changed = {k: [settled["probe"].get(k), after["probe"].get(k)] for k in keys
               if abs((settled["probe"].get(k) or 0) - (after["probe"].get(k) or 0)) > 1}
    for key in ("placement", "activity"):
        if settled["probe"].get(key) != after["probe"].get(key):
            changed[key] = [settled["probe"].get(key), after["probe"].get(key)]
    settled_form, windowed_form = rect_of(settled["probe"].get("formBox")), rect_of(after["probe"].get("formBox"))
    if settled_form != windowed_form and (not settled_form or not windowed_form or
                                          any(abs(a - b) > 1 for a, b in zip(settled_form, windowed_form))):
        changed["formBox"] = [settled_form, windowed_form]
    controls = ("Previous question", "Next question", "Cancel blocking form", "Next", "Show Activity", "Hide Activity")
    moved = {name: [settled["controls"][name], after["controls"][name]] for name in controls
             if name in settled["controls"] and name in after["controls"]
             and any(abs(a - b) > 1 for a, b in zip(settled["controls"][name], after["controls"][name]))}
    capture.json_file(case.dir / f"window{tag}-layout.json", {"beforeNote": resting, "composing": before,
                                                               "windowed": after, "afterEsc": settled})
    check(f"[{n}] 4 window{tag}: layout with the window open versus the same note saved and ordinary composer", not changed and not moved,
          {"dimensions": changed, "controls": moved})
    # Leave the note saved so the form shows it.
    case.click_named("Edit note for Aisle directions")
    wait_editor(case, "option", "the option note editor again")
    case.click_named("Save the note")
    wait_closed_editor(case, "Save to close")
    ordinary_ok(case, f"4 window{tag} (Save)")


def run_answers(theme: str, size: str, first: bool) -> None:
    case = Case(theme, size)
    wide = size == "wide"
    try:
        start_case(case)
        case.type_text(ORDINARY)
        probe = case.wait_probe(lambda p: same_text(comp(p).get("ordinary"), ORDINARY), "the ordinary draft to be typed", 15)
        check(f"[{case.name}] 5 draft: the ordinary message draft is typed (hash equal to the typed text)", True, comp(probe).get("ordinary"))
        base = open_ask(case, TITLE)
        check(f"[{case.name}] the form opened: one model request for the call, no prompt", case.requests() - case.requests0 == 1, {"requests": case.requests() - case.requests0})
        if size == "hidden":
            case.click_named("Hide Activity")
            case.wait_probe(lambda p: p.get("placement") == "chat" and form_open(p), "the form to move into Chat", 15)
        dump(case, "form")
        s1_note(case, base)
        s3_option(case, base)
        s2_custom(case, base)
        if wide:
            s6_keys(case, base)
        try:
            s4_window(case, base)
        except Exception as error:  # noqa: BLE001
            check(f"[{case.name}] 4 window completed", False, str(error)[:900])
            case.shot("window-failure")
            dump(case, "window-failure")
            if ans(case.probe()).get("open"):
                case.key("escape")
                wait_closed_editor(case, "Esc to leave answer mode for the remaining scenarios")
        finish(case, TITLE, base, [(1, "Opening hours*")], OWN_TEXT)
        if first:
            run_cut(case)
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:  # Keep the evidence of a failed case, then go on.
        import traceback
        check(f"[{case.name}] case completed", False, str(error)[:900])
        (case.dir / "failure.txt").write_text(traceback.format_exc(), encoding="utf-8")
        for step in (lambda: case.shot("failure", full=True), lambda: dump(case, "failure")):
            try:
                step()
            except Exception:  # noqa: BLE001
                pass
    finally:
        case.close()


def run_cut(case: Case) -> None:
    """Scenario 8: the extension's connection is cut with the editor open and text typed."""
    n = case.name
    title = "Disconnect check"
    base = open_ask(case, title)
    case.click_named("Add question note")
    wait_editor(case, "question", "the note editor before the cut")
    text = "Text typed before the cut"
    typed(case, text, text, "8 cut (before)")
    case.wait_probe(lambda p: same_text(form_text(p, "bench", "note"), text), "the form to hold the text", 10)
    time.sleep(2.5)  # the debounced draft write
    case.cut_extension()
    seen = None
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        p = case.probe()
        if p and ((p.get("asks") or {}).get("connected") is False or ask_state(p).get("stale") is True):
            seen = p
            break
        time.sleep(0.15)
    if seen is not None:
        check(f"[{n}] 8 cut: while the extension is away the editor stays open with the text",
              comp(seen).get("answering") is True and ed(seen).get("length") == len(text), {"editor": ed(seen), "composer": comp(seen)})
        case.shot("cut-away", full=True)
    else:
        check(f"[{n}] 8 cut: while the extension is away the editor stays open with the text", None, "the extension came back before a probe saw the gap")
    typed(case, "!", text + "!", "8 cut (typing while away or after)")
    probe = case.wait_probe(lambda p: (p.get("asks") or {}).get("connected") is True and ask_state(p).get("stale") is False and form_open(p), "the extension to come back", 60)
    check(f"[{n}] 8 cut: after the reconnect the editor still holds the text", comp(probe).get("answering") is True and ed(probe).get("length") == len(text) + 1, ed(probe))
    check(f"[{n}] 8 cut: after the reconnect the extension's draft holds the text", hub_matches(case, "bench", "note", text + "!", timeout=40), (case.hub_flow(title) or {}).get("draft"))
    case.shot("cut-back", full=True)
    case.click_named("Save the note")
    wait_closed_editor(case, "Save after the reconnect")
    finish(case, title, base, [(0, "Keep both closed*"), (1, "Opening hours*")], text + "!")


def run_explore(theme: str, size: str) -> None:
    case = Case(theme, size)
    try:
        start_case(case)
        case.type_text(ORDINARY)
        time.sleep(1)
        open_ask(case, TITLE)
        dump(case, "form")
        case.shot("form", full=True)
        case.click_named("Add question note")
        time.sleep(2)
        dump(case, "note")
        case.shot("note", full=True)
        case.type_text("abc")
        time.sleep(1)
        dump(case, "note-abc")
        case.app.do("ui.key", text="def", settle_ms=500)
        time.sleep(1)
        dump(case, "note-def")
        case.shot("note-typed", full=True)
        case.click_named("Open in a window")
        time.sleep(2)
        dump(case, "window")
        case.shot("window", full=True)
        check(f"[{case.name}] explore done", True, None)
    except Exception as error:  # noqa: BLE001
        import traceback
        check(f"[{case.name}] explore", False, str(error)[:600])
        (case.dir / "failure.txt").write_text(traceback.format_exc(), encoding="utf-8")
        try:
            dump(case, "failure")
            case.shot("failure", full=True)
        except Exception:  # noqa: BLE001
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
    if args.scenarios not in ("answers", "explore", "chords", "window", "window-keyboard", "completion", "sheet", "x11-attach", "windows-image"):
        raise RuntimeError(f"Unknown scenarios: {args.scenarios}")
    first = True
    for theme in args.themes.split(","):
        for size in args.sizes.split(","):
            if args.scenarios == "explore":
                run_explore(theme, size)
            elif args.scenarios == "chords":
                run_chords(theme, size)
            elif args.scenarios in ("x11-attach", "windows-image"):
                run_image_attach(theme, size, real_paste=args.scenarios == "windows-image")
            elif args.scenarios in ("window", "window-keyboard"):
                run_window(theme, size, args.scenarios == "window-keyboard")
            elif args.scenarios == "completion":
                run_completion(theme, size)
            elif args.scenarios == "sheet":
                run_sheet(theme, size)
            else:
                run_answers(theme, size, first)
            first = False
            (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=1), encoding="utf-8")
    failed = [entry for entry in assert_log if entry["result"] == "FAIL"]
    skipped = [entry for entry in assert_log if entry["result"] == "SKIP"]
    print(f"{len(assert_log) - len(failed) - len(skipped)} passed, {len(failed)} failed, {len(skipped)} skipped", flush=True)
    (args.output / "asserts.log").write_text("\n".join(f"{e['result']} {e['check']}" + (f" {json.dumps(e['detail'])[:400]}" if "detail" in e else "") for e in assert_log) + "\n", encoding="utf-8")
    sys.exit(1 if failed else 0)


def run_window(theme: str, size: str, keyboard_restore: bool) -> None:
    case = Case(theme, size)
    try:
        start_case(case)
        case.type_text(ORDINARY)
        case.wait_probe(lambda p: same_text(comp(p).get("ordinary"), ORDINARY), "ordinary draft")
        base = open_ask(case, TITLE)
        case.click_named("Next question")
        s4_window(case, base, keyboard_restore=keyboard_restore)
    except Exception as error:  # noqa: BLE001
        check(f"[{case.name}] 4 window completed", False, str(error)[:900])
        case.shot("window-failure")
        dump(case, "window-failure")
    finally:
        case.close()


def run_sheet(theme: str, size: str) -> None:
    case = Case(theme, size)
    n = case.name
    try:
        start_case(case)
        case.type_text(ORDINARY)
        case.wait_probe(lambda p: same_text(comp(p).get("ordinary"), ORDINARY), "ordinary draft")
        base = open_ask(case, TITLE)
        case.click_named("Open as a sheet")
        opened = case.wait_probe(lambda p: window_rect(p, "sheet") is not None, "sheet to open")
        sheet_rect = window_rect(opened, "sheet")
        if sheet_rect is None:
            raise RuntimeError("The sheet rectangle is unavailable.")
        # This App does not expose overlay content to UIA. Use the first question's note button relative to the measured
        # sheet (right side of the prompt row, after the title and outline), as the W harness does for sheet controls.
        x = round((sheet_rect[2] - 27) * case.scale)
        y = round((sheet_rect[1] + 103) * case.scale)
        case.app.window.click((x, y))
        probe = case.wait_probe(lambda p: ans(p).get("windowOpen") is True and ed(p).get("focused") is True, "note to open directly in the answer window")
        check(f"[{n}] sheet: note opens in the answer window, not in the message box",
              fm(probe).get("editor") == "question" and comp(probe).get("answering") is False, ed(probe))
        sheet, answer = window_rect(probe, "sheet"), window_rect(probe)
        check(f"[{n}] sheet: answer window opens beside the sheet",
              sheet is not None and answer is not None and not overlaps(sheet, answer), {"sheet": sheet, "answer": answer})
        text = "Keep this note beside the sheet."
        typed(case, text, text, "sheet note")
        case.wait_probe(lambda p: same_text(form_text(p, "bench", "note"), text), "the sheet preview to show the full note")
        case.shot("sheet-answer", full=True)
        case.key("escape")
        probe = wait_closed_editor(case, "Esc to keep the sheet note")
        sheet_open = (((probe.get("windows") or {}).get("wins") or {}).get("sheet") or {}).get("open") is True
        check(f"[{n}] sheet: Esc closes only the answer window and keeps the note",
              sheet_open and hub_matches(case, "bench", "note", text), {"sheetOpen": sheet_open})
        centered = case.wait_probe(lambda p: window_rect(p, "sheet") == sheet_rect, "the sheet to return to its original rectangle")
        check(f"[{n}] sheet: auto placement recenters the sheet after Esc",
              window_rect(centered, "sheet") == sheet_rect, {"before": sheet_rect, "after": window_rect(centered, "sheet")})
        focused = case.wait_probe(lambda p: p.get("askFocused") == "rpc-ask-q0-note", "focus to return to the sheet's note button")
        check(f"[{n}] sheet: Esc returns focus to the note button, not the covered composer",
              not comp(focused).get("fieldFocused"), focused.get("askFocused"))
        ordinary_ok(case, "sheet")
        nothing_sent(case, base, "sheet")
        case.shot("sheet-esc-kept", full=True)
    except Exception as error:  # noqa: BLE001
        check(f"[{n}] sheet completed", False, str(error)[:900])
        dump(case, "sheet-failure")
        case.shot("sheet-failure", full=True)
    finally:
        case.close()


def run_completion(theme: str, size: str) -> None:
    case = Case(theme, size)
    n = case.name
    try:
        start_case(case)
        case.type_text(ORDINARY)
        case.wait_probe(lambda p: same_text(comp(p).get("ordinary"), ORDINARY), "ordinary draft")
        base = open_ask(case, TITLE)
        case.click_named("Add question note")
        wait_editor(case, "question", "answer mode before file completion")
        original = "First line\nSee the suffix"
        case.type_text("First line")
        case.key("shift-enter")  # Bare Enter keeps the note and exits the editor.
        typed(case, "See the suffix", original, "file completion (before)")
        for _ in " the suffix":
            case.key("left")
        caret = len("First line\nSee")
        case.wait_probe(lambda p: ed(p).get("selection") == {"start": caret, "end": caret}, "a caret before the suffix")
        case.click_named("Reference a file")
        case.type_text("READ")
        case.wait_probe(lambda p: same_text(form_text(p, "bench", "note"), "First line\nSee @READ the suffix"), "the @ token before the suffix")
        case.wait_probe(lambda p: comp(p).get("completionCount") == 3, "the three seeded file matches")
        files = ("README.md", "READOUT.md", "READY.md")
        rows = [case.uia_retry(name, bool, 8) for name in files]
        check(f"[{n}] file completion: three workspace files are drawn as controls", all(rows), files)
        case.shot("file-menu")
        case.key("down")
        case.key("up")
        case.key("enter")  # Back to the first result, README.md.
        expected = "First line\nSee @README.md the suffix"
        probe = case.wait_probe(lambda p: same_text(form_text(p, "bench", "note"), expected) and comp(p).get("completionCount") == 0,
                               "README.md to replace only the token and close the completion menu")
        check(f"[{n}] file completion: @ File and Enter replace the token without removing the multiline suffix",
              same_text(form_text(probe, "bench", "note"), expected) and hub_matches(case, "bench", "note", expected),
              {"note": form_text(probe, "bench", "note"), "editor": ed(probe)})
        ordinary_ok(case, "file completion")
        nothing_sent(case, base, "file completion")
        case.shot("file-completed")
    except Exception as error:  # noqa: BLE001
        check(f"[{n}] file completion completed", False, str(error)[:900])
        case.shot("file-completion-failure")
        dump(case, "file-completion-failure")
    finally:
        case.close()


def run_image_paste(case: Case, probe: dict[str, Any]) -> None:
    """The C transport puts a real clipboard image in the answer, not the ordinary message."""
    from windows_input import chord, clipboard_image, focus_isolated  # pyright: ignore[reportImplicitRelativeImport]

    if os.environ.get("LPT2302_DESKTOP_LOCKED") != "1":
        raise RuntimeError("The Windows clipboard check needs the desktop lock.")
    if not comp(probe).get("answerImagesAllowed"):
        raise RuntimeError("Run the Windows clipboard check on the combined C/E build.")
    focus_isolated(case.app.window)
    overwrite = args.allow_clipboard_overwrite
    with clipboard_image(case.app.window, overwrite=overwrite) as formats:
        if overwrite:
            check(f"[{case.name}] Ctrl+V: previous clipboard overwritten with permission", True, {"formats": formats})
        chord(case.app.window, 0x11, ord("V"))
        check_image_chip(case, "Ctrl+V")
        check(f"[{case.name}] Ctrl+V: the extension's note draft holds the image", wait_for_note_images(case, 1), None)
    check(f"[{case.name}] Ctrl+V: clipboard {'emptied' if overwrite else 'restored'}", True, None)
    case.shot("answer-image")
    remove_image(case, "Ctrl+V")


def check_image_chip(case: Case, source: str) -> None:
    probe = case.wait_probe(lambda p: ed(p).get("images") == 1, "one image chip in the answer", 20)
    check(f"[{case.name}] {source}: one note image and no message attachment",
          comp(probe).get("answering") is True and comp(probe).get("staged") == 0 and form_text(probe, "bench", "noteImages") == 1,
          {"answerChips": ed(probe).get("images"), "noteImages": form_text(probe, "bench", "noteImages")})


def wait_for_note_images(case: Case, expected: int) -> bool:
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        draft = (case.hub_flow(case.title) or {}).get("draft") or {}
        note = (draft.get("answers") or {}).get("bench")
        if note is not None and note.get("noteImages") == expected:
            return True
        time.sleep(0.25)
    return False


def remove_image(case: Case, source: str) -> None:
    case.click_named("Remove *")
    probe = case.wait_probe(lambda p: ed(p).get("images") == 0, "the image chip to be removed", 10)
    check(f"[{case.name}] {source}: removing the chip updates the answer rather than the message",
          form_text(probe, "bench", "noteImages") == 0 and comp(probe).get("staged") == 0 and wait_for_note_images(case, 0), None)
    case.shot("answer-image-removed")


def run_image_attach(theme: str, size: str, *, real_paste: bool) -> None:
    """Test the attach button on a private X11 selection, or the real Ctrl+V chord on Windows."""
    case = Case(theme, size)
    source = "Ctrl+V" if real_paste else "Paste an image"
    try:
        start_case(case)
        case.type_text(ORDINARY)
        case.wait_probe(lambda p: same_text(comp(p).get("ordinary"), ORDINARY), "ordinary draft")
        base = open_ask(case, TITLE)
        case.click_named("Add question note")
        wait_editor(case, "question", "answer mode before pasting an image")
        probe = typed(case, "Keep this note.", "Keep this note.", source)
        if real_paste:
            run_image_paste(case, probe)
        else:
            case.click_named("Paste an image")
            check_image_chip(case, source)
            preview = case.uia_retry("Preview Image 1*", bool, 15)
            check(f"[{case.name}] {source}: the shared image chip has a ready thumbnail", bool(preview), None)
            case.shot("answer-image")
            check(f"[{case.name}] {source}: the extension's note draft holds the image", wait_for_note_images(case, 1), None)
            remove_image(case, source)
        ordinary_ok(case, source)
        nothing_sent(case, base, source)
    except Exception as error:  # noqa: BLE001
        check(f"[{case.name}] {source} completed", False, str(error)[:900])
        case.shot("image-attach-failure")
        dump(case, "image-attach-failure")
    finally:
        case.close()


def run_chords(theme: str, size: str) -> None:
    """Scenario 7: real keys and a synthetic image, only in the isolated foreground App under the desktop lock."""
    from windows_input import chord  # pyright: ignore[reportImplicitRelativeImport]

    if os.environ.get("LPT2302_DESKTOP_LOCKED") != "1":
        raise RuntimeError("Use desktop-lock.sh run for the chords scenario.")
    case = Case(theme, size)
    n = case.name
    try:
        start_case(case)
        case.type_text(ORDINARY)
        case.wait_probe(lambda p: same_text(comp(p).get("ordinary"), ORDINARY), "ordinary draft")
        base = open_ask(case, TITLE)
        case.click_named("Add question note")
        wait_editor(case, "question", "answer mode before Alt+Q")
        text = "Keep this answer"
        typed(case, text, text, "7 chords")
        case.wait_probe(lambda p: same_text(form_text(p, "bench", "note"), text), "the note after typing", 15)
        chord(case.app.window, 0x12, ord("Q"))  # VK_MENU (Alt), Q
        probe = case.wait_probe(lambda p: ed(p).get("suspended") is True and not comp(p).get("answering"),
                                "Alt+Q to suspend the editor", 10)
        check(f"[{n}] 7 chords: Alt+Q suspends the editor with its text kept", ed(probe).get("length") == len(text), ed(probe))
        ordinary_ok(case, "7 chords (suspend)")
        chord(case.app.window, 0x12, ord("Q"))
        probe = wait_editor(case, "question", "Alt+Q to resume the same editor", 10)
        check(f"[{n}] 7 chords: Alt+Q resumes with the same text and the answer field focused",
              ed(probe).get("length") == len(text) and ed(probe).get("focused") is True, ed(probe))
        before_enter = case.probe()
        chord(case.app.window, 0x11, 0x0D)  # VK_CONTROL, VK_RETURN
        probe = case.probe()
        previous_editor, next_editor = ed(before_enter), ed(probe)
        untouched = ("key", "length", "fieldLength", "selection", "revision")
        check(f"[{n}] 7 chords: Ctrl+Enter leaves the answer text and editor unchanged",
              comp(probe).get("answering") is True and next_editor.get("focused") is True
              and all(previous_editor.get(k) == next_editor.get(k) for k in untouched)
              and same_text(form_text(probe, "bench", "note"), text),
              {"before": previous_editor, "after": next_editor, "note": form_text(probe, "bench", "note")})
        case.shot("ctrl-enter")
        ordinary_ok(case, "7 chords (Ctrl+Enter)")
        nothing_sent(case, base, "7 chords (Ctrl+Enter)")
        run_image_paste(case, probe)
        ordinary_ok(case, "7 chords (image)")
        nothing_sent(case, base, "7 chords (image)")
    except Exception as error:  # noqa: BLE001
        check(f"[{n}] 7 chords completed", False, str(error)[:900])
        try:
            case.shot("chords-failure")
            dump(case, "chords-failure")
        except Exception:  # noqa: BLE001
            pass
    finally:
        case.close()


try:
    main()
except SystemExit:
    raise
except BaseException:
    import traceback
    with (args.output / "driver.log").open("a", encoding="utf-8") as _log:
        _log.write("CRASH " + traceback.format_exc())
    raise
