"""LPT-2296 native composer spike: drive the real paste composer in answer mode in a fresh, isolated Herdr App.

Runs as Windows Python from WSL (see run-native.sh; adapted from the LPT-2252 driver). The App, its profile and Core are
the run's own; keys and mouse go to the window handle of the process this script started, by PostMessage. Only the Alt
chord (Alt+Q) uses SendInput and needs the desktop lock (see README). Only counts, lengths and hashes are recorded.
"""

import argparse
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import time
from typing import Any, Callable

STARTUP_SECONDS = 45
LAYOUT = "composer-spike-layout"
MOD = "composer-spike"
# Placements: the Activity column is 520 DIP wide, 280 DIP wide or hidden. The window is the same for all of them.
SIZES = {"wide": (1280, 996), "narrow": (1280, 996), "hidden": (1280, 996)}
THEMES = {"paper": "light", "ink": "dark"}

WM_KEYDOWN, WM_KEYUP, WM_CHAR = 0x0100, 0x0101, 0x0102
WM_MOUSEMOVE, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEWHEEL = 0x0200, 0x0201, 0x0202, 0x020A
VK = {"escape": 0x1B, "tab": 0x09, "enter": 0x0D, "pageup": 0x21, "pagedown": 0x22, "end": 0x23, "home": 0x24,
      "up": 0x26, "down": 0x28, "left": 0x25, "right": 0x27, "backspace": 0x08, "delete": 0x2E, "shift": 0x10, "ctrl": 0x11,
      "alt": 0x12, "space": 0x20, "c": 0x43, "a": 0x41, "v": 0x56, "q": 0x51}


def json_file(path: Path, value: object) -> None:
    path.write_text(json.dumps(value) + "\n", encoding="utf-8")


def checked_json(command: list[str], env: dict[str, str] | None = None) -> dict[str, Any]:
    result = subprocess.run(command, env=env, stdin=subprocess.DEVNULL, capture_output=True, encoding="utf-8",
                            errors="replace", timeout=20, creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        value = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"{command[1:3]}: {result.stdout.strip()[:300]} {result.stderr.strip()[:300]}") from error
    if result.returncode or not isinstance(value, dict) or value.get("error"):
        raise RuntimeError(f"{command[1:3]}: {str(value)[:400]}")
    return value


