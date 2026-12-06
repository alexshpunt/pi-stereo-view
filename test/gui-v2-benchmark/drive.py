"""Drive one benchmark case in a fresh native Windows Herdr App profile."""

import argparse
import ctypes
from ctypes import wintypes
import json
from math import ceil
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "gui-v2-native"))
from capture import (  # pyright: ignore[reportMissingImports] -- sibling on sys.path
    DPI, STARTUP_SECONDS, NativeApp,
    await_labels, checked_json, configure, guest_labels, json_file,
)


SCALE = DPI / 96
SAMPLE_PERIOD = 0.05
PROMPT = "Benchmark reply"
HISTORY_TOP = 64  # Physical client pixels in the shared native regression layout.
NOMINAL_WHEEL_NOTCH_PX = 42
MOUSE_MOVE, LEFT_DOWN, LEFT_UP, MOUSE_WHEEL = 0x0200, 0x0201, 0x0202, 0x020A
LEFT_HELD = 1


def epoch_ms():
    return time.time_ns() / 1e6


class BenchmarkApp(NativeApp):
    def start(self):
        # `start` calls `self.call` to poll the socket; don't trace these CLIs.
        self.env["STEREO_BENCH_HOST_TRACE"] = str(self.case / "host.jsonl")
        try:
            super().start()
        finally:
            self.env.pop("STEREO_BENCH_HOST_TRACE", None)

    def call(self, *args):
        env = self.env.copy()
        env.pop("STEREO_BENCH_HOST_TRACE", None)
        return checked_json([str(self.exe), *args], env)


class MemoryCounters(ctypes.Structure):
    _fields_ = [("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD)] + [
        (name, ctypes.c_size_t) for name in (
            "PeakWorkingSetSize", "WorkingSetSize", "QuotaPeakPagedPoolUsage",
            "QuotaPagedPoolUsage", "QuotaPeakNonPagedPoolUsage", "QuotaNonPagedPoolUsage",
            "PagefileUsage", "PeakPagefileUsage", "PrivateUsage",
        )
    ]


class ProcessCounters:
    def __init__(self, process):
        # Popen owns this handle until all sampling is complete; no process lookup.
        self.handle = wintypes.HANDLE(int(process._handle))
        self.times = ctypes.WinDLL("kernel32", use_last_error=True).GetProcessTimes
        self.times.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
        self.memory = ctypes.WinDLL("psapi", use_last_error=True).GetProcessMemoryInfo
        self.memory.argtypes = [wintypes.HANDLE, ctypes.POINTER(MemoryCounters), wintypes.DWORD]

    def sample(self):
        times = [wintypes.FILETIME() for _ in range(4)]
        memory = MemoryCounters(cb=ctypes.sizeof(MemoryCounters))
        if not self.times(self.handle, *map(ctypes.byref, times)) or not self.memory(
                self.handle, ctypes.byref(memory), memory.cb):
            raise ctypes.WinError(ctypes.get_last_error())
        cpu_ticks = sum((value.dwHighDateTime << 32) + value.dwLowDateTime for value in times[2:])
        return cpu_ticks, memory.WorkingSetSize, memory.PrivateUsage


class AppSample:
    def __init__(self, counters):
        self.counters = counters
        self.stop = threading.Event()
        self.samples: list[tuple[int, int, int]] = []
        self.error: OSError | None = None
        self.worker = threading.Thread(target=self.collect)
        self.start = 0.0
        self.end = 0.0

    def collect(self):
        while not self.stop.wait(SAMPLE_PERIOD):
            try:
                self.samples.append(self.counters.sample())
            except OSError as error:
                self.error = error
                return

    def __enter__(self):
        self.samples.append(self.counters.sample())
        self.worker.start()
        self.start = epoch_ms()
        return self

    def __exit__(self, *_):
        self.end = epoch_ms()
        self.stop.set()
        self.worker.join()
        self.samples.append(self.counters.sample())
        if self.error:
            raise self.error

    def result(self):
        def memory(index):
            return {"start": self.samples[0][index], "end": self.samples[-1][index],
                    "peak": max(sample[index] for sample in self.samples)}

        return {"cpuMs": (self.samples[-1][0] - self.samples[0][0]) / 10_000,
                "workingSetBytes": memory(1), "privateBytes": memory(2),
                "memorySamples": len(self.samples)}


class SkipScenario(Exception):
    pass


class WindowInput:
    def __init__(self, window):
        self.window = window
        self.user = window.user
        self.hwnd = window.hwnd
        self.user.ClientToScreen.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.POINT)]
        self.user.ScreenToClient.argtypes = self.user.ClientToScreen.argtypes
        rect = wintypes.RECT()
        self.require_owner()
        if not self.user.GetClientRect(self.hwnd, ctypes.byref(rect)):
            raise ctypes.WinError(ctypes.get_last_error())
        self.width, self.height = rect.right, rect.bottom

    def require_owner(self):
        if self.window.owner(self.hwnd) != self.window.pid:
            raise RuntimeError("Refusing input: test window ownership changed.")

    def move(self, point, flags=0):
        self.window.post(MOUSE_MOVE, flags, *point)

    def click(self, point):
        self.window.click(point)

    def wheel(self, point, delta):
        if not -32768 <= delta <= 32767:
            raise ValueError("A WM_MOUSEWHEEL delta must fit in a signed word")
        self.move(point)
        screen = wintypes.POINT(*point)
        self.require_owner()
        if not self.user.ClientToScreen(self.hwnd, ctypes.byref(screen)) or not self.user.PostMessageW(
                self.hwnd, MOUSE_WHEEL, (delta & 0xFFFF) << 16,
                (screen.x & 0xFFFF) | ((screen.y & 0xFFFF) << 16)):
            raise ctypes.WinError(ctypes.get_last_error())

    def drag(self, x, start_y, end_y):
        self.move((x, start_y))
        self.window.post(LEFT_DOWN, LEFT_HELD, x, start_y)
        current = start_y
        try:
            for i in range(1, 31):
                current = round(start_y + (end_y - start_y) * i / 30)
                self.move((x, current), LEFT_HELD)
                time.sleep(1 / 60)
        finally:
            self.window.post(LEFT_UP, 0, x, current)
            self.move((3, 3))

    def uia(self, pattern):
        # Query only the owned HWND, and return no private names or screen data.
        self.require_owner()
        command = f"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -AssemblyName WindowsBase
