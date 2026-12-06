"""Capture the real GUI v2 pane in fresh Herdr profiles, never the desktop."""

import argparse
import ctypes
from ctypes import wintypes
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import time
from typing import Any, Callable

DPI = 144
WINDOW_DIPS = (1280, 996)
SIZES = {"wide": 520, "280": 280}
# Physical client pixels at 150%: one shared top-of-history scroll anchor,
# fold rail of the first Code mode and bash rows in each Activity width.
FOLD_X = {"wide": 1282, "280": 1642}
CODE_MODE_Y = 149
BASH_Y = 229
# Native (uncropped) pixels: inside the blinking caret and in the empty
# composer background immediately to its left. The composer is centered on
# the whole pane and these points are the same at both Activity widths.
CARET_PROBE = "%[pixel:p{419,1358}]\n%[pixel:p{413,1358}]"
CARET_CAPTURE_SECONDS = 4
LAYOUT = "native-gui-v2-regression"
STARTUP_SECONDS = 40


def json_file(path: Path, value: object) -> None:
    path.write_text(json.dumps(value) + "\n", encoding="utf-8")


def configure(profile: Path, runtime: str, distro: str, appearance: str) -> None:
    (profile / "layouts").mkdir(parents=True)
    json_file(profile / "window.json", {"state": "windowed", "bounds": [0, 0, *WINDOW_DIPS]})
    json_file(profile / "settings.json", {
        "wsl": distro, "core": f"{runtime}/bin/hc", "appearance": appearance,
        "theme": {"light": "paper", "dark": "ink"}, "zoom": 1,
        "ui_font": "Segoe UI", "ui_font_size": 14,
        "font": "CaskaydiaCove Nerd Font", "font_size": 12,
        "layouts": {LAYOUT: {"stereo_divider": "shadow"}},
        "default_pane_view": "tui", "telemetry": False,
    })
    json_file(profile / "shared.json", {"layout": LAYOUT, "frame.welcomed": "skipped"})
    json_file(profile / "layouts" / f"{LAYOUT}.json", {
        "id": "root", "type": "column", "titlebar": "system", "background": "canvas",
        "terminal_padding": [14, 12],
        "options": {"stereo_divider": {"kind": "choice", "label": "Divider",
                      "default": "shadow", "choices": [
                          {"value": "shadow", "label": "Shadow"},
                          {"value": "double", "label": "Double line"}]}},
        "children": [{"id": "main", "type": "block", "content": {"tab": "active"}}],
    })


def checked_json(command: list[str], env: dict[str, str] | None = None) -> dict[str, Any]:
    result = subprocess.run(command, env=env, stdin=subprocess.DEVNULL, capture_output=True,
                            encoding="utf-8", errors="replace", timeout=12,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        value = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"{command[1:3]}: {result.stdout.strip()} {result.stderr.strip()}") from error
    if result.returncode or not isinstance(value, dict) or value.get("error"):
        raise RuntimeError(f"{command[1:3]}: {value}")
    return value