class Window:
    """Send input only to the visible top-level window owned by the process we launched."""

    def __init__(self, pid: int):
        self.user = ctypes.WinDLL("user32", use_last_error=True)
        self.user.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        for name, args in {
            "GetDpiForWindow": [wintypes.HWND], "GetClientRect": [wintypes.HWND, ctypes.POINTER(wintypes.RECT)],
            "PostMessageW": [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM],
            "GetWindowThreadProcessId": [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)], "IsWindowVisible": [wintypes.HWND],
            "ClientToScreen": [wintypes.HWND, ctypes.POINTER(wintypes.POINT)], "SetForegroundWindow": [wintypes.HWND],
        }.items():
            getattr(self.user, name).argtypes = args
        self.pid = pid
        found: list[int] = []

        @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        def visit(hwnd, _):
            if self.owner(hwnd) == pid and self.user.IsWindowVisible(hwnd):
                found.append(hwnd)
            return True

        self.user.EnumWindows(visit, 0)
        if len(found) != 1:
            raise RuntimeError(f"Expected one visible window for PID {pid}; found {found}")
        self.hwnd = found[0]
        self.dpi = self.user.GetDpiForWindow(self.hwnd)

    def owner(self, hwnd: int) -> int:
        pid = wintypes.DWORD()
        self.user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return pid.value

    def client(self) -> tuple[int, int]:
        rect = wintypes.RECT()
        self.user.GetClientRect(self.hwnd, ctypes.byref(rect))
        return rect.right, rect.bottom

    def post(self, message: int, wparam: int, lparam: int) -> None:
        if self.owner(self.hwnd) != self.pid:
            raise RuntimeError("Refusing input: window ownership changed.")
        if not self.user.PostMessageW(self.hwnd, message, wparam, lparam):
            raise ctypes.WinError(ctypes.get_last_error())

    def _point(self, x: int, y: int) -> int:
        width, height = self.client()
        if not (0 <= x < width and 0 <= y < height):
            raise RuntimeError(f"Point {(x, y)} is outside the client area {(width, height)}.")
        return x | (y << 16)

    def move(self, x: int, y: int) -> None:
        self.post(WM_MOUSEMOVE, 0, self._point(x, y))

    def click(self, x: int, y: int) -> None:
        point = self._point(x, y)
        self.post(WM_MOUSEMOVE, 0, point)
        self.post(WM_LBUTTONDOWN, 1, point)
        self.post(WM_LBUTTONUP, 0, point)

    def wheel(self, x: int, y: int, notches: int) -> None:
        """Positive notches scroll up, as the mouse wheel does."""
        self._point(x, y)
        pt = wintypes.POINT(x, y)
        self.user.ClientToScreen(self.hwnd, ctypes.byref(pt))
        self.post(WM_MOUSEMOVE, 0, x | (y << 16))
        for _ in range(abs(notches)):
            delta = (120 if notches > 0 else -120) & 0xFFFF
            self.post(WM_MOUSEWHEEL, delta << 16, (pt.x & 0xFFFF) | ((pt.y & 0xFFFF) << 16))
            time.sleep(0.02)

    def key(self, name: str) -> None:
        vk = VK[name]
        scan = self.user.MapVirtualKeyW(vk, 0)
        self.post(WM_KEYDOWN, vk, 1 | (scan << 16))
        self.post(WM_KEYUP, vk, 1 | (scan << 16) | (1 << 30) | (1 << 31))

    def type(self, text: str) -> None:
        for char in text:
            self.post(WM_CHAR, ord(char), 1)

    def chord(self, *names: str) -> None:
        """A real chord through SendInput. Only while this process's window holds the foreground."""
        self.user.GetForegroundWindow.restype = wintypes.HWND
        if self.user.GetForegroundWindow() != self.hwnd:
            # A background process may not take the foreground; a synthetic Alt tap lifts that restriction.
            self.user.keybd_event(0x12, 0, 0, 0)
            self.user.keybd_event(0x12, 0, 2, 0)
            self.user.SetForegroundWindow(self.hwnd)
            self.user.BringWindowToTop(self.hwnd)
            time.sleep(0.3)
        if self.user.GetForegroundWindow() != self.hwnd:
            raise RuntimeError("The test window is not in the foreground; not sending a chord.")
        KEYEVENTF_KEYUP = 0x0002

        class KEYBDINPUT(ctypes.Structure):
            _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
                        ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_void_p)]

        class INPUT(ctypes.Structure):
            class _U(ctypes.Union):
                _fields_ = [("ki", KEYBDINPUT), ("pad", ctypes.c_byte * 32)]
            _anonymous_ = ("u",)
            _fields_ = [("type", wintypes.DWORD), ("u", _U)]

        events = [(VK[n], 0) for n in names] + [(VK[n], KEYEVENTF_KEYUP) for n in reversed(names)]
        array = (INPUT * len(events))()
        for i, (vk, flags) in enumerate(events):
            array[i].type = 1
            array[i].ki = KEYBDINPUT(vk, 0, flags, 0, None)
        if self.user.GetForegroundWindow() != self.hwnd:
            raise RuntimeError("Lost the foreground; not sending.")
        self.user.SendInput.argtypes = [wintypes.UINT, ctypes.c_void_p, ctypes.c_int]
        sent = self.user.SendInput(len(events), ctypes.byref(array), ctypes.sizeof(INPUT))
        self.last_chord = {"events": len(events), "sent": sent, "inputSize": ctypes.sizeof(INPUT), "error": ctypes.get_last_error()}


PD: dict[str, str] = {}  # set by --pd: the private-desktop tool, the run name and the owner label


