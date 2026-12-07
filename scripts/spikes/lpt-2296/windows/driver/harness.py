"""LPT-2296 floating-window spike: the native harness. Runs as Windows Python ON A PRIVATE DESKTOP (see ../private-desktop).

Everything it starts (Core, App) is its own: a fresh profile and HC_SESSION per case, input goes only to the window handle of the App
process it started (PostMessage, no cursor, no SendInput), and the desktop is a CreateDesktop desktop nobody looks at. The App is
captured with its own `herdr-app shot`, which also works when the window is not visible.

Two ways to use it: `python driver.py --config run.config.json` runs the scenario files named in the config; with `"serve": true` it
also keeps the case open and executes `cmd-N.py` snippets dropped in the run folder (a file REPL), so a session can be explored
without restarting the App. Snippets get `H` (this harness) and helper names; their prints land in `cmd-N.out`.
"""

import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
from typing import Any, Callable

STARTUP_SECONDS = 60
MOD = "ask-window-spike"
LAYOUT = "ask-window-spike-layout"
THEMES = {"paper": "light", "ink": "dark"}
COMPOSER_H = 96  # DIP, the second block under the pane

WM_KEYDOWN, WM_KEYUP, WM_CHAR, WM_MOUSEMOVE, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEWHEEL = 0x0100, 0x0101, 0x0102, 0x0200, 0x0201, 0x0202, 0x020A
VK = {"escape": 0x1B, "tab": 0x09, "enter": 0x0D, "pageup": 0x21, "pagedown": 0x22, "end": 0x23, "home": 0x24, "left": 0x25, "up": 0x26,
      "right": 0x27, "down": 0x28, "shift": 0x10, "ctrl": 0x11, "space": 0x20}
EXTENDED = {"pageup", "pagedown", "end", "home", "left", "up", "right", "down"}

USER = ctypes.WinDLL("user32", use_last_error=True)
KERNEL = ctypes.WinDLL("kernel32", use_last_error=True)
USER.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
for _name, _args in {
    "GetDpiForWindow": [wintypes.HWND], "GetClientRect": [wintypes.HWND, ctypes.POINTER(wintypes.RECT)],
    "PostMessageW": [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM], "IsWindowVisible": [wintypes.HWND],
    "GetWindowThreadProcessId": [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)], "GetWindowRect": [wintypes.HWND, ctypes.POINTER(wintypes.RECT)],
    "MoveWindow": [wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.BOOL],
    "MapVirtualKeyW": [wintypes.UINT, wintypes.UINT],
}.items():
    getattr(USER, _name).argtypes = _args


def json_file(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value) + "\n", encoding="utf-8")


def desktop_name() -> str:
    """The name of this thread's desktop, to refuse to run anywhere but on the private one."""
    USER.GetThreadDesktop.restype = wintypes.HANDLE
    handle = USER.GetThreadDesktop(KERNEL.GetCurrentThreadId())
    buffer = ctypes.create_unicode_buffer(160)
    needed = wintypes.DWORD()
    USER.GetUserObjectInformationW(handle, 2, buffer, ctypes.sizeof(buffer), ctypes.byref(needed))
    return buffer.value


