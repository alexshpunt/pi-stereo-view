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
        self.user.SetForegroundWindow(self.hwnd)
        time.sleep(0.15)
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
        self.user.SendInput(len(events), array, ctypes.sizeof(INPUT))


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


@scenario
def open(app: Spike, report: dict[str, Any]) -> None:
    app.control("open", backlogChars=1_000_000, rate=0)
    state = app.wait(lambda s: s.get("popup", {}).get("open") and s["popup"]["rows"] > 1000 and s["popup"]["viewport"] > 0
                     and s["popup"]["atBottom"], "the popup to open at the bottom")
    time.sleep(1.0)
    report["open"] = app.state()
    app.shot("open-follow")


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
            app.configure(args.out / "stage" / MOD)
            case: dict[str, Any] = {}
            report[f"{theme}-{size}"] = case
            try:
                app.start()
                case["dpi"] = app.window.dpi
                app.open_mod()
                app.wait(lambda s: "seq" in s, "the spike mod to publish state")
                for name in args.scenarios.split(","):
                    SCENARIOS[name](app, case)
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