class NativeApp:
    def __init__(self, exe: Path, case: Path, scope: str):
        self.exe = exe
        self.case = case
        self.profile = case / "p"
        if len(str(self.profile / "herdr-app.sock").encode("utf-8")) >= 108:
            raise RuntimeError("The Herdr control socket path is too long; choose a shorter --output path.")
        self.env = os.environ.copy()
        for name in ("WSLENV", "HC_SESSION", "HC_SOCKET", "HC_BIN", "HERDR_APP_HOME", "PI_CODING_AGENT_DIR"):
            self.env.pop(name, None)
        self.env.update(HERDR_APP_HOME=str(self.profile), LOCALAPPDATA=str(case / "local"), HC_SESSION=scope)
        self.process: subprocess.Popen[bytes] | None = None
        self.window: OwnedWindow | None = None

    def call(self, *args: str) -> dict[str, Any]:
        return checked_json([str(self.exe), *args], self.env)

    def do(self, command: str, **args: object) -> dict[str, Any]:
        return self.call("do", command, json.dumps(args))

    def start(self) -> None:
        self.window = None
        with (self.case / "app.log").open("ab") as log:
            self.process = subprocess.Popen([str(self.exe)], env=self.env, cwd=self.exe.parent,
                                            stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                            creationflags=subprocess.DETACHED_PROCESS)
        deadline = time.monotonic() + STARTUP_SECONDS
        while time.monotonic() < deadline and self.process.poll() is None:
            try:
                status = self.call("status")
            except (RuntimeError, subprocess.TimeoutExpired):
                time.sleep(0.25)
                continue
            # The pinned R13 status omits PID; verify the owned HWND against
            # the process we launched and use only this fresh profile's socket.
            if status.get("pid", self.process.pid) != self.process.pid:
                raise RuntimeError(f"Scoped App returned another PID: {status}")
            self.window = OwnedWindow(self.process.pid)
            self.check_state(status)
            return
        raise RuntimeError(f"Native App did not start; see {self.case / 'app.log'}")

    def close(self) -> None:
        if self.process is None or self.process.poll() is not None:
            return
        if self.window is None:
            # Startup failed before the scoped control socket was verified.
            self.process.terminate()
        else:
            if self.window.owner(self.window.hwnd) != self.process.pid:
                raise RuntimeError("Not closing an App that this runner did not start.")
            try:
                self.do("window.close")
            except RuntimeError:
                # The App can close its control socket before replying to close.
                pass
        self.process.wait(timeout=12)

    def check_state(self, status: dict[str, Any]) -> None:
        expected = {"layout": LAYOUT, "errors": [], "zoom": 1, "ui_font_size": 14, "font_size": 12}
        if any(status.get(key) != value for key, value in expected.items()):
            raise RuntimeError(f"Unexpected native App state: {status}")

    def open_session(self, cwd: str, pi: str) -> tuple[str, str]:
        self.do("space.new", name="Greenhouse inventory", tab="Inventory", machine="", folder=cwd,
                argv=[pi, "--session", f"{cwd}/session.jsonl", "--no-tools", "--model", "rpc-preview-fixture/fixture"])
        deadline = time.monotonic() + STARTUP_SECONDS
        world: dict[str, Any] = {}
        while time.monotonic() < deadline:
            world = self.call("ls")
            terminals = [term for space in world["spaces"] if space["name"] == "Greenhouse inventory"
                         for tab in space["tabs"] for term in tab["terminals"]]
            if len(terminals) == 1:
                return terminals[0]["pane"], terminals[0]["terminal"]
            time.sleep(0.2)
        raise RuntimeError(f"Synthetic terminal did not open: {world}")

    def shot(self, target: Path) -> None:
        self.check_state(self.call("status"))
        subprocess.run([str(self.exe), "shot", str(target)], env=self.env, stdin=subprocess.DEVNULL,
                       check=True, capture_output=True, timeout=12, creationflags=subprocess.CREATE_NO_WINDOW)
        with target.open("rb") as png:
            header = png.read(24)
        if header[:8] != b"\x89PNG\r\n\x1a\n":
            raise RuntimeError(f"Cannot read native capture: {target}")
        width, height = struct.unpack(">II", header[16:24])
        print(f"Captured {target.name} ({width}x{height})", flush=True)


def capture_caret_off(app: NativeApp, target: Path, distro: str, guest_target: str) -> None:
    """Keep the original focused composer styling, without a visible caret."""
    wsl = Path(os.environ["WINDIR"]) / "System32" / "wsl.exe"
    deadline = time.monotonic() + CARET_CAPTURE_SECONDS
    while True:
        app.shot(target)
        probe = subprocess.run(
            [str(wsl), "-d", distro, "--exec", "convert", guest_target, "-format", CARET_PROBE, "info:"],
            capture_output=True, check=True, text=True, timeout=12, creationflags=subprocess.CREATE_NO_WINDOW,
        ).stdout.splitlines()
        if len(probe) != 2 or not all(probe):
            raise RuntimeError(f"Could not sample the composer caret in {target.name}.")
        if probe[0] == probe[1]:
            return
        if time.monotonic() >= deadline:
            raise RuntimeError(f"Could not capture {target.name} during the caret-off phase.")
        time.sleep(0.10)


def guest_labels(distro: str, runtime: str, terminal: str) -> dict[str, str]:
    wsl = Path(os.environ["WINDIR"]) / "System32" / "wsl.exe"
    return checked_json([str(wsl), "-d", distro, "--exec", f"{runtime}/bin/hc", "get", terminal, "--json"])["labels"]


def await_labels(distro: str, runtime: str, terminal: str,
                 predicate: Callable[[dict[str, str]], bool]) -> dict[str, str]:
    labels: dict[str, str] = {}
    deadline = time.monotonic() + STARTUP_SECONDS
    while time.monotonic() < deadline:
        labels = guest_labels(distro, runtime, terminal)
        if labels.get("herdr.rpc.error"):
            raise RuntimeError(f"GUI v2 handoff failed: {labels['herdr.rpc.error']}")
        if predicate(labels):
            return labels
        time.sleep(0.2)
    keys = [key for key, value in labels.items() if value]
    raise RuntimeError(f"Timed out waiting for {terminal}; active label names: {keys}")