def pd_call(*args: str) -> dict[str, Any]:
    # Wait for the tool itself, not for end of output: the desktop's supervisor inherits the pipe and keeps it open until the
    # desktop ends. The tool prints its one JSON line before it exits, so one read of what is there is enough.
    proc = subprocess.Popen([PD["tool"], *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        proc.wait(timeout=90)
        text = proc.stdout.read1(1 << 20).decode("utf-8", errors="replace")
    finally:
        proc.stdout.close()
    result = proc
    try:
        value = json.loads(text)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"private-desktop {args[0]}: {text.strip()[:300]} (exit {result.returncode})") from error
    if value.get("ok") is False:
        raise RuntimeError(f"private-desktop {args[0]}: {str(value)[:300]}")
    return value


class PrivateWindow:
    """The App window on a private desktop: input is posted by the private-desktop tool, never through SendInput."""

    def __init__(self, desktop: str, pid: int):
        self.desktop, self.pid = desktop, pid
        self.last_chord = None
        deadline = time.monotonic() + 30
        while True:
            ours = pd_call("windows", "--desktop", desktop).get("windows", [])  # the windows of this desktop's job
            if ours or time.monotonic() > deadline:
                break
            time.sleep(0.5)
        if not ours:
            raise RuntimeError("The App has no visible window on its private desktop.")
        self.hwnd = ours[0]["hwnd"]
        self.dpi = ours[0]["dpi"]

    def client(self) -> tuple[int, int]:
        for w in pd_call("windows", "--desktop", self.desktop)["windows"]:
            if w["hwnd"] == self.hwnd:
                return w["clientWidth"], w["clientHeight"]
        raise RuntimeError("The App window is gone.")

    def _post(self, kind: str, *args: str) -> None:
        pd_call("post", kind, "--desktop", self.desktop, "--hwnd", str(self.hwnd), *args)

    def click(self, x: int, y: int) -> None:
        self._post("mouse", "--action", "left-click", "--x", str(x), "--y", str(y))

    def key(self, name: str) -> None:
        self._post("key", "--key", name)

    def type(self, text: str) -> None:
        self._post("chars", "--text", text)

    def chord(self, *names: str) -> None:
        raise RuntimeError("A chord needs the visible desktop and the desktop lock (SendInput cannot reach a private desktop).")


class Spike:
    def __init__(self, exe: Path, out: Path, runtime: str, distro: str, theme: str, size: str):
        self.exe, self.runtime, self.distro, self.theme, self.size = exe, runtime, distro, theme, size
        self.case = out / f"{theme}-{size}"
        self.profile = self.case / "p"
        self.env = os.environ.copy()
        for name in ("WSLENV", "HC_SESSION", "HC_SOCKET", "HC_BIN", "HERDR_APP_HOME", "PI_CODING_AGENT_DIR"):
            self.env.pop(name, None)
        self.env.update(HERDR_APP_HOME=str(self.profile), LOCALAPPDATA=str(self.case / "local"), HC_SESSION=Path(runtime).name)
        self.process: subprocess.Popen[bytes] | None = None
        self.window: Window | None = None
        self.seq = 0
        self.data = self.profile / "data" / "composer-spike"
        self.shots = out / "native"
        self.shots.mkdir(exist_ok=True)

    def call(self, *args: str) -> dict[str, Any]:
        return checked_json([str(self.exe), *args], self.env)

    def do(self, command: str, **args: object) -> dict[str, Any]:
        return self.call("do", command, json.dumps(args))

    def configure(self, stage: Path) -> None:
        (self.profile / "layouts").mkdir(parents=True)
        width, height = SIZES[self.size]
        json_file(self.profile / "window.json", {"state": "windowed", "bounds": [0, 0, width, height]})
        json_file(self.profile / "settings.json", {
            "wsl": self.distro, "core": f"{self.runtime}/bin/hc", "appearance": THEMES[self.theme],
            "theme": {"light": "paper", "dark": "ink"}, "zoom": 1, "ui_font": "Segoe UI", "ui_font_size": 14,
            "font": "CaskaydiaCove Nerd Font", "font_size": 12, "default_pane_view": "tui", "telemetry": False})
        json_file(self.profile / "shared.json", {"layout": LAYOUT, "frame.welcomed": "skipped"})
        json_file(self.profile / "layouts" / f"{LAYOUT}.json", {
            "id": "root", "type": "column", "titlebar": "system", "background": "canvas",
            "children": [{"id": "main", "type": "block", "content": {"tab": "active"}}]})
        shutil.copytree(stage, self.profile / "mods" / MOD)
        self.data.mkdir(parents=True)

    def start(self) -> None:
        if PD:
            return self.start_private()
        with (self.case / "app.log").open("ab") as log:
            self.process = subprocess.Popen([str(self.exe)], env=self.env, cwd=self.exe.parent, stdin=subprocess.DEVNULL,
                                            stdout=log, stderr=log, creationflags=subprocess.DETACHED_PROCESS)
        deadline = time.monotonic() + STARTUP_SECONDS
        while time.monotonic() < deadline and self.process.poll() is None:
            try:
                self.call("status")
            except (RuntimeError, subprocess.TimeoutExpired):
                time.sleep(0.25)
                continue
            self.window = Window(self.process.pid)
            return
        raise RuntimeError(f"Native App did not start; see {self.case / 'app.log'}")

    def start_private(self) -> None:
        """The App on this run's own private Win32 desktop (windows-desktops/references/private-desktops.md): no desktop lock."""
        self.desktop = f"{PD['name']}-{self.theme}-{self.size}"
        env = [x for k, v in self.env.items() if os.environ.get(k) != v for x in ("--env", f"{k}={v}")]
        started = pd_call("start", "--desktop", self.desktop, "--owner", PD["owner"], "--ttl", "40m", "--cwd", str(self.exe.parent),
                          "--stdout", str(self.case / "app.log"), "--stderr", str(self.case / "app.err.log"), "--wait-window", "40s",
                          *env, "--", str(self.exe))
        self.pid = started["pid"]
        deadline = time.monotonic() + STARTUP_SECONDS
        while time.monotonic() < deadline:
            try:
                self.call("status")
                break
            except (RuntimeError, subprocess.TimeoutExpired):
                time.sleep(0.25)
        else:
            raise RuntimeError(f"Native App did not start; see {self.case / 'app.log'}")
        self.window = PrivateWindow(self.desktop, self.pid)

    def close(self) -> None:
        if PD:
            try:
                self.do("window.close")
            except RuntimeError:
                pass
            time.sleep(1.0)
            pd_call("stop", "--desktop", self.desktop)
            return
        if self.process is None or self.process.poll() is not None:
            return
        try:
            if self.window and self.window.owner(self.window.hwnd) == self.process.pid:
                try:
                    self.do("window.close")
                except RuntimeError:
                    pass
            self.process.wait(timeout=12)
        except subprocess.TimeoutExpired:
            self.process.terminate()  # The exact process handle we started.
            self.process.wait(timeout=12)

    def open_mod(self) -> None:
        self.do("space.new", name="LPT-2296 spike", tab="spike", machine="", folder=f"{self.runtime}/work", argv=["/bin/sh"])
        time.sleep(1.5)
        self.do("tab.new", name="composer", mod=MOD, props={"layout": self.size, "pane": "spike-pane"})

    def control(self, cmd: str, **args: object) -> None:
        self.seq += 1
        tmp = self.data / "control.tmp"
        tmp.write_text(json.dumps({"seq": self.seq, "cmd": cmd, **args}), encoding="utf-8")
        for attempt in range(20):  # the App may hold control.json open for a moment
            try:
                os.replace(tmp, self.data / "control.json")
                return
            except PermissionError:
                time.sleep(0.1)
        os.replace(tmp, self.data / "control.json")

    def state(self) -> dict[str, Any] | None:
        try:
            return json.loads((self.data / "state.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None

    def wait(self, predicate: Callable[[dict[str, Any]], bool], what: str, timeout: float = 20) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        last: dict[str, Any] | None = None
        while time.monotonic() < deadline:
            last = self.state()
            if last and predicate(last):
                return last
            time.sleep(0.2)
        raise RuntimeError(f"Timed out waiting for {what}; last popup: {json.dumps((last or {}).get('popup'))[:600]}")

    def shot(self, name: str) -> Path:
        target = self.shots / f"{self.theme}-{self.size}-{name}.png"
        subprocess.run([str(self.exe), "shot", str(target)], env=self.env, stdin=subprocess.DEVNULL, check=True,
                       capture_output=True, timeout=20, creationflags=subprocess.CREATE_NO_WINDOW)
        with target.open("rb") as png:
            header = png.read(24)
        width, height = struct.unpack(">II", header[16:24])
        print(f"shot {target.name} {width}x{height}", flush=True)
        if not name.startswith("failure"):
            # The composer and its pin live in the lower part of the window: record a native pixel rectangle (the bottom
            # 62% at full width) for a 1:1 crop. The window shot itself is 1:1 too.
            y = round(height * 0.38)
            with (self.shots / "crops.tsv").open("a", encoding="utf-8") as crops:
                crops.write(f"{target.name}\t{width}\t{height - y}\t0\t{y}\n")
        return target

    def events(self, name: str) -> list[dict[str, Any]]:
        return [e for e in (self.state() or {}).get("events", []) if e.get("name") == name]

    def popup_center(self) -> tuple[int, int]:
        width, height = self.window.client()
        return width // 2, height // 2


SCENARIOS: dict[str, Callable[[Spike, dict[str, Any]], None]] = {}


def scenario(fn):
    SCENARIOS[fn.__name__] = fn
    return fn


USER = ctypes.WinDLL("user32", use_last_error=True)
KERNEL = ctypes.WinDLL("kernel32", use_last_error=True)
USER.OpenClipboard.argtypes = [wintypes.HWND]
USER.GetClipboardData.argtypes = [wintypes.UINT]
USER.GetClipboardData.restype = ctypes.c_void_p
USER.SetClipboardData.argtypes = [wintypes.UINT, ctypes.c_void_p]
KERNEL.GlobalLock.argtypes = [ctypes.c_void_p]
KERNEL.GlobalLock.restype = ctypes.c_void_p
KERNEL.GlobalUnlock.argtypes = [ctypes.c_void_p]
KERNEL.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
KERNEL.GlobalAlloc.restype = ctypes.c_void_p


def open_clipboard() -> bool:
    for _ in range(60):
        if USER.OpenClipboard(None):
            return True
        time.sleep(0.05)
    return False


def clipboard_text() -> str | None:
    if not open_clipboard():
        return None
    try:
        handle = USER.GetClipboardData(13)  # CF_UNICODETEXT
        if not handle:
            return None
        pointer = KERNEL.GlobalLock(handle)
        try:
            return ctypes.wstring_at(pointer)
        finally:
            KERNEL.GlobalUnlock(handle)
    finally:
        USER.CloseClipboard()


def set_clipboard_text(text: str) -> None:
    data = (text + "\0").encode("utf-16-le", "surrogatepass")
    if not open_clipboard():
        return
    try:
        USER.EmptyClipboard()
        handle = KERNEL.GlobalAlloc(2, len(data))
        ctypes.memmove(KERNEL.GlobalLock(handle), data, len(data))
        KERNEL.GlobalUnlock(handle)
        USER.SetClipboardData(13, handle)
    finally:
        USER.CloseClipboard()


def fnv(text: str) -> str:
    """The popup's hashText: FNV-1a over a strided sample of UTF-16 code units plus the length.

    The Windows clipboard stores line breaks as CRLF; the popup's text has LF only, so normalise first.
    """
    data = text.replace("\r\n", "\n").encode("utf-16-le", "surrogatepass")
    units = struct.unpack(f"<{len(data) // 2}H", data)
    stride = max(1, len(units) // 20000)
    h = 0x811C9DC5
    for i in range(0, len(units), stride):
        h = ((h ^ units[i]) * 0x01000193) & 0xFFFFFFFF
    h = ((h ^ len(units)) * 0x01000193) & 0xFFFFFFFF
    return f"{h:08x}"


APP: list["Spike"] = []


def now_ms() -> int:
    """A mark in the popup host's event sequence (its clock is not ours): the newest event number seen.

    The state file is republished every 400 ms, so wait for it first; everything after the mark is newer.
    """
    time.sleep(0.6)
    numbers = [e.get("n", 0) for e in (APP[0].state() or {}).get("events", [])]
    return max(numbers, default=0)


def dismiss_toast(app: Spike) -> None:
    scale = app.window.dpi / 96
    width, height = app.window.client()
    # The fixture Core's update notices stack at the bottom right; the lower one's close button is clicked twice, so the
    # second notice (which moves down once the first is gone) closes too.
    for _ in range(3):
        app.window.click(int(width - 35 * scale), int(height - 32 * scale))
        time.sleep(0.6)


ORDINARY = "ordinary draft, first line\nsecond line with  double  spaces\n\n  indented fourth line, ends here"


def facts(app: Spike) -> dict[str, Any]:
    """What a check needs from the host's state: lengths, hashes and counts, never text."""
    s = app.state() or {}
    keep = ("ordinary", "staged", "prompts", "controls", "composerFocused", "windowOpen", "windowId", "answerProbe", "inputValueLength", "committed")
    out = {k: s.get(k) for k in keep}
    out["drafts"] = s.get("drafts")
    return out


def settle(seconds: float = 0.8) -> None:
    time.sleep(seconds)


def enter_answer(app: Spike, kind: str = "custom", fresh: bool = True, **extra: object) -> dict[str, Any]:
    """The form opens an editor. `fresh` starts from an empty draft (a newer revision of the runtime's draft)."""
    before = app.state()["seq"]
    option = {"optionValue": "full"} if kind == "option-note" else {}
    if fresh:
        app.control("open-with-text", kind=kind, questionId="q2", text="", **option, **extra)
    else:
        app.control("open", kind=kind, questionId="q2", **option, **extra)
    app.wait(lambda s: s["seq"] > before and (s.get("answerProbe") or {}).get("active"), "the answer editor to open")
    settle()
    return facts(app)


def typed(app: Spike, text: str) -> int:
    """Type into the focused field and wait until the field holds that many more characters. Returns the new length."""
    base = (app.state() or {}).get("inputValueLength") or 0
    app.window.type(text)
    app.wait(lambda s: s["inputValueLength"] == base + len(text), f"{text!r} to reach the field")
    return base + len(text)


def leave_answer(app: Spike, how: str = "esc") -> None:
    if how == "esc":
        app.window.key("escape")
    else:
        app.control("leave", reason=how)
    settle(1.0)


def prepare_ordinary(app: Spike) -> dict[str, Any]:
    app.control("ordinary", text=ORDINARY, staged=2)
    app.wait(lambda s: s["ordinary"]["length"] == len(ORDINARY) and len(s["staged"]) == 2, "the ordinary draft")
    return facts(app)["ordinary"]


@scenario
def modes(app: Spike, report: dict[str, Any]) -> None:
    """Item 1 and 2: answer mode in the composer; the ordinary draft and attachments come back byte-equal."""
    result: dict[str, Any] = {}
    report["modes"] = result
    result["ordinaryBefore"] = prepare_ordinary(app)
    result["stagedBefore"] = ["s1", "s2"]
    result["entered"] = enter_answer(app)
    app.shot("answer-composer-empty")
    app.window.type("typed into the answer")
    app.wait(lambda s: s["inputValueLength"] == len("typed into the answer"), "the typed answer")
    app.shot("answer-composer-typed")
    app.window.key("enter")  # Enter saves the answer draft; it must never reach the agent
    settle(1.0)
    result["afterEnter"] = facts(app)
    result["enterSavedExactText"] = result["afterEnter"]["drafts"][0]["length"] == len("typed into the answer")
    # Reopen: the saved draft is back; one more character, then Esc leaves with the text kept.
    result["reopened"] = enter_answer(app, fresh=False)
    result["draftKept"] = result["reopened"]["inputValueLength"] == len("typed into the answer")
    app.window.type("!")
    settle(0.8)
    leave_answer(app, "esc")
    after = facts(app)
    result["afterEsc"] = after
    result["ordinaryEqual"] = after["ordinary"] == result["ordinaryBefore"] and after["staged"] == ["s1", "s2"]
    result["noPrompt"] = after["prompts"] == 0
    result["escKeptText"] = after["drafts"][0]["length"] == len("typed into the answer") + 1
    app.shot("ordinary-restored")
    for kind in ("question-note", "option-note", "review-note"):
        result[kind] = enter_answer(app, kind)
        app.shot(f"answer-{kind}")
        leave_answer(app, "esc")
    result["final"] = facts(app)


@scenario
def window(app: Spike, report: dict[str, Any]) -> None:
    """Item 3: one draft shared by the composer and the floating answer window."""
    result: dict[str, Any] = {}
    report["window"] = result
    prepare_ordinary(app)
    enter_answer(app)
    typed(app, "AAA")
    app.control("enlarge")
    app.wait(lambda s: s["windowOpen"], "the answer window", 10)
    settle(1.5)
    result["opened"] = facts(app)
    app.shot("answer-window-open")
    typed(app, "BBB")  # the window focuses its own field from its tick; the keys must land in the shared editor
    result["afterTypeInWindow"] = facts(app)
    app.control("restore")
    settle(1.5)
    result["afterRestore"] = facts(app)
    typed(app, "CCC")
    result["afterTypeInComposer"] = facts(app)
    app.control("enlarge")
    settle(1.5)
    app.window.key("escape")  # Esc in the window: it closes, the text stays
    settle(1.5)
    result["afterEscInWindow"] = facts(app)
    result["restoredFocus"] = [e for e in (app.state() or {}).get("events", []) if e["name"] in ("window-close", "focus-restore")]
    typed(app, "D")
    result["typedAfterClose"] = facts(app)
    app.shot("answer-window-closed")
    leave_answer(app, "esc")


@scenario
def race(app: Spike, report: dict[str, Any]) -> None:
    """Item 4: a stale edit cannot overwrite a newer draft; an uncertain delivery repeats the same operation."""
    result: dict[str, Any] = {}
    report["race"] = result
    enter_answer(app)
    app.control("reset-log")

    def edits() -> list[dict[str, Any]]:
        return [e for e in app.state()["log"] if e["op"] == "ask-edit"]

    # a) an uncertain delivery (the reply is lost): the same operation id is sent again, applied once.
    app.control("runtime", failNext=1)
    typed(app, "x")
    settle(3.0)
    log = edits()
    result["uncertain"] = {"log": log[-4:], "opIds": [e["opId"] for e in log],
                           "replayed": any(e.get("replay") for e in log), "probe": facts(app)["answerProbe"]}
    # b) the connection is down for 3 s while typing: the draft is flushed after it returns, nothing is lost.
    app.control("runtime", blockedUntil=3000)
    typed(app, "yy")
    settle(10.0)
    after = facts(app)
    result["blocked"] = {"probe": after["answerProbe"], "runtimeLength": after["drafts"][0]["length"], "fieldLength": after["inputValueLength"]}
    # c) a newer revision from another place, then a local edit: the stale edit is refused and kept.
    app.control("remote-edit", kind="custom", questionId="q2", text="newer text from another place")
    settle(0.8)
    typed(app, "local")
    settle(2.0)
    result["afterStale"] = facts(app)
    app.shot("answer-conflict")
    leave_answer(app, "esc")


@scenario
def remount(app: Spike, report: dict[str, Any]) -> None:
    """Item 2: the mod reconnects (the composer is rebuilt): the ordinary draft returns from its stored draft."""
    result: dict[str, Any] = {}
    report["remount"] = result
    ordinary = prepare_ordinary(app)
    enter_answer(app)
    app.window.type("kept over a remount")
    settle(1.0)
    app.control("remount")
    settle(2.0)
    result["afterRemount"] = facts(app)
    result["ordinaryEqual"] = result["afterRemount"]["ordinary"] == ordinary
    leave_answer(app, "esc")
    result["afterLeave"] = facts(app)


@scenario
def chords(app: Spike, report: dict[str, Any]) -> None:
    """Chords that need the foreground and SendInput: run only under the desktop lock (README)."""
    result: dict[str, Any] = {}
    report["chords"] = result
    ordinary = prepare_ordinary(app)
    enter_answer(app)
    typed(app, "before chords")
    app.control("clipboard-image", value=True)
    app.window.chord("ctrl", "v")  # an image from the clipboard goes to the answer, not to the message
    settle(1.5)
    result["afterCtrlV"] = facts(app)
    app.window.chord("alt", "q")  # the message box shows the ordinary draft, the answer stays open
    settle(1.0)
    result["afterAltQ"] = facts(app)
    app.shot("after-alt-q")
    app.window.chord("alt", "q")
    settle(1.0)
    result["afterAltQAgain"] = facts(app)
    app.window.chord("ctrl", "enter")  # never a message
    settle(1.5)
    after = facts(app)
    result["afterCtrlEnter"] = {"prompts": after["prompts"], "chord": app.window.last_chord, "ordinaryEqual": after["ordinary"] == ordinary,
                                "stagedEqual": after["staged"] == ["s1", "s2"], "committed": after["committed"]}
    leave_answer(app, "esc")


@scenario
def shots(app: Spike, report: dict[str, Any]) -> None:
    """The three placements for the review folder: answer in the composer, ordinary draft restored, floating editor."""
    prepare_ordinary(app)
    enter_answer(app, "custom", )
    app.window.type("Run the unit tests first, then the native check; skip the slow suite.")
    settle(1.0)
    app.shot("1-answer-in-composer")
    leave_answer(app, "esc")
    app.shot("2-ordinary-restored")
    enter_answer(app)
    app.control("enlarge")
    app.wait(lambda s: s["windowOpen"], "the answer window", 10)
    settle(1.5)
    app.shot("3-floating-editor-over-composer")
    app.control("restore")
    settle(1.0)
    leave_answer(app, "esc")
    report["shots"] = facts(app)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("app", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("runtime")
    parser.add_argument("distro")
    parser.add_argument("--scenarios", default="open")
    parser.add_argument("--themes", default="paper,ink")
    parser.add_argument("--sizes", default="wide")
    parser.add_argument("--pd-tool", help="Windows path of private-desktop.exe: run the App on a private desktop (no lock, no chords)")
    parser.add_argument("--pd-name", default="lpt2296")
    parser.add_argument("--pd-owner", default="laptop-wsl/t362")
    args = parser.parse_args()
    if args.pd_tool:
        PD.update(tool=args.pd_tool, name=args.pd_name, owner=args.pd_owner)
    report: dict[str, Any] = {}
    for theme in args.themes.split(","):
        for size in args.sizes.split(","):
            app = Spike(args.app, args.out, args.runtime, args.distro, theme, size)
            APP[:] = [app]
            app.configure(args.out / "stage" / MOD)
            case: dict[str, Any] = {}
            report[f"{theme}-{size}"] = case
            try:
                app.start()
                case["dpi"] = app.window.dpi
                app.open_mod()
                app.wait(lambda s: "seq" in s, "the spike mod to publish state")
                time.sleep(1.5)
                dismiss_toast(app)
                for name in args.scenarios.split(","):
                    try:
                        SCENARIOS[name](app, case)
                    except Exception as error:  # One failed scenario must not hide the others.
                        case.setdefault("errors", {})[name] = str(error)[:600]
                        print(f"FAILED {theme}-{size}/{name}: {str(error)[:300]}", flush=True)
                        try:
                            app.shot(f"failure-{name}")
                        except Exception:
                            pass
            except Exception as error:  # Keep the evidence of a failed case, then go on.
                case["error"] = str(error)[:800]
                print(f"FAILED {theme}-{size}: {error}", flush=True)
                try:
                    app.shot("failure")
                except Exception:
                    pass
            finally:
                case["final"] = app.state()
                app.close()
            (args.out / "report.json").write_text(json.dumps(report, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