class Window:
    """Posts input only to the visible top-level window owned by the App process this harness started."""

    def __init__(self, pid: int):
        self.pid = pid
        found: list[int] = []

        @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        def visit(hwnd, _):
            if self.owner(hwnd) == pid and USER.IsWindowVisible(hwnd):
                found.append(hwnd)
            return True

        USER.EnumWindows(visit, 0)
        if not found:
            raise RuntimeError(f"No visible window for PID {pid}")

        def area(hwnd: int) -> int:
            rect = wintypes.RECT()
            USER.GetClientRect(hwnd, ctypes.byref(rect))
            return rect.right * rect.bottom

        # The App also owns small helper windows (IME, tooltips); the main window is the largest.
        found.sort(key=area, reverse=True)
        self.others = found[1:]
        self.hwnd = found[0]
        self.dpi = USER.GetDpiForWindow(self.hwnd)
        self.scale = self.dpi / 96

    def owner(self, hwnd: int) -> int:
        pid = wintypes.DWORD()
        USER.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return pid.value

    def client(self) -> tuple[int, int]:
        rect = wintypes.RECT()
        USER.GetClientRect(self.hwnd, ctypes.byref(rect))
        return rect.right, rect.bottom

    def outer(self) -> tuple[int, int, int, int]:
        rect = wintypes.RECT()
        USER.GetWindowRect(self.hwnd, ctypes.byref(rect))
        return rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top

    def resize_to(self, width: int, height: int) -> None:
        """Resize the App window (physical px, outer size). Only the window of our own process."""
        if self.owner(self.hwnd) != self.pid:
            raise RuntimeError("Refusing to resize: window ownership changed.")
        left, top, _, _ = self.outer()
        USER.MoveWindow(self.hwnd, left, top, width, height, True)

    def post(self, message: int, wparam: int, lparam: int) -> None:
        if self.owner(self.hwnd) != self.pid:
            raise RuntimeError("Refusing input: window ownership changed.")
        if not USER.PostMessageW(self.hwnd, message, wparam, lparam):
            raise ctypes.WinError(ctypes.get_last_error())

    def _point(self, x: float, y: float) -> int:
        px, py = round(x * self.scale), round(y * self.scale)
        width, height = self.client()
        if not (0 <= px < width and 0 <= py < height):
            raise RuntimeError(f"Point {(x, y)} DIP = {(px, py)} px is outside the client area {(width, height)}.")
        return px | (py << 16)

    # Coordinates in DIP (logical px) of the client area, as the App's pointer events report them.
    def move(self, x: float, y: float, down: bool = False) -> None:
        self.post(WM_MOUSEMOVE, 1 if down else 0, self._point(x, y))

    def press(self, x: float, y: float) -> None:
        point = self._point(x, y)
        self.post(WM_MOUSEMOVE, 0, point)
        self.post(WM_LBUTTONDOWN, 1, point)

    def release(self, x: float, y: float) -> None:
        self.post(WM_LBUTTONUP, 0, self._point(x, y))

    def click(self, x: float, y: float) -> None:
        self.press(x, y)
        time.sleep(0.05)
        self.release(x, y)

    def drag(self, start: tuple[float, float], end: tuple[float, float], steps: int = 12, step_ms: int = 16, hold_ms: int = 60) -> None:
        self.press(*start)
        time.sleep(hold_ms / 1000)
        for i in range(1, steps + 1):
            self.move(start[0] + (end[0] - start[0]) * i / steps, start[1] + (end[1] - start[1]) * i / steps, down=True)
            time.sleep(step_ms / 1000)
        self.release(*end)

    def key(self, name: str) -> None:
        vk = VK[name]
        scan = USER.MapVirtualKeyW(vk, 0)
        extended = (1 << 24) if name in EXTENDED else 0
        self.post(WM_KEYDOWN, vk, 1 | (scan << 16) | extended)
        self.post(WM_KEYUP, vk, 1 | (scan << 16) | extended | (1 << 30) | (1 << 31))

    def type(self, text: str) -> None:
        for char in text:
            self.post(WM_CHAR, ord(char), 1)


def checked_json(command: list[str], env: dict[str, str], timeout: int = 30) -> Any:
    result = subprocess.run(command, env=env, stdin=subprocess.DEVNULL, capture_output=True, encoding="utf-8", errors="replace", timeout=timeout,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        value = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"{command[1:3]}: {result.stdout.strip()[:300]} {result.stderr.strip()[:300]}") from error
    if result.returncode or (isinstance(value, dict) and value.get("error")):
        raise RuntimeError(f"{command[1:3]}: {str(value)[:400]}")
    return value


