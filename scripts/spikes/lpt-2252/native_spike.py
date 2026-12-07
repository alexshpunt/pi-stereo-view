"""LPT-2252 native popup spike: drive the terminal popup in a fresh, isolated Herdr App.

Runs as Windows Python from WSL (see run-native.sh). The App, its profile and Core are the run's own; input goes only
to the window handle of the process this script started. Only counts, hashes and names are recorded, never terminal text.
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
LAYOUT = "terminal-spike-layout"
MOD = "terminal-spike"
SIZES = {"wide": (1280, 996), "narrow": (440, 760)}
THEMES = {"paper": "light", "ink": "dark"}

WM_KEYDOWN, WM_KEYUP, WM_CHAR = 0x0100, 0x0101, 0x0102
WM_MOUSEMOVE, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEWHEEL = 0x0200, 0x0201, 0x0202, 0x020A
VK = {"escape": 0x1B, "tab": 0x09, "enter": 0x0D, "pageup": 0x21, "pagedown": 0x22, "end": 0x23, "home": 0x24,
      "up": 0x26, "down": 0x28, "shift": 0x10, "ctrl": 0x11, "space": 0x20, "c": 0x43, "a": 0x41}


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
        self.data = self.profile / "data" / "terminal-spike"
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

    def close(self) -> None:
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
        self.do("space.new", name="LPT-2252 spike", tab="spike", machine="", folder=f"{self.runtime}/work", argv=["/bin/sh"])
        time.sleep(1.5)
        self.do("tab.new", name="popup", mod=MOD, props={})

    def control(self, cmd: str, **args: object) -> None:
        self.seq += 1
        tmp = self.data / "control.tmp"
        tmp.write_text(json.dumps({"seq": self.seq, "cmd": cmd, **args}), encoding="utf-8")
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
        if name not in ("failure",):
            # The popup is centred in the window: record its native pixel rectangle (plus a margin) for a 1:1 crop.
            win_w, win_h = SIZES[self.size]
            scale = self.window.dpi / 96
            pw, ph = min(720, win_w - 48) * scale, min(548, win_h - 48) * scale
            margin = 24
            x, y = max(0, round((width - pw) / 2 - margin)), max(0, round((height - ph) / 2 - margin))
            w, h = min(width - x, round(pw + 2 * margin)), min(height - y, round(ph + 2 * margin))
            with (self.shots / "crops.tsv").open("a", encoding="utf-8") as crops:
                crops.write(f"{target.name}\t{w}\t{h}\t{x}\t{y}\n")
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


def popup_geometry(app: Spike) -> dict[str, float]:
    """The overlay dialog's size in DIP, and offsets of its parts from the window centre (DIP)."""
    win_w, win_h = SIZES[app.size]
    pw, ph = min(720, win_w - 48), min(548, win_h - 48)
    return {"pw": pw, "ph": ph, "jump_x": pw / 2 - 104, "jump_y": ph / 2 - 107, "copy_x": pw / 2 - 114, "actions_y": ph / 2 - 63,
            "close_x": pw / 2 - 31, "close_y": -ph / 2 + 27, "send_x": pw / 2 - 40, "send_y": ph / 2 - 27, "follow_x": -pw / 2 + 51,
            "wheel_y": -20}


def dip(app: Spike, x: float, y: float) -> tuple[int, int]:
    scale = app.window.dpi / 96
    width, height = app.window.client()
    return int(width / 2 + x * scale), int(height / 2 + y * scale)


def popup(app: Spike) -> dict[str, Any]:
    return (app.state() or {}).get("popup") or {}


def events_since(app: Spike, since: int, name: str | None = None) -> list[dict[str, Any]]:
    return [e for e in (app.state() or {}).get("events", []) if e.get("n", 0) > since and (name is None or e["name"] == name)]


def wait_event(app: Spike, since: int, name: str, timeout: float = 15) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        found = events_since(app, since, name)
        if found:
            return found[-1]
        time.sleep(0.15)
    raise RuntimeError(f"Timed out waiting for event {name}")


def open_popup(app: Spike, backlog: int = 1_000_000, rate: int = 0, tick: int = 100, row_kind: str = "ansi") -> None:
    if popup(app).get("open"):
        app.control("close")
        app.wait(lambda s: not (s.get("popup") or {}).get("open"), "the popup to close")
        time.sleep(0.4)
    app.control("open", backlogChars=backlog, rate=rate, tickMs=tick, rowKind=row_kind)
    app.wait(lambda s: (s.get("popup") or {}).get("open") and s["popup"]["viewport"] > 0 and s["popup"]["rows"] > 20
             and s["popup"]["atBottom"], "the popup to open at the bottom")
    time.sleep(0.8)