$root = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]{self.hwnd})
if ($root.Current.ProcessId -ne {self.window.pid}) {{ exit 2 }}
$c = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, {self.window.pid})
foreach ($node in $root.FindAll([Windows.Automation.TreeScope]::Descendants, $c)) {{
    $p = $node.Current
    if ($p.IsOffscreen -or -not ($p.Name -match '{pattern}')) {{ continue }}
    $r = $p.BoundingRectangle
    if ($r.IsEmpty -or $r.Width -le 0 -or $r.Height -le 0) {{ continue }}
    Write-Output ('{{0}} {{1}}' -f [int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2))
}}
"""
        powershell = Path(os.environ["WINDIR"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
        result = subprocess.run([str(powershell), "-NoProfile", "-NonInteractive", "-Command", command],
                                capture_output=True, text=True, timeout=8,
                                creationflags=subprocess.CREATE_NO_WINDOW)
        self.require_owner()
        return result.stdout.splitlines() if not result.returncode else []

    def jump_thumb(self, start: tuple[int, int], destination: tuple[int, int]) -> None:
        self.window.post(LEFT_DOWN, LEFT_HELD, *start)
        try:
            self.move(destination, LEFT_HELD)
            time.sleep(0.075)
        finally:
            self.window.post(LEFT_UP, 0, *destination)
            self.move((3, 3))

    def target(self, pattern):
        for line in self.uia(pattern):
            parts = line.split()
            if len(parts) != 2 or not all(part.lstrip("-").isdigit() for part in parts):
                continue
            point = wintypes.POINT(*map(int, parts))
            if self.user.ScreenToClient(self.hwnd, ctypes.byref(point)) and (
                    0 <= point.x < self.width and 0 <= point.y < self.height):
                return point.x, point.y
        return None


def activate_gui(args, app, pane, terminal):
    path = args.output / "activation.json"
    evidence: dict[str, Any] = {"status": "waiting", "transitionSeen": False, "toastSeen": False}
    scope = (args.distro, args.runtime, terminal)
    deadline = time.monotonic() + STARTUP_SECONDS
    try:
        try:
            evidence["requestedAtMs"] = epoch_ms()
            app.do("pane.view", pane=pane, view="gui-v2")
        except RuntimeError:
            evidence["status"] = "command-refused"
            world = app.call("ls")
            pane_info = next((p for p in world.get("panes", []) if p.get("pane") == pane), {})
            option = next((option for option in pane_info.get("views", []) if option.get("id") == "gui-v2"), {})
            evidence["guiOptionVisible"] = bool(option)
            evidence["guiOptionAvailable"] = option.get("available") is True
            raise RuntimeError(f"Native GUI v2 activation refused; see {path}") from None
        while time.monotonic() < deadline:
            labels = guest_labels(*scope)
            evidence["labelNames"] = sorted(label for label, value in labels.items() if value)
            evidence["transitionSeen"] |= bool(labels.get("herdr.rpc.transition"))
            if labels.get("herdr.rpc.error"):
                evidence["status"] = "runtime-error-label"
                raise RuntimeError(f"GUI v2 handoff reported an error; see {path}")
            status = app.call("status")
            evidence["appErrors"] = len(status.get("errors", []))
            if status.get("errors"):
                evidence["status"] = "app-error"
                raise RuntimeError(f"The measured App reported an error during GUI v2 activation; see {path}")
            if labels.get("herdr.view") == "gui-v2" and labels.get("herdr.rpc") and labels.get("herdr.pi"):
                evidence["status"] = "ready"
                evidence["readyAtMs"] = epoch_ms()
                return labels
            evidence["toastSeen"] |= bool(status.get("overlays"))
            time.sleep(0.20)
        evidence["status"] = "timeout"
        raise RuntimeError(f"Timed out activating native GUI v2; see {path}")
    finally:
        json_file(path, evidence)


class Probe:
    """Read only the staged mod's structured, text-free records from the App log."""

    def __init__(self, path):
        self.path = path
        self.position = 0
        self.pending = b""
        self.records = []

    def update(self):
        with self.path.open("rb") as log:
            log.seek(self.position)
            chunk = log.read()
            self.position = log.tell()
        lines = (self.pending + chunk).split(b"\n")
        self.pending = lines.pop()
        for line in lines:
            _, marker, payload = line.partition(b"stereo-bench ")
            if marker:
                try:
                    value, _ = json.JSONDecoder().raw_decode(payload.decode("utf-8"))
                except (ValueError, UnicodeError):
                    continue
                if isinstance(value, dict):
                    self.records.append(value)

    def viewport(self, lane):
        self.update()
        return next((r for r in reversed(self.records) if r.get("event") == "viewport"
                     and r.get("list") == lane and r.get("viewport", 0) > 0), None)

    def origin(self, lane):
        self.update()
        return next((r for r in reversed(self.records) if r.get("event") == "viewportOrigin"
                     and r.get("list") == lane), None)

    def tools(self, lane):
        self.update()
        return next((r for r in reversed(self.records) if r.get("event") in ("rangeRows", "buildRows")
                     and r.get("list") == lane and "tools" in r), {})