class OwnedWindow:
    """Send the click only to the HWND owned by the launched process."""

    def __init__(self, pid: int):
        self.user = ctypes.WinDLL("user32", use_last_error=True)
        self.user.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))  # Per-monitor V2.
        self.user.GetDpiForWindow.argtypes = [wintypes.HWND]
        self.user.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
        self.user.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        self.user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        self.user.IsWindowVisible.argtypes = [wintypes.HWND]
        self.pid = pid
        found = []

        @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        def visit(hwnd, _):
            if self.owner(hwnd) == pid and self.user.IsWindowVisible(hwnd):
                found.append(hwnd)
            return True

        self.user.EnumWindows(visit, 0)
        if len(found) != 1:
            raise RuntimeError(f"Expected one visible test window for PID {pid}; found {found}")
        self.hwnd = found[0]
        dpi = self.user.GetDpiForWindow(self.hwnd)
        if dpi != DPI:
            raise RuntimeError(f"Use the existing {DPI} DPI (150%) display; found {dpi} DPI.")

    def owner(self, hwnd: int) -> int:
        pid = wintypes.DWORD()
        self.user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return pid.value

    def post(self, message: int, flags: int, x: int, y: int) -> None:
        if self.owner(self.hwnd) != self.pid:
            raise RuntimeError("Refusing input: test window ownership changed.")
        rect = wintypes.RECT()
        if not self.user.GetClientRect(self.hwnd, ctypes.byref(rect)) or not (0 <= x < rect.right and 0 <= y < rect.bottom):
            raise RuntimeError(f"Test point {(x, y)} is outside the native client.")
        if not self.user.PostMessageW(self.hwnd, message, flags, x | (y << 16)):
            raise ctypes.WinError(ctypes.get_last_error())

    def click(self, point: tuple[int, int]) -> None:
        self.post(0x0200, 0, *point)  # WM_MOUSEMOVE
        self.post(0x0201, 1, *point)  # WM_LBUTTONDOWN / MK_LBUTTON
        self.post(0x0202, 0, *point)  # WM_LBUTTONUP
        self.post(0x0200, 0, 3, 3)  # Clear the Activity row hover without moving the real pointer.


def run_case(args: argparse.Namespace, theme: str, appearance: str, size: str, width: int) -> None:
    name = f"{theme}-{size}"
    case = args.output / name
    originals = args.output / "native"
    originals.mkdir(exist_ok=True)
    app = NativeApp(args.app, case, Path(args.runtime).name)
    configure(app.profile, args.runtime, args.distro, appearance)
    shutil.copytree(args.output / "stage/mods/stereo-view", app.profile / "mods/stereo-view")
    try:
        app.start()
        pane, terminal = app.open_session(f"{args.runtime}/work/{name}", args.pi)
        await_labels(args.distro, args.runtime, terminal, lambda labels: bool(labels.get("herdr.stereo.bridge")))
        app.close()

        preferences = app.profile / "shared.json"
        shared = json.loads(preferences.read_text(encoding="utf-8"))
        shared[f"stereo-view.rpc-split.v1:{pane}"] = json.dumps({"open": True, "lastActivityWidth": width})
        json_file(preferences, shared)

        app.start()
        app.do("pane.view", pane=pane, view="gui-v2")
        labels = await_labels(args.distro, args.runtime, terminal, lambda label: label.get("herdr.view") == "gui-v2"
                              and bool(label.get("herdr.rpc")))
        json_file(case / "gui-v2.json", {"pane": pane, "terminal": terminal, "view": labels["herdr.view"], "activityWidth": width})
        time.sleep(1)
        collapsed = f"{name}-collapsed.png"
        capture_caret_off(app, originals / collapsed, args.distro, f"{args.guest_output}/native/{collapsed}")
        # Open the lower row first so the Code mode expansion cannot move its anchor.
        assert app.window is not None
        app.window.click((FOLD_X[size], BASH_Y))
        time.sleep(0.25)
        app.window.click((FOLD_X[size], CODE_MODE_Y))
        time.sleep(1)
        app.shot(originals / f"{name}-expanded.png")
        app.do("space.close", confirmed=True)
    finally:
        if app.process is not None and app.process.poll() is None:
            try:
                app.close()
            finally:
                if app.process.poll() is None:
                    app.process.terminate()  # Exact process handle we started, not an image/name lookup.
                    app.process.wait(timeout=12)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("runtime")
    parser.add_argument("pi")
    parser.add_argument("distro")
    parser.add_argument("guest_output")
    args = parser.parse_args()
    fixture_date = datetime(2026, 12, 6, tzinfo=timezone.utc)
    if fixture_date.astimezone().utcoffset() != timedelta(hours=1):
        raise RuntimeError("Expected the reference Windows timezone to be UTC+01:00 on the fixture date.")
    for theme, appearance in (("paper", "light"), ("ink", "dark")):
        for size, width in SIZES.items():
            run_case(args, theme, appearance, size, width)


if __name__ == "__main__":
    main()