def dismiss_toast(app: Spike) -> None:
    scale = app.window.dpi / 96
    width, height = app.window.client()
    app.window.click(int(width - 35 * scale), int(height - 32 * scale))
    time.sleep(0.5)


@scenario
def open(app: Spike, report: dict[str, Any]) -> None:
    open_popup(app)
    report["open"] = app.state()
    app.shot("open-follow")


@scenario
def scroll(app: Spike, report: dict[str, Any]) -> None:
    geo = popup_geometry(app)
    result: dict[str, Any] = {}
    report["scroll"] = result
    open_popup(app)
    start = popup(app)
    result["start"] = {k: start[k] for k in ("rows", "offset", "content", "viewport", "following", "cols", "cellW")}
    wx, wy = dip(app, 0, geo["wheel_y"])
    app.window.wheel(wx, wy, 5)
    after = app.wait(lambda s: not s["popup"]["following"], "follow-latest to turn off after the wheel")["popup"]
    result["wheel5"] = {"offsetBefore": start["offset"], "offsetAfter": after["offset"], "pxPerNotch": (start["offset"] - after["offset"]) / 5}
    t0 = now_ms()
    app.window.wheel(wx, wy, 12)
    time.sleep(1.2)
    mid = popup(app)
    result["mid"] = {"offset": mid["offset"], "following": mid["following"], "atBottom": mid["atBottom"]}
    app.shot("mid-scroll")
    app.window.wheel(wx, wy, -3)  # back down a little: still not following
    time.sleep(0.8)
    result["wheelDown3"] = {"offset": popup(app)["offset"], "following": popup(app)["following"]}
    jx, jy = dip(app, geo["jump_x"], geo["jump_y"])
    app.window.click(jx, jy)
    try:
        app.wait(lambda s: s["popup"]["following"] and s["popup"]["atBottom"], "Jump to latest", timeout=6)
        result["jumpClick"] = "ok"
    except RuntimeError as error:
        result["jumpClick"] = f"failed: {str(error)[:200]}"
        app.shot("jump-click-failed")
    time.sleep(0.8)
    app.shot("follow-after-jump")
    result["afterJump"] = {k: popup(app)[k] for k in ("offset", "following", "atBottom")}
    result["events"] = [e["name"] for e in events_since(app, t0)][:30]