def offset(viewport):
    return viewport["offset"]


def scroll_extent(viewport):
    return max(0, viewport["content"] - viewport["viewport"])


def stream_evidence(args, started, ended) -> dict[str, int]:
    # The runner keeps this guest trace in its private WSL runtime. Never read
    # or copy the benchmark's transcript as evidence for provider activity.
    root = Path(r"\\wsl.localhost") / args.distro
    path = root.joinpath(*args.runtime.removeprefix("/").split("/"), "guest.jsonl")
    counts: dict[str, int] = dict.fromkeys(("providerStart", "providerDelta", "providerDone", "providerError"), 0)
    try:
        with path.open(encoding="utf-8") as trace:
            for line in trace:
                try:
                    record = json.loads(line)
                except json.JSONDecodeError:
                    continue
                event = record.get("event")
                if record.get("role") == "provider" and event in counts and started <= record["epochMs"] <= ended:
                    counts[event] += 1
    except OSError:
        return {}
    return counts


class Driver:
    def __init__(self, args, app, pane, terminal, labels):
        self.args, self.app, self.terminal = args, app, terminal
        self.identity = json.loads(labels["herdr.pi"])
        self.window = WindowInput(app.window)
        self.counters = ProcessCounters(app.process)
        self.probe = Probe(args.output / "app.log")
        self.split = args.revision == "tip" and args.view == "gui-v2"
        self.lane = "chat" if self.split else "history"
        self.scenarios: list[dict[str, Any]] = []
        self.output = {"revision": args.revision, "fixture": args.fixture, "view": args.view,
                       "appPid": app.process.pid, "pane": pane, "terminal": terminal, "scenarios": self.scenarios}

    def viewport(self, lane=None):
        return self.probe.viewport(lane or self.lane) if self.args.view == "gui-v2" else None

    def scroll_geometry(self, lane=None):
        lane = lane or self.lane
        viewport = self.viewport(lane)
        if viewport is None or scroll_extent(viewport) < 1:
            raise SkipScenario(f"No scrollable {lane} viewport reported by the mod")
        right = self.window.width
        if lane == "chat":
            if not viewport.get("width"):
                raise SkipScenario("The mod has not reported its Conversation width")
            right = round(viewport["width"] * SCALE)
        # This system-titlebar layout's history starts just below the owned App header.
        origin = self.probe.origin(lane)
        top = round(origin["y"] * SCALE) if origin else HISTORY_TOP
        bottom = top + round(viewport["viewport"] * SCALE) - 1
        if not top < bottom < self.window.height:
            raise SkipScenario("Reported mod viewport does not fit the owned client")
        return viewport, right - round(7 * SCALE), top, bottom

    def activity_width(self) -> int:
        # The default open Activity split is 35% of the available view width.
        # Use the mod's actual measured value when it has reported one.
        viewport = self.viewport("activity")
        if viewport and viewport.get("width"):
            return round(viewport["width"] * SCALE)
        return round((self.window.width - 8 * SCALE) * 0.35)

    def wheel_point(self, lane=None):
        if (lane or self.lane) == "activity":
            return self.window.width - self.activity_width() // 2, self.window.height // 2
        right = self.window.width - self.activity_width() - round(8 * SCALE) if self.split else self.window.width
        return right // 2, self.window.height // 2

    def jump(self, end, lane=None):
        if self.args.view == "tui":
            self.app.do("terminal.scroll", terminal=self.terminal, to="bottom" if end else "top")
            time.sleep(0.35)
            return {"input": "terminal.scroll", "boundary": "end" if end else "start"}
        viewport, x, top, bottom = self.scroll_geometry(lane)
        if end:
            # Both layouts bottom-align their jump-to-latest button. Use the
            # measured scroll viewport so the timed click needs no UIA query.
            if self.split:
                target = (round(viewport["width"] * SCALE / 2), bottom - round(21 * SCALE))
            else:
                body_width = min(760, viewport["width"] - 40)
                target = (round((viewport["width"] + body_width) * SCALE / 2 - 45 * SCALE),
                          bottom - round(12 * SCALE))
            self.window.move(target)
            time.sleep(0.10)
            self.window.click(target)
            time.sleep(0.42)
            return {"input": "jump-to-latest", "point": target, "boundary": "end"}
        # Wake the scrolling-mode scrollbar and re-read geometry, as the
        # first native draw can replace estimated heights at the tail.
        self.window.wheel(self.wheel_point(lane), -120)
        time.sleep(0.16)
        viewport, x, top, bottom = self.scroll_geometry(lane)
        start = (x, self.thumb_center(viewport, top, bottom))
        destination = (x, max(0, top - 22))
        self.window.move(start)
        time.sleep(0.16)
        self.window.jump_thumb(start, destination)
        time.sleep(0.35)
        after = self.viewport(lane)
        if after and offset(after) > 2:
            # At the head, the track click centers the thumb past its clamp.
            point = (x, top + 8)
            self.window.move(point)
            time.sleep(0.08)
            self.window.click(point)
            time.sleep(0.35)
            return {"input": "scrollbar-thumb-jump-and-track", "from": start, "to": destination,
                    "trackPoint": point, "boundary": "start"}
        return {"input": "scrollbar-thumb-jump", "from": start, "to": destination, "boundary": "start"}

    def settle_tail(self):
        # Warm the tail before timing a full traversal. Do not mix setup wheel
        # events into the measured sweep.
        for _attempt in range(10):
            viewport = self.viewport()
            if viewport is None or offset(viewport) >= scroll_extent(viewport) - 2:
                return
            self.window.wheel(self.wheel_point(), -240 * 120)
            time.sleep(0.16)

    def wheel(self, direction):
        point = self.wheel_point()
        viewport = self.viewport()
        total_notches = 0
        events = 0
        stalled = 0
        # Keep the cadence and signed wheel delta fixed between repeats.
        # The observed range bounds determine when the sweep is complete.
        if viewport is not None:
            budget = max(60, ceil(scroll_extent(viewport) / viewport["viewport"]) * 6)
        else:
            history = json.loads((self.args.output / "history.json").read_text(encoding="utf-8"))
            budget = max(120, ceil(history["messages"] / 4))
        while events < budget:
            burst = min(6, budget - events)
            if viewport is None:
                notches = 8
            else:
                remaining = offset(viewport) if direction > 0 else scroll_extent(viewport) - offset(viewport)
                if remaining <= 2:
                    break
                notches = max(1, min(273, round(viewport["viewport"] / (2 * NOMINAL_WHEEL_NOTCH_PX))))
            for _ in range(burst):
                self.window.wheel(point, direction * notches * 120)
                total_notches += notches
                events += 1
                time.sleep(1 / 30)
            if viewport is not None:
                time.sleep(0.10)
                observed = self.viewport()
                if observed is not None:
                    progress = abs(offset(observed) - offset(viewport))
                    stalled = stalled + 1 if progress <= 1 else 0
                    viewport = observed
                if stalled >= 2:
                    break
        time.sleep(0.3)
        return {"input": "WM_MOUSEWHEEL", "notches": direction * total_notches, "wheelEvents": events,
                "mode": "viewport-traversal" if viewport is not None else "fixed-workload"}

    @staticmethod
    def thumb_center(viewport: dict, top: int, bottom: int) -> int:
        track = bottom - top
        thumb = min(track, max(round(48 * SCALE), round(track * viewport["viewport"] / viewport["content"])))
        progress = min(1, offset(viewport) / scroll_extent(viewport))
        return top + round(progress * (track - thumb)) + thumb // 2

    def drag(self):
        if self.args.view == "tui":
            # On the TUI scrollbar the lane grabs the thumb even when clicking its track.
            x, top, bottom = self.window.width - 9, 86, self.window.height - 44
            start_y = bottom - 12
        else:
            viewport, x, top, bottom = self.scroll_geometry()
            start_y = self.thumb_center(viewport, top, bottom)
            self.window.move((x, start_y))
            time.sleep(0.22)
        end_y = top + (bottom - top) // 3
        self.window.drag(x, start_y, end_y)
        time.sleep(0.4)
        return {"input": "mouse-drag", "from": (x, start_y), "to": (x, end_y)}

    def hover(self):
        left = self.window.width - self.activity_width() if self.split else 0
        right = self.window.width - 30
        positions = [(left + 45 + (right - left - 45) * (i % 12) // 11, 120 + 28 * (i // 12)) for i in range(72)]
        for point in positions:
            self.window.move(point)
            time.sleep(1 / 60)
        self.window.move((3, 3))
        time.sleep(0.3)
        return {"input": "WM_MOUSEMOVE", "moves": len(positions),
                "target": "activity" if self.split else self.args.view}

    def locate_tool_header(self, point, row, top, bottom):
        # Probe the staged native button, not its estimated virtual row. All
        # pointer discovery stays outside the timed click window.
        x, estimate = point
        for delta in (0, -6, 6, -12, 12, -20, 20, -32, 32, -48, 48, -64, 64):
            y = estimate + round(delta * SCALE)
            if not top <= y < bottom:
                continue
            self.probe.update()
            first = len(self.probe.records)
            self.window.move((x, y))
            time.sleep(0.055)
            self.probe.update()
            if any(event.get("event") == "toolHeader" and event.get("index") == row["index"]
                   and event.get("name") == row["name"] and event.get("open") == row["open"]
                   and abs(event["x"] * SCALE - x) <= 1 and abs(event["y"] * SCALE - y) <= 1
                   for event in self.probe.records[first:]):
                return x, y
        return None

    def target(self, tool, should_open, match_index=None, accessibility=True):
        verb = "Expand" if should_open else "Collapse"
        if self.args.view == "tui":
            raise SkipScenario("The TUI does not expose GUI tool-row disclosure")
        lane = "activity" if self.split else self.lane
        name = "codemode" if tool == "code" else "bash"
        tools = self.probe.tools(lane)
        viewport = self.viewport(lane)
        origin = self.probe.origin(lane)
        if self.split and origin is None:
            raise SkipScenario("Activity did not report its native origin")
        for row in tools.get("tools", []):
            # The virtual range can stay unchanged through small scroll movements.
            shift = tools["offset"] - viewport["offset"] if viewport is not None else 0
            # In an expanded card the button is still in the header, not its center.
            header_y = row["headerY"] + shift
            if (row["name"] != name or row["open"] == should_open
                    or not 1 <= header_y < tools["viewport"] - 1
                    or (match_index is not None and row["index"] != match_index)):
                continue
            x = self.window.width - self.activity_width() // 2 if self.split else self.window.width // 2
            top = round(origin["y"] * SCALE) if origin else HISTORY_TOP
            point = (x, top + round(header_y * SCALE))
            if self.split:
                hit = self.locate_tool_header(point, row, top, min(self.window.height, top + round(tools["viewport"] * SCALE)))
                if hit is None:
                    continue
                return hit, "native-tool-header", row["index"]
            return point, "mod-row-geometry", row["index"]
        if self.split or not accessibility:
            raise SkipScenario(f"No visible {tool} row found for {verb.lower()}")
        tool_pattern = "(?:codemode|code mode)" if tool == "code" else "(?:remote_)?bash"
        try:
            target = self.window.target(rf"^{verb} {tool_pattern}(?:$|\s|·)")
        except subprocess.TimeoutExpired:
            target = None
        if target is not None:
            return target, "owned-window-accessibility", None
        raise SkipScenario(f"No visible {tool} row found for {verb.lower()}")

    def seek_disclosure(self, tool, should_open, match_index):
        if not self.split and (self.args.view != "gui-v2" or self.args.fixture != "real"):
            return self.target(tool, should_open, match_index)

        lane = "activity" if self.split else self.lane
        # Find a real tool off-screen before entering the timed click window.
        for _attempt in range(40):
            try:
                return self.target(tool, should_open, match_index, accessibility=False)
            except SkipScenario:
                viewport = self.viewport(lane)
                if viewport is None:
                    break
                candidates = self.probe.tools(lane)
                row = next((row for row in candidates.get("tools", []) if row["index"] == match_index), None)
                if row is not None:
                    # An expanded row can intersect the viewport while its header is above it.
                    backward = row["headerY"] + candidates["offset"] - viewport["offset"] < 1
                else:
                    backward = match_index is not None and match_index < candidates.get("first", match_index)
                remaining = offset(viewport) if backward else scroll_extent(viewport) - offset(viewport)
                if remaining <= 2:
                    break
                # Take overlapping steps even when Windows scales the wheel delta.
                notches = max(1, int(viewport["viewport"] / (3 * NOMINAL_WHEEL_NOTCH_PX)))
                self.window.wheel(self.wheel_point(lane), (1 if backward else -1) * notches * 120)
                time.sleep(0.17)
        return self.target(tool, should_open, match_index)

    def disclosure(self, target, resolved_by, row_index):
        self.window.click(target)
        time.sleep(1.05)
        return {"input": "click", "point": target, "resolvedBy": resolved_by, "rowIndex": row_index}

    def scroll_expanded(self, row_index: int):
        lane = "activity"
        viewport, x, top, bottom = self.scroll_geometry(lane)
        point = (x - round(4 * SCALE), (top + bottom) // 2)
        notches = max(1, int(viewport["viewport"] / (5 * NOMINAL_WHEEL_NOTCH_PX)))
        # Cross the open card in both directions. Use the outer scrollbar lane
        # so the wheel cannot be consumed by an inner result viewport.
        for direction in (-1, 1):
            for _ in range(8):
                self.window.wheel(point, direction * notches * 120)
                time.sleep(1 / 30)
            time.sleep(0.25)
        return {"input": "WM_MOUSEWHEEL", "rowIndex": row_index}

    def stream(self):
        # Resolve the current pane identity after any GUI v2 handoff replacement.
        reply = self.app.do("agent.send", terminal=self.terminal, pid=self.identity["pid"],
                            session=self.identity["session"], message=PROMPT)
        time.sleep(7)
        return {"input": "agent.send", "outcome": reply.get("outcome")}

    def scenario(self, identifier: str, action: Callable[[], dict[str, Any]] | None = None,
                 skip: str | None = None) -> None:
        evidence: dict[str, Any] = {}
        lane = "activity" if self.split and identifier.startswith(("expand-", "collapse-", "scroll-expanded-")) else self.lane
        before = self.viewport(lane)
        status = "attempted"
        with AppSample(self.counters) as sample:
            try:
                if action is None:
                    raise SkipScenario(skip or "No supported native input")
                evidence.update(action())
            except SkipScenario as error:
                status, evidence = "skipped", {"reason": str(error)}
            except (OSError, RuntimeError, subprocess.TimeoutExpired):
                # External command failures may include private fixture content.
                status, evidence = "failed", {"reason": "Native benchmark input or command failed"}
        after = self.viewport(lane)
        if before and after:
            evidence.update(offsetBefore=before["offset"], offsetAfter=after["offset"], maxOffset=scroll_extent(after))
        if status == "attempted":
            if identifier == "idle":
                status = "ok"
            elif identifier in ("wheel-up", "wheel-down", "thumb-drag", "jump-start", "jump-end") and before and after:
                start, end = offset(before), offset(after)
                extent = scroll_extent(after)
                moves = {"wheel-up": end < start - 1, "wheel-down": end > start + 1,
                         "thumb-drag": abs(end - start) > 1, "jump-start": end <= 2 and start > 2,
                         "jump-end": end >= extent - 2 and end > start + 2}
                if identifier in ("wheel-up", "wheel-down"):
                    reaches_boundary = end <= 2 if identifier == "wheel-up" else end >= extent - 2
                    starts_at_boundary = (start >= scroll_extent(before) - 2 if identifier == "wheel-up"
                                          else start <= 2)
                    evidence.update(boundaryReached=reaches_boundary, fullTraversal=starts_at_boundary and reaches_boundary,
                                    viewportLengthsMoved=abs(end - start) / after["viewport"])
                    moves[identifier] = moves[identifier] and evidence["fullTraversal"]
                if identifier == "thumb-drag":
                    self.probe.update()
                    offsets = {r["offset"] for r in self.probe.records
                               if r.get("event") == "viewport" and r.get("list") == self.lane
                               and sample.start <= r["epochMs"] <= sample.end}
                    evidence["dragOffsetSamples"] = len(offsets)
                    moves[identifier] = moves[identifier] and len(offsets) >= 2
                if moves[identifier]:
                    status = "ok"
            elif identifier == "hover-sweep" and self.args.view == "gui-v2":
                lane = "activity" if self.split else self.lane
                self.probe.update()
                delivered = sum(r["moves"] for r in self.probe.records
                                if r.get("event") == "pointerMoves" and r.get("list") == lane
                                and sample.start <= r["epochMs"] <= sample.end)
                evidence["viewportMoves"] = delivered
                if delivered > 1:
                    status = "ok"
            elif identifier.startswith("scroll-expanded-") and before:
                self.probe.update()
                offsets = {event["offset"] for event in self.probe.records
                           if event.get("event") == "viewport" and event.get("list") == lane
                           and sample.start <= event["epochMs"] <= sample.end}
                ranges = [event for event in self.probe.records
                          if event.get("event") == "rangeRows" and event.get("list") == lane
                          and sample.start <= event["epochMs"] <= sample.end]
                index = evidence["rowIndex"]
                evidence["distinctOffsets"] = len(offsets)
                evidence["visitedOpenRow"] = any(
                    row["index"] == index and row["open"]
                    for event in ranges for row in event["tools"]
                )
                evidence["passedOpenRow"] = any(
                    not event["first"] <= index < event["end"] for event in ranges
                )
                if len(offsets) >= 2 and evidence["visitedOpenRow"] and evidence["passedOpenRow"]:
                    status = "ok"
            elif identifier.startswith(("expand-", "collapse-")):
                self.probe.update()
                events = [r for r in self.probe.records if r.get("event") == "disclosure"
                          and sample.start <= r["epochMs"] <= sample.end]
                evidence["disclosureEvents"] = len(events)
                index = evidence.get("rowIndex")
                name = "codemode" if identifier.endswith("-code") else "bash"
                should_open = identifier.startswith("expand-")
                matching = [event for event in events if event.get("name") == name
                            and event.get("open") == should_open]
                if index is not None and self.split:
                    matching = [event for event in matching if event.get("index") == index]
                if self.split:
                    evidence["rowStateVerified"] = len(events) == len(matching) == 1
                else:
                    # Historical GUI has no separate disclosure method to probe.
                    evidence["rowStateVerified"] = index is not None and any(
                        row["name"] == name and row["index"] == index and row["open"] == should_open
                        for row in self.probe.tools(self.lane).get("tools", [])
                    )
                if evidence["rowStateVerified"]:
                    status = "ok"
            elif identifier == "streaming":
                evidence.update(stream_evidence(self.args, sample.start, sample.end))
                if evidence.get("providerError"):
                    status = "failed"
                elif (evidence.get("outcome") == "submitted" and evidence.get("providerStart") == 1
                      and evidence.get("providerDone") == 1 and evidence.get("providerDelta", 0) > 0):
                    status = "ok"
        self.scenarios.append({"id": identifier, "status": status, "startMs": sample.start,
                               "endMs": sample.end, "app": sample.result(), "evidence": evidence})
        json_file(self.args.output / "scenarios.json", self.output)
        print(f"{identifier}: {status}", flush=True)

    def run(self):
        if self.args.view == "gui-v2":
            for lane in (self.lane, "activity") if self.split else (self.lane,):
                self.window.move(self.wheel_point(lane))
                time.sleep(0.18)
            self.window.move((3, 3))
        self.scenario("idle", lambda: (time.sleep(5), {"input": "none"})[1])
        if self.args.view == "gui-v2":
            self.settle_tail()
        else:
            self.scenario("jump-start", lambda: self.jump(False))
            self.scenario("jump-end", lambda: self.jump(True))
        self.scenario("wheel-up", lambda: self.wheel(1))
        self.scenario("wheel-down", lambda: self.wheel(-1))
        if self.args.view == "tui":
            self.jump(True)
        self.scenario("thumb-drag", self.drag)
        if self.args.view == "gui-v2":
            # Jump from the manually detached viewport left by the drag.
            self.scenario("jump-start", lambda: self.jump(False))
            self.scenario("jump-end", lambda: self.jump(True))
        if self.args.view == "gui-v2":
            try:
                self.jump(False, "activity" if self.split else self.lane)
            except SkipScenario:
                pass
        self.scenario("hover-sweep", self.hover)
        if self.split:
            # The actual origin depends on host chrome. Wake the Activity
            # pointer observer before calculating any native click coordinate.
            self.window.move(self.wheel_point("activity"))
            time.sleep(0.18)
        opened = {}
        actions = (("expand", "bash"), ("expand", "code"), ("collapse", "code"), ("collapse", "bash"))
        for verb, tool in actions:
            try:
                target = self.seek_disclosure(tool, verb == "expand", opened.get(tool))
            except SkipScenario as error:
                self.scenario(f"{verb}-{tool}", skip=str(error))
            else:
                self.scenario(f"{verb}-{tool}", lambda: self.disclosure(*target))
                if verb == "expand" and self.scenarios[-1]["status"] == "ok":
                    opened[tool] = target[2]
                    if self.split and target[2] is not None:
                        self.scenario(f"scroll-expanded-{tool}", lambda: self.scroll_expanded(target[2]))
        self.scenario("streaming", self.stream)
        labels = guest_labels(self.args.distro, self.args.runtime, self.terminal)
        identity = json.loads(labels.get("herdr.pi", "{}"))
        if identity.get("session") != self.identity["session"]:
            raise RuntimeError("Benchmark pane session changed unexpectedly")


def run(args):
    args.app, args.output = args.app.resolve(), args.output.resolve()
    app = BenchmarkApp(args.app, args.output, Path(args.runtime).name)
    configure(app.profile, args.runtime, args.distro, "light")
    shutil.copytree(args.output / "stage/mods/stereo-view", app.profile / "mods/stereo-view")
    try:
        app.start()
        pane, terminal = app.open_session(f"{args.runtime}/work", args.pi)
        scope = (args.distro, args.runtime, terminal)
        labels = await_labels(*scope, lambda label: bool(label.get("herdr.stereo.bridge"))
                              and json.loads(label.get("herdr.pi") or "{}").get("startup") == "started")
        if args.view == "gui-v2":
            labels = activate_gui(args, app, pane, terminal)
        driver = Driver(args, app, pane, terminal, labels)
        time.sleep(2)
        driver.run()
        app.do("space.close", confirmed=True)
    finally:
        if app.process is not None and app.process.poll() is None:
            try:
                app.close()
            finally:
                if app.process.poll() is None:
                    app.process.terminate()
                    app.process.wait(timeout=12)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("runtime")
    parser.add_argument("pi")
    parser.add_argument("distro")
    parser.add_argument("--view", choices=("gui-v2", "tui"), required=True)
    parser.add_argument("--revision", choices=("tip", "before-2170", "tui"), required=True)
    parser.add_argument("--fixture", choices=("synthetic", "real"), required=True)
    args = parser.parse_args()
    if (args.view == "tui") != (args.revision == "tui"):
        parser.error("--view tui and --revision tui must be selected together")
    if os.name != "nt":
        parser.error("Use native Windows Python from the benchmark desktop")
    run(args)


if __name__ == "__main__":
    main()