class Harness:
    def __init__(self, cfg: dict[str, Any], run_id: str, theme: str, activity: str, size: tuple[int, int] = (1280, 860)):
        self.cfg, self.run_id, self.theme, self.activity, self.size = cfg, run_id, theme, activity, size
        self.out = Path(cfg["out"])
        self.case = f"{theme}-{activity}"
        self.root = self.out / "cases" / self.case
        self.profile = self.root / "app"
        self.data = self.profile / "data" / MOD
        self.shots = self.out / "shots"
        self.shots.mkdir(parents=True, exist_ok=True)
        self.exe = Path(cfg["app"])
        self.core = Path(cfg["core"])
        self.core_proc: subprocess.Popen[bytes] | None = None
        self.app_proc: subprocess.Popen[bytes] | None = None
        self.window: Window | None = None
        self.seq = 0
        self.checks: list[dict[str, Any]] = []
        self.system = Path(os.environ["SystemRoot"]) / "System32"
        home = self.root / "home"
        self.env = {
            "HERDR_APP_ID": f"{run_id}-{self.case}", "HERDR_RELEASES_URL": "http://127.0.0.1:1",
            "SystemRoot": os.environ["SystemRoot"], "windir": os.environ["SystemRoot"], "SystemDrive": os.environ.get("SystemDrive", "C:"),
            "ComSpec": str(self.system / "cmd.exe"), "USERNAME": os.environ.get("USERNAME", "user"), "OS": "Windows_NT", "PATHEXT": ".COM;.EXE;.BAT;.CMD",
            "HOME": str(home), "USERPROFILE": str(home), "HOMEDRIVE": home.drive, "HOMEPATH": str(home)[2:],
            "APPDATA": str(self.root / "appdata"), "LOCALAPPDATA": str(self.root / "localappdata"),
            "XDG_CONFIG_HOME": str(self.root / "config"), "XDG_STATE_HOME": str(self.root / "state"), "XDG_DATA_HOME": str(self.root / "data"),
            "XDG_RUNTIME_DIR": str(self.root / "runtime"), "TEMP": str(self.root / "tmp"), "TMP": str(self.root / "tmp"),
            "PI_CODING_AGENT_DIR": str(self.root / "agent"), "HERDR_APP_HOME": str(self.profile), "HC_SESSION": run_id,
            "HERDR_CORE_DIRS": str(self.core.parent), "PATH": ";".join([str(self.root / "fake-bin"), str(self.system), os.environ["SystemRoot"], str(self.system / "WindowsPowerShell" / "v1.0")]),
            "PI_OFFLINE": "1", "DISABLE_AUTOUPDATER": "1", "DO_NOT_TRACK": "1", "HERDR_TELEMETRY": "0", "HERDR_APP_NO_SOUND": "1",
        }

    # --- lifecycle ---------------------------------------------------------------------------------------------
    def prepare(self) -> None:
        if self.root.exists():
            shutil.rmtree(self.root)
        for name in ("home", "config", "state", "data", "runtime", "fake-bin", "appdata", "localappdata", "agent", "tmp"):
            (self.root / name).mkdir(parents=True)
        (self.root / "fake-bin" / "pi.cmd").write_text("@echo off\r\nexit /b 0\r\n")
        (self.profile / "layouts").mkdir(parents=True)
        self.data.mkdir(parents=True)
        width, height = self.size
        json_file(self.profile / "window.json", {"state": "windowed", "bounds": [0, 0, width, height]})
        json_file(self.profile / "settings.json", {"appearance": THEMES[self.theme], "theme": {"light": "paper", "dark": "ink"}, "zoom": 1,
                                                   "ui_font": "Segoe UI", "ui_font_size": 14, "font": "CaskaydiaCove Nerd Font", "font_size": 12,
                                                   "default_pane_view": "tui", "telemetry": False})
        json_file(self.profile / "shared.json", {"layout": LAYOUT, "frame.welcomed": "skipped"})
        json_file(self.profile / "layouts" / f"{LAYOUT}.json", {
            "id": "root", "type": "column", "titlebar": "system", "background": "canvas",
            "children": [
                {"id": "main", "type": "block", "content": {"tab": "active"}},
                {"id": "composer", "type": "block", "size": {"px": COMPOSER_H}, "content": {"mod": MOD, "props": {"role": "composer"}}},
            ]})
        shutil.copytree(self.cfg["mod"], self.profile / "mods" / MOD)

    def start(self) -> None:
        self.prepare()
        env = dict(self.env)
        log = (self.root / "core.log").open("ab")
        self.core_proc = subprocess.Popen([str(self.core), "serve"], env=env, cwd=str(self.root / "home"), stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                          creationflags=subprocess.CREATE_NO_WINDOW)
        time.sleep(1.2)
        if self.core_proc.poll() is not None:
            raise RuntimeError("fixture Core exited")
        app_log = (self.root / "app.log").open("ab")
        self.app_proc = subprocess.Popen([str(self.exe)], env=env, cwd=str(self.root / "home"), stdin=subprocess.DEVNULL, stdout=app_log, stderr=app_log)
        deadline = time.monotonic() + STARTUP_SECONDS
        while time.monotonic() < deadline and self.app_proc.poll() is None:
            try:
                self.call("status")
            except (RuntimeError, subprocess.TimeoutExpired):
                time.sleep(0.3)
                continue
            self.window = Window(self.app_proc.pid)
            break
        else:
            raise RuntimeError(f"The App did not start; see {self.root / 'app.log'}")
        self.do("space.new", name="LPT-2296 spike", tab="shell", machine="", folder=str(self.root / "home"), argv=[str(self.system / "cmd.exe")])
        time.sleep(1.5)
        self.do("tab.new", name="spike", mod=MOD, props={"role": "pane"})
        self.wait_state(lambda s: s["viewport"]["w"] > 0 and s["pane"]["w"] > 0, "the host pane to publish its state", 40)

    def stop(self) -> None:
        try:
            if self.app_proc and self.app_proc.poll() is None:
                try:
                    self.do("app.quit")
                except RuntimeError:
                    pass
                try:
                    self.app_proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    self.app_proc.kill()
        finally:
            if self.core_proc and self.core_proc.poll() is None:
                try:
                    checked_json([str(self.core), "--json", "server", "stop"], dict(self.env), 20)
                except Exception:  # noqa: BLE001
                    pass
                try:
                    self.core_proc.wait(timeout=6)
                except subprocess.TimeoutExpired:
                    self.core_proc.kill()

    # --- App commands --------------------------------------------------------------------------------------------
    def call(self, *args: str) -> Any:
        return checked_json([str(self.exe), *args], dict(self.env))

    def do(self, command: str, **args: object) -> Any:
        return self.call("do", command, json.dumps(args))

    def shot(self, label: str) -> Path:
        target = self.shots / f"{self.case}-{label}.png"
        subprocess.run([str(self.exe), "shot", str(target)], env=dict(self.env), stdin=subprocess.DEVNULL, check=True, capture_output=True, timeout=30,
                       creationflags=subprocess.CREATE_NO_WINDOW)
        return target

    # --- the host mod ----------------------------------------------------------------------------------------------
    def ctl(self, cmd: str, **args: object) -> None:
        self.seq += 1
        tmp = self.data / "control.tmp"
        tmp.write_text(json.dumps({"seq": self.seq, "cmd": cmd, **args}), encoding="utf-8")
        os.replace(tmp, self.data / "control.json")

    def state(self) -> dict[str, Any] | None:
        try:
            return json.loads((self.data / "state.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None

    def wait_state(self, predicate: Callable[[dict[str, Any]], bool], what: str, timeout: float = 15) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            last = self.state()
            if last and predicate(last):
                return last
            time.sleep(0.15)
        raise RuntimeError(f"Timed out waiting for {what}; last state: {json.dumps(last)[:900] if last else None}")

    def settle(self, seconds: float = 0.8) -> dict[str, Any]:
        """Wait until the host has published a state newer than now (so a command has been applied and reported)."""
        mark = time.time() * 1000
        return self.wait_state(lambda s: s["at"] > mark + seconds * 1000 - 300, "a fresh state", seconds + 10)

    def check(self, name: str, ok: bool | None, detail: object = None) -> None:
        state = "SKIP" if ok is None else "PASS" if ok else "FAIL"
        self.checks.append({"case": self.case, "check": name, "result": state, **({"detail": detail} if detail is not None else {})})
        print(f"{state} [{self.case}] {name}" + (f" {json.dumps(detail)[:400]}" if detail is not None else ""), flush=True)