@scenario
def prepend(app: Spike, report: dict[str, Any]) -> None:
    geo = popup_geometry(app)
    result: dict[str, Any] = {}
    report["prepend"] = result
    open_popup(app)
    t0 = now_ms()
    wx, wy = dip(app, 0, geo["wheel_y"])
    for _ in range(400):
        offset = popup(app)["offset"]
        near_top = offset < 700
        # Far from the top: bursts that stop around 500 px short of it. Near it: small steps with idle time, so an
        # anchor check is never disturbed by scrolling that is still going on.
        app.window.wheel(wx, wy, 3 if near_top else min(40, max(1, int((offset - 500) // 57))))
        time.sleep(1.6 if near_top else 0.6)
        p = popup(app)
        if p.get("olderCursor") is None and p["offset"] <= 1:
            break
    time.sleep(1.0)
    st = popup(app)
    older = events_since(app, t0, "older-page")
    checks = events_since(app, t0, "anchor-check")
    result.update(pages=len(older), rowsAdded=[e["rows"] for e in older], checks=len(checks), sameRow=sum(1 for e in checks if e["sameRow"]),
                  fracDeltaMax=max((abs(e["fracDelta"]) for e in checks), default=None), rowsNow=st["rows"], chars=st["chars"], lines=st["lines"],
                  offsetNow=st["offset"], olderCursor=st.get("olderCursor"))
    app.shot("top-of-transcript")


@scenario
def wrap(app: Spike, report: dict[str, Any]) -> None:
    open_popup(app, backlog=2000)
    chunks = [
        "=== line model ===\n",
        "progress 10%\rprogress 55%\rprogress 100% done\n",
        "abc\tdef\tghi\tjkl\tmno\n",
        "backspace\b\b\bXYZ end\n",
        "\u6f22\u5b57\u304b\u306a\u4ea4\u3058\u308a\u6587 \uff71\uff72\uff73 emoji \U0001f600\U0001f680\U0001f468\u200d\U0001f469\u200d\U0001f467 e\u0301 \u041f\u0440\u0438\u0432\u0435\u0442\n",
        "lone high [\ud800] lone low [\udc00] after\n",
        "split pair [\ud83d",
        "\ude00] joined\n",
        "L" * 300 + " end-of-300\n",
        "tail line after the long one\n",
    ]
    for chunk in chunks:
        app.control("emit", text=chunk)
        time.sleep(0.35)
    time.sleep(1.2)
    report["wrap"] = {"popup": popup(app)}
    app.shot("line-model")


@scenario
def perf(app: Spike, report: dict[str, Any]) -> None:
    geo = popup_geometry(app)
    result: dict[str, Any] = {}
    report["perf"] = result
    for label, rate, kind in (("r2000-ansi", 2000, "ansi"), ("r2000-text", 2000, "text"), ("r10000-ansi", 10000, "ansi")):
        case: dict[str, Any] = {}
        result[label] = case
        open_popup(app, backlog=300_000, rate=rate, row_kind=kind)
        first = popup(app)
        samples = []
        for _ in range(24):
            time.sleep(0.5)
            p = popup(app)
            samples.append(p["atBottom"] and p["following"])
        last = popup(app)
        case.update(seconds=12, framesPerSec=(last["frames"] - first["frames"]) / 12, rowCalls=last["rowCalls"] - first["rowCalls"],
                    tailFollowedFraction=sum(samples) / len(samples), chars=last["chars"], dropped=last["dropped"], rows=last["rows"],
                    stats=last["stats"])
        if label == "r2000-ansi":
            app.shot("append-2000")
            wx, wy = dip(app, 0, geo["wheel_y"])
            app.window.wheel(wx, wy, 8)
            time.sleep(1.0)
            o1 = popup(app)
            time.sleep(2.5)
            o2 = popup(app)
            case["scrolledUp"] = {"following": o2["following"], "offsetStable": abs(o1["offset"] - o2["offset"]) < 1, "rowsGrew": o2["rows"] - o1["rows"]}
            app.shot("append-scrolled-up")
        app.control("rate", value=0)
        time.sleep(0.5)
    open_popup(app, backlog=300_000, rate=0)
    t0 = now_ms()
    app.control("burst", lines=20000)
    time.sleep(4)
    p = popup(app)
    result["burst20000"] = {"event": (events_since(app, t0, "burst") or [None])[-1], "chars": p["chars"], "dropped": p["dropped"], "rows": p["rows"],
                            "tickMax": p["stats"]["tick"]["max"], "appendMax": p["stats"]["append"]["max"], "following": p["following"], "atBottom": p["atBottom"]}


@scenario
def followwheel(app: Spike, report: dict[str, Any]) -> None:
    """A wheel scroll while data keeps arriving must turn follow-latest off and stay where the user put it."""
    geo = popup_geometry(app)
    result: dict[str, Any] = {}
    report["followwheel"] = result
    open_popup(app, backlog=300_000, rate=2000)
    time.sleep(2)
    wx, wy = dip(app, 0, geo["wheel_y"])
    for notches in (1, 8):
        t0 = now_ms()
        app.window.wheel(wx, wy, notches)
        time.sleep(3.2)
        p = popup(app)
        result[f"wheel{notches}"] = {"following": p["following"], "offset": p["offset"], "content": p["content"],
                                      "events": [(e["name"], e.get("reason"), e.get("gapPx")) for e in events_since(app, t0) if e["name"].startswith("follow")],
                                      "trace": p.get("trace", [])[-26:]}
        app.shot(f"followwheel-{notches}")
        app.window.click(*dip(app, geo["jump_x"], geo["jump_y"]))
        time.sleep(1.0)
    app.control("rate", value=0)


@scenario
def probe(app: Spike, report: dict[str, Any]) -> None:
    """The read-only Editor as an alternative transcript: cost, mouse selection, copy, appends, scrolling control."""
    result: dict[str, Any] = {}
    report["probe"] = result
    saved = clipboard_text()
    try:
        app.control("mode", value="editor", chars=1_000_000)
        state = app.wait(lambda s: (s.get("probe") or {}).get("createMs") is not None and s["mode"] == "editor", "the editor probe", timeout=60)
        result["create"] = {k: state["probe"].get(k) for k in ("chars", "createMs")}
        time.sleep(1.5)
        app.shot("probe-editor-open")
        width, height = app.window.client()
        scale = app.window.dpi / 96
        x1, y1 = int(60 * scale), int(260 * scale)
        x2, y2 = int(500 * scale), int(330 * scale)
        w = app.window
        w.post(WM_MOUSEMOVE, 0, w._point(x1, y1))
        w.post(WM_LBUTTONDOWN, 1, w._point(x1, y1))
        for step in range(1, 11):
            x, y = x1 + (x2 - x1) * step // 10, y1 + (y2 - y1) * step // 10
            w.post(WM_MOUSEMOVE, 1, w._point(x, y))
            time.sleep(0.05)
        w.post(WM_LBUTTONUP, 0, w._point(x2, y2))
        time.sleep(1.0)
        sel = app.state()["probe"].get("range")
        result["dragSelection"] = sel
        app.shot("probe-editor-selected")
        app.control("editor-copy")
        copied = app.wait(lambda s: s["probe"].get("copied"), "the editor copy")["probe"]["copied"]
        text = clipboard_text()
        result["copySelection"] = {"event": copied, "windowsLength": None if text is None else len(text)}
        app.control("editor-range", start=-1, end=-1)
        time.sleep(1.0)
        result["cursorToEnd"] = app.state()["probe"].get("range")
        app.shot("probe-editor-cursor-end")
        try:
            app.control("editor-range", start=0, end=-1)
            time.sleep(1.2)
            result["selectAllRange"] = app.state()["probe"].get("range")
            app.control("editor-copy")
            time.sleep(1.2)
            copied = app.state()["probe"].get("copied")
            text = clipboard_text()
            result["selectAllCopy"] = {"event": copied, "windowsLength": None if text is None else len(text)}
        except Exception as error:
            result["selectAllCopy"] = f"failed: {str(error)[:160]}"
        app.control("append-editor", lines=200, ticks=20, tickMs=100)
        state = app.wait(lambda s: s["probe"].get("append"), "the editor append run", timeout=120)
        result["append"] = state["probe"]["append"]
        app.shot("probe-editor-after-appends")
    finally:
        if saved is not None:
            set_clipboard_text(saved)


@scenario
def bench(app: Spike, report: dict[str, Any]) -> None:
    app.control("bench", chars=200_000)
    state = app.wait(lambda s: (s.get("probe") or {}).get("bench"), "the interpreter benchmark", timeout=30)
    report["bench"] = state["probe"]["bench"]


@scenario
def keyboard(app: Spike, report: dict[str, Any]) -> None:
    geo = popup_geometry(app)
    result: dict[str, Any] = {}
    report["keyboard"] = result
    app.control("focus", target="opener")
    app.wait(lambda s: s["focus"]["opener"], "the opener button to take focus")
    open_popup(app, backlog=20000)
    result["hostFocusAfterOpen"] = app.state()["focus"]
    t0 = now_ms()
    app.window.type("echo hi")
    time.sleep(0.5)
    result["afterTyping"] = popup(app)["focus"]
    app.shot("input-focus")
    app.window.key("enter")
    try:
        result["send"] = wait_event(app, t0, "send", 5)
    except RuntimeError as error:
        result["send"] = str(error)
    result["sourceInput"] = [e for e in events_since(app, t0) if e["name"].startswith("source-")]
    t1 = now_ms()
    try:
        app.window.chord("ctrl", "c")
        result["chord"] = app.window.last_chord
        result["interrupt"] = wait_event(app, t1, "interrupt", 4)
    except RuntimeError as error:
        result["interrupt"] = str(error)
    result["keyEventsAfterCtrlC"] = [e.get("key") for e in events_since(app, t1, "key")][:8]
    # The same chord with the focus on a button instead of the Input.
    app.window.key("tab")
    time.sleep(0.8)
    t1b = now_ms()
    try:
        app.window.chord("ctrl", "c")
        result["interruptFromButtonFocus"] = wait_event(app, t1b, "interrupt", 4)
    except RuntimeError as error:
        result["interruptFromButtonFocus"] = str(error)
    t_tab = now_ms()
    host_focus = []
    for _ in range(14):
        app.window.key("tab")
        time.sleep(0.5)
        s = app.state()
        host_focus.append(bool(s["focus"]["opener"] or s["focus"]["toggle"]))
    time.sleep(0.6)
    result["tabOrder"] = [e["to"] for e in events_since(app, t_tab, "focus-cycle")]
    result["tabEscapedToHost"] = any(host_focus)
    t_back = now_ms()
    for _ in range(3):
        app.window.chord("shift", "tab")
        time.sleep(0.5)
    time.sleep(0.6)
    result["shiftTabOrder"] = [e["to"] for e in events_since(app, t_back, "focus-cycle")]
    app.window.click(*dip(app, 0, geo["wheel_y"]))  # a click in the transcript
    time.sleep(0.4)
    result["afterClickTranscript"] = popup(app)["focus"]
    t2 = now_ms()
    app.window.key("escape")
    try:
        wait_event(app, t2, "closed", 5)
        result["escape"] = "closed"
    except RuntimeError as error:
        result["escape"] = str(error)
    time.sleep(1.4)
    after = app.state()
    result["afterEscape"] = {"hostFocus": after["focus"], "popupOpen": after["popup"]["open"],
                             "events": [e["name"] for e in events_since(app, t2) if e["name"] not in ("key",)],
                             "sendOrInterruptOrStop": [e["name"] for e in events_since(app, t2) if e["name"] in ("send", "interrupt", "source-stop")]}
    # Backdrop click closes too, without side effects.
    open_popup(app, backlog=20000)
    t3 = now_ms()
    app.window.click(*dip(app, -(geo["pw"] / 2 + 10), 0))
    try:
        wait_event(app, t3, "closed", 5)
        result["backdropClick"] = "closed"
    except RuntimeError as error:
        result["backdropClick"] = f"{error}; popup open={popup(app).get('open')}"
        app.shot("backdrop-click-no-close")
        app.window.move(*dip(app, -(geo["pw"] / 2 + 40), 40))
        time.sleep(0.2)
        app.window.click(*dip(app, -(geo["pw"] / 2 + 40), 40))
        try:
            wait_event(app, t3, "closed", 4)
            result["backdropClick2"] = "closed after a second click away from the popup"
        except RuntimeError as error2:
            result["backdropClick2"] = f"{error2}; popup open={popup(app).get('open')}"
    time.sleep(0.5)
    result["afterBackdrop"] = {"hostFocus": app.state()["focus"], "sideEffects": [e["name"] for e in events_since(app, t3) if e["name"] in ("send", "interrupt", "source-stop")]}


@scenario
def clipboard(app: Spike, report: dict[str, Any]) -> None:
    geo = popup_geometry(app)
    result: dict[str, Any] = {}
    report["clipboard"] = result
    saved = clipboard_text()
    try:
        sweep = []
        result["sweep"] = sweep
        for size in (1024, 65536, 1_000_000, 4_000_000, 8_000_000, 16_000_000, 32_000_000, 64_000_000):
            done = len(app.state().get("clipboard", []))
            app.control("clipboard", sizes=[size])
            try:
                state = app.wait(lambda s: len(s.get("clipboard", [])) > done, f"the {size} clipboard write", timeout=60)
            except RuntimeError as error:
                sweep.append({"size": size, "error": str(error)[:120]})
                break
            entry = dict(state["clipboard"][done])
            started = time.monotonic()
            text = clipboard_text()
            entry["windowsReadMs"] = round((time.monotonic() - started) * 1000)
            entry["windowsLength"] = None if text is None else len(text)
            entry["windowsHashMatches"] = text is not None and fnv(text) == entry.get("hash")
            sweep.append(entry)
            time.sleep(0.5)
        open_popup(app)
        wx, wy = dip(app, 0, geo["wheel_y"])
        for _ in range(200):
            app.window.wheel(wx, wy, 80)
            time.sleep(0.25)
            if popup(app).get("olderCursor") is None:
                break
        time.sleep(1.0)
        loaded = popup(app)
        result["loaded"] = {k: loaded.get(k) for k in ("chars", "lines", "rows", "dropped", "olderCursor")}
        t0 = now_ms()
        app.window.click(*dip(app, geo["copy_x"], geo["actions_y"]))
        copy = wait_event(app, t0, "copy", 10)
        time.sleep(0.5)
        text = clipboard_text()
        result["copyAll"] = {"event": copy, "windowsLength": None if text is None else len(text), "windowsHashMatches": text is not None and fnv(text) == copy["hash"]}
        app.shot("copy-done")
    finally:
        if saved is not None:
            set_clipboard_text(saved)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("app", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("runtime")
    parser.add_argument("distro")
    parser.add_argument("--scenarios", default="open")
    parser.add_argument("--themes", default="paper,ink")
    parser.add_argument("--sizes", default="wide")
    args = parser.parse_args()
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
