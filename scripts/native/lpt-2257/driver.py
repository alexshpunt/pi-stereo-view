"""LPT-2257 native driver: the checks the slice harnesses do not cover, in a fresh isolated Herdr App per case.

Runs as Windows Python from WSL (see run.sh). Every case owns a fresh App profile (HERDR_APP_HOME, HC_SESSION) and the run's own
Core. Input goes only to the window of the process this script started. Terminals are synthetic; only their synthetic output
tails are recorded.

Scenarios (one case per theme x size, in this order; sizes are wide = Activity 520 DIP, 280 = Activity 280 DIP, hidden = Activity hidden):
  kinds   a local, an SSH Bash and a PowerShell terminal together; the SSH terminal's popup (scrollback, input, Stop) and the
          PowerShell terminal's popup (input, Stop); remote processes end with Stop
  flood   two terminals print as fast as they can: the view stays alive, the hub's rate and the memory stay bounded, popup follow,
          scroll, Jump to latest, Esc and Stop work under load
  keys    keyboard and focus: Tab to the dock header, Space and Enter toggle, Tab to an item, Enter opens, Tab stays inside the
          popup, Esc returns the focus to the item
  switch  the pane view GUI v2 -> TUI -> GUI v2 (wide only), and the popup of one terminal after another
  tui     (once per theme, own cases) the TUI box of Agent IDE in a TUI pane: Agent IDE from before the GUI work and Agent IDE now
"""

import argparse
import base64
from ctypes import wintypes
from datetime import datetime, timezone, timedelta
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
parser.add_argument("--scripts", required=True, help="WSL path of scripts/native/lpt-2257")
parser.add_argument("--scenarios", default="kinds,flood,keys,switch,tui")
parser.add_argument("--themes", default="paper,ink")
parser.add_argument("--sizes", default="wide,280,hidden")
parser.add_argument("--esc-cycles", type=int, default=18, help="open/Esc cycles per case of the esc scenario")
parser.add_argument("--ssh-cwd", required=True, help="ssh://staging/... directory of the SSH Bash terminal")
parser.add_argument("--win-cwd", required=True, help="ssh://<windows host>/C:/... directory of the PowerShell terminal")
parser.add_argument("--ide", required=True, help="the Agent IDE checkout under test")
parser.add_argument("--ide-base", default="", help="an Agent IDE checkout from before the GUI work (tui scenario)")
parser.add_argument("--paste", required=True)
args = parser.parse_args()

sys.path.insert(0, str(Path(args.repo) / "test" / "gui-v2-native"))
import capture  # noqa: E402  (the GUI v2 regression runner's App and window helpers)

THEMES = {"paper": "light", "ink": "dark"}
SCALE = capture.DPI / 96
CHROME_TOP = 100         # native pixels of the system title bar and the tab strip above the pane (1494 - 1394)
PANE_HEIGHT = 1394       # native pixels of the pane: 929.3 DIP at 150%
FRAME = (1920, 1494)
DIVIDER_DIP = 8
WSL = Path(os.environ["WINDIR"]) / "System32" / "wsl.exe"
POWERSHELL = Path(os.environ["WINDIR"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
WIN_HOST = args.win_cwd.split("/")[2]
assert_log: list[dict[str, Any]] = []

# Synthetic commands. The markers (LPT2257SSH, LPT2257PS, LPT2257LOCAL) let the harness find a process that outlived its terminal.
LOCAL_CMD = ('echo "> preview@1.2.0 dev"; echo "> vite --host 127.0.0.1"; i=0; '
             'while true; do i=$((i+1)); echo "HMR App.tsx update $i  [vite] # LPT2257LOCAL"; sleep 1; done')
SSH_CMD = ('echo "-- Logs begin at 20:30:00 UTC --"; for n in $(seq 1 1500); do echo "Job $n done  worker[418] ✓ 漢字"; done; '
           'i=0; while true; do i=$((i+1)); echo "Job $((1500+i)) queued  worker[418] # LPT2257SSH"; sleep 1; done')
PS_CMD = ('1..300 | ForEach-Object { "INFO  #$_ heartbeat" }; while ($true) { $line = Read-Host "ps"; "got:$line  # LPT2257PS" }')
FLOOD_LOCAL = 'i=0; while true; do i=$((i+1)); echo "flood line $i ✓ the quick brown fox jumps over the lazy dog 0123456789 # LPT2257FLOODL"; done'
FLOOD_SSH = "yes 'ssh flood line ✓ the quick brown fox jumps over the lazy dog 0123456789 # LPT2257FLOODS'"


def wsl(*command: str, stdin: str | None = None, timeout: int = 20) -> str:
    result = subprocess.run([str(WSL), "-d", args.distro, "--exec", *command], input=stdin, capture_output=True, text=True,
                            encoding="utf-8", errors="replace", timeout=timeout, creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        raise RuntimeError(f"wsl {command[:2]}: {result.stderr.strip()[:300]}")
    return result.stdout


def write_wsl(path: str, text: str) -> None:
    wsl("sh", "-c", 'cat > "$1.tmp" && mv "$1.tmp" "$1"', "sh", path, stdin=text)


def powershell(command: str, timeout: int = 15) -> str:
    return subprocess.run([str(POWERSHELL), "-NoProfile", "-NonInteractive", "-Command", command], check=True, capture_output=True,
                          text=True, encoding="utf-8", timeout=timeout, creationflags=subprocess.CREATE_NO_WINDOW).stdout


def windows_host_processes(marker: str) -> int:
    """How many processes on the Windows host (over SSH) have `marker` in their command line, not counting this query itself."""
    script = (f"$m = '{marker[:-1]}[{marker[-1]}]'; "
              "@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match $m }).Count")
    encoded = base64.b64encode(script.encode("utf-16-le")).decode()
    out = wsl("ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", WIN_HOST, f"powershell -NoProfile -EncodedCommand {encoded}", timeout=60)
    return int(out.strip().splitlines()[-1])


def linux_processes(marker: str) -> int:
    """Processes of this machine with `marker` in their command line (the pattern is bracketed so pgrep never matches itself)."""
    try:
        out = wsl("pgrep", "-fc", f"{marker[:-1]}[{marker[-1]}]")
    except RuntimeError:
        return 0
    return int(out.strip() or 0)


def lingering(markers: list[str], wait: float = 25) -> list[str]:
    """The processes of this machine that still carry one of the markers after `wait` seconds at most (their ps lines)."""
    pattern = "|".join(f"{m[:-1]}[{m[-1]}]" for m in markers)
    deadline = time.monotonic() + wait
    while True:
        out = wsl("sh", "-c", 'ps -eo pid,ppid,etimes,args | grep -E "$1" | cut -c1-200 || true', "sh", pattern).strip()
        lines = [line for line in out.splitlines() if line.strip()]
        if not lines or time.monotonic() >= deadline:
            return lines
        time.sleep(2)


def check(name: str, ok: bool | None, detail: object = None) -> None:
    """ok True = PASS, False = FAIL, None = SKIP (the thing under test is not available)."""
    state = "SKIP" if ok is None else "PASS" if ok else "FAIL"
    assert_log.append({"check": name, "result": state, **({"detail": detail} if detail is not None else {})})
    print(f"{state} {name}" + (f" {json.dumps(detail)[:300]}" if detail is not None else ""), flush=True)


class Case:
    def __init__(self, theme: str, size: str, scenario: str):
        self.theme, self.size, self.scenario = theme, size, scenario
        self.prefix = f"{theme}-{size}"                 # frames: <prefix>-<label>.png
        self.name = f"{theme}-{size}-{scenario}"         # the case's own directory, session and probe log
        # "hidden" is the Activity pane closed (the dock then sits above the composer in Chat); its width is the remembered one.
        self.width = capture.SIZES.get(size, capture.SIZES["wide"])
        self.activity_open = size != "hidden"
        self.dir = args.output / self.name
        self.shots = args.output / "native"
        self.crops = args.output / "crops"
        for directory in (self.shots, self.crops):
            directory.mkdir(exist_ok=True)
        self.app = capture.NativeApp(args.app, self.dir, Path(args.runtime).name)
        self.pane = self.terminal = ""
        self.probe_log = f"{args.guest_output}/{self.name}-hub.jsonl"
        self.probe_pid: int | None = None
        self.session = f"{args.runtime}/sessions/{self.name}.jsonl"
        self.mark = 0
        self.requests0 = 0
        self.triggers = 0
        self.ids: dict[str, str] = {}

    # --- App lifecycle ---------------------------------------------------------------------------------------------
    def open_session(self) -> None:
        wsl("sh", "-c", 'mkdir -p "$1/sessions" && cp "$2" "$3"', "sh", args.runtime, f"{args.runtime}/seed.jsonl", self.session)
        self.app.do("space.new", name="Terminal dock", tab="Dock", machine="", folder=f"{args.runtime}/work/preview",
                    argv=[args.pi, "--session", self.session, "--model", "lpt2254/scripted"])
        deadline = time.monotonic() + capture.STARTUP_SECONDS
        while time.monotonic() < deadline:
            world = self.app.call("ls")
            terminals = [term for space in world["spaces"] if space["name"] == "Terminal dock"
                         for tab in space["tabs"] for term in tab["terminals"]]
            if len(terminals) == 1:
                self.pane, self.terminal = terminals[0]["pane"], terminals[0]["terminal"]
                return
            time.sleep(0.2)
        raise RuntimeError("The Pi terminal did not open.")

    def labels(self) -> dict[str, str]:
        return capture.guest_labels(args.distro, args.runtime, self.terminal)

    def start_fresh(self, gui: bool = True) -> None:
        capture.configure(self.app.profile, args.runtime, args.distro, THEMES[self.theme])
        shutil.copytree(args.output / "stage/mods/stereo-view", self.app.profile / "mods/stereo-view")
        self.app.start()
        self.open_session()
        if not gui:
            return
        capture.await_labels(args.distro, args.runtime, self.terminal, lambda labels: bool(labels.get("herdr.stereo.bridge")))
        self.app.close()
        shared = self.app.profile / "shared.json"
        data = json.loads(shared.read_text(encoding="utf-8"))
        data[f"stereo-view.rpc-split.v1:{self.pane}"] = json.dumps({"open": self.activity_open, "lastActivityWidth": self.width})
        capture.json_file(shared, data)
        self.start_app_gui_v2()

    def await_labels(self, predicate: Callable[[dict[str, str]], bool], what: str, timeout: float = 60) -> dict[str, str]:
        """Like capture.await_labels, but a slow `hc get` (WSL start-up) is retried instead of failing the case."""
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

    def start_app_gui_v2(self, restart: bool = False) -> None:
        self.mark = time.time_ns() // 1_000_000
        self.app.start()
        if not restart:
            self.await_labels(capture.gui_available, "the managed Pi to report GUI v2 capability")
        if self.await_labels(lambda _: True, "the pane labels", 30).get("herdr.view") != "gui-v2":
            self.app.do("pane.view", pane=self.pane, view="gui-v2")
        self.await_labels(lambda l: l.get("herdr.view") == "gui-v2" and bool(l.get("herdr.rpc")), "the GUI v2 view and its RPC socket")
        self.wait_probe(lambda p: bool(p.get("ready") and p.get("activity")), "the GUI v2 view to report ready", 60)

    # --- the view's own report (staged probe in app.log) -----------------------------------------------------------
    def probe(self) -> dict[str, Any]:
        log = self.dir / "app.log"
        if not log.exists():
            return {}
        data = log.read_bytes()[-400_000:]
        for line in reversed(data.splitlines()):
            _, sep, payload = line.partition(b"stereo-native-dock ")
            if sep and payload.endswith(b"}"):
                try:
                    value = json.loads(payload)
                except json.JSONDecodeError:
                    continue
                return value if value["at"] >= self.mark else {}
        return {}

    def probe_times(self, since_ms: int) -> list[int]:
        """The `at` of every view probe line since `since_ms`: one line per 200 ms while the view's tick runs."""
        log = self.dir / "app.log"
        times = []
        for line in log.read_bytes()[-3_000_000:].splitlines():
            _, sep, payload = line.partition(b"stereo-native-dock ")
            if sep and payload.endswith(b"}"):
                match = re.search(rb'"at":(\d+)', payload)
                if match and int(match.group(1)) >= since_ms:
                    times.append(int(match.group(1)))
        return times

    def wait_probe(self, predicate: Callable[[dict[str, Any]], bool], what: str, timeout: float = 30) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        value: dict[str, Any] = {}
        while time.monotonic() < deadline:
            value = self.probe()
            if value and predicate(value):
                return value
            time.sleep(0.2)
        raise RuntimeError(f"Timed out waiting for {what}; last probe: {json.dumps(value)[:500]}")

    # --- the hub's truth, through a second read-only view in WSL -----------------------------------------------------
    def start_hub_probe(self) -> None:
        socket = json.loads(self.await_labels(lambda l: bool(l.get("herdr.rpc")), "the RPC socket label", 30)["herdr.rpc"])["socket"]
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

    def hub_items(self) -> dict[str, dict[str, Any]]:
        items: dict[str, dict[str, Any]] = {}
        for record in self.hub_records():
            if record["type"] == "terminal.snapshot":
                items = {item["id"]: item for item in record["items"]}
            elif record["type"] == "terminal.changed":
                items[record["item"]["id"]] = record["item"]
            elif record["type"] == "terminal.removed":
                items.pop(record["id"], None)
        return items

    def wait_hub(self, predicate: Callable[[dict[str, dict[str, Any]]], bool], what: str, timeout: float = 30) -> dict[str, dict[str, Any]]:
        deadline = time.monotonic() + timeout
        items: dict[str, dict[str, Any]] = {}
        while time.monotonic() < deadline:
            items = self.hub_items()
            if predicate(items):
                return items
            time.sleep(0.4)
        records = self.hub_records()
        raise RuntimeError(f"Timed out waiting for {what}; hub items: {json.dumps(list(items.values()))[:500]}; "
                           f"hub records: {len(records)} {[r.get('type') for r in records[-6:]]}; model requests: {self.requests()}")

    # --- pictures -------------------------------------------------------------------------------------------------
    def shot(self, label: str, full: bool | None = None) -> Path:
        """A native frame (1920x1494) and its 1:1 crop: the Activity column (width + divider, right edge) or, with `full` (default:
        when Activity is hidden), the whole pane."""
        full = (not self.activity_open) if full is None else full
        target = self.shots / f"{self.prefix}-{label}.png"
        self.app.shot(target)
        size = tuple(int(v) for v in wsl("identify", "-format", "%w %h", f"{args.guest_output}/native/{target.name}").split())
        if size != FRAME:
            raise RuntimeError(f"Unexpected native frame size for {target.name}: {size}")
        width = FRAME[0] if full else round((self.width + DIVIDER_DIP) * SCALE)
        wsl("convert", f"{args.guest_output}/native/{target.name}", "-crop", f"{width}x{PANE_HEIGHT}+{FRAME[0] - width}+{CHROME_TOP}", "+repage",
            f"{args.guest_output}/crops/{target.name}")
        return self.crops / target.name

    # --- input: posted to this App's own window; found by the accessibility names of its controls -----------------------
    def uia(self, pattern: str) -> list[dict[str, Any]]:
        """Visible controls of this case's App window whose accessible name matches a -like pattern, in client pixels."""
        window = self.app.window
        command = f"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -AssemblyName WindowsBase
$root = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]{window.hwnd})
if ($root.Current.ProcessId -ne {window.pid}) {{ exit 2 }}
$condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, {window.pid})
$found = foreach ($node in $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)) {{
    $e = $node.Current
    $b = $e.BoundingRectangle
    if ($e.IsOffscreen -or $b.IsEmpty -or $e.Name -notlike '{pattern}') {{ continue }}
    [pscustomobject]@{{ name = $e.Name; left = [int]$b.Left; top = [int]$b.Top; width = [int]$b.Width; height = [int]$b.Height; focus = $e.HasKeyboardFocus }}
}}
ConvertTo-Json -Compress -InputObject @($found)
"""
        rows = json.loads(powershell(command, 25) or "[]")
        origin = capture.wintypes.POINT(0, 0)
        window.user.ClientToScreen(window.hwnd, capture.ctypes.byref(origin))
        return [{**row, "left": row["left"] - origin.x, "top": row["top"] - origin.y,
                 "x": row["left"] - origin.x + row["width"] // 2, "y": row["top"] - origin.y + row["height"] // 2} for row in rows]

    def uia_focused(self) -> str:
        """The accessible name of the control that has the keyboard focus (empty when none is reported)."""
        window = self.app.window
        command = f"""
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$focus = [Windows.Automation.AutomationElement]::FocusedElement
if ($focus -and $focus.Current.ProcessId -eq {window.pid}) {{ $focus.Current.Name }}
"""
        return powershell(command, 25).strip()

    def click_named(self, pattern: str, what: str) -> dict[str, Any]:
        found = self.uia(pattern)
        for _ in range(6):   # the accessibility tree is rebuilt with the view: look again before giving up
            if found:
                break
            time.sleep(1.0)
            found = self.uia(pattern)
        if not found:
            raise RuntimeError(f"No visible control named like {pattern!r} ({what})")
        self.app.window.click((found[0]["x"], found[0]["y"]))
        time.sleep(0.4)
        return found[0]

    def client_width(self) -> int:
        rect = capture.wintypes.RECT()
        self.app.window.user.GetClientRect(self.app.window.hwnd, capture.ctypes.byref(rect))
        return rect.right

    # --- state of the run ----------------------------------------------------------------------------------------
    def requests(self) -> int:
        return len([line for line in wsl("cat", f"{args.runtime}/requests.log").splitlines() if line.strip()])

    def settle_agent(self) -> None:
        """Let the agent's closing turn of every request so far finish (two model requests per scripted tool call)."""
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline and self.requests() - self.requests0 < 2 * self.triggers:
            time.sleep(0.3)
        time.sleep(1.5)

    def trigger(self, tool: str, arguments: dict[str, Any], seen: Callable[[], bool], what: str, timeout: float = 25, attempts: int = 3) -> None:
        """Place one scripted tool request. A request sent while the previous turn still runs can be lost: send it again
        (`attempts` 1 for a request that logs on to the Windows host: a failed logon is never repeated in a loop)."""
        path = f"{args.runtime}/agent/lpt2254-trigger-{self.name}.json"
        for attempt in range(attempts):
            write_wsl(path, json.dumps({"tool": tool, "arguments": arguments}))
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                if seen():
                    self.triggers += 1
                    return
                time.sleep(0.4)
            if attempt == attempts - 1:
                raise RuntimeError(f"Timed out waiting for {what}")

    def launch(self, name: str, command: str, where: str = "local") -> str:
        """Start one background terminal through the scripted agent and return its id. `where`: local, ssh or windows."""
        tool, arguments = "bash", {"command": command, "background": True, "name": name}
        if where == "ssh":
            arguments["cwd"] = args.ssh_cwd
        elif where == "windows":
            tool, arguments["cwd"] = "remote_powershell", args.win_cwd
        listed = lambda: any(i.get("name") == name and i.get("status") == "running" and len(i.get("tail") or []) >= 1
                             for i in self.hub_items().values())
        self.trigger(tool, arguments, listed, f"the hub to list {name}", 45 if where != "local" else 25, 1 if where == "windows" else 3)
        self.ids[name] = next(i["id"] for i in self.hub_items().values() if i.get("name") == name)
        self.settle_agent()
        return self.ids[name]

    TREE = r'''
b=$(pgrep -f "rpc-pane-runtime.ts broker .*/pane-recovery/$1-" | head -1)
[ -n "$b" ] || exit 0
all="$b"; frontier="$b"
while [ -n "$frontier" ]; do
  next=""; for p in $frontier; do next="$next $(pgrep -P $p)"; done
  frontier=$(echo $next); all="$all $frontier"
done
'''

    def kill_pi(self) -> None:
        """End this case's Pi, its broker and everything they started (the hub's terminals included): the next case reuses the
        trigger file name, and a leftover Pi would take the request or keep a flood running. Closing the App's window does not end
        a pane's Pi: the Core keeps it. The tree is found from the broker, whose command line names the pane's terminal id; Pi's
        own command line is just `pi`."""
        try:
            wsl("sh", "-c", self.TREE + '\nkill -9 $all 2>/dev/null; true', "sh", self.terminal, timeout=30)
        except (RuntimeError, subprocess.TimeoutExpired):
            pass  # nothing left to kill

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

    def fail(self, error: Exception) -> None:
        check(f"[{self.name}] case completed", False, str(error)[:700])
        try:
            self.shot("failure")
        except Exception:
            pass
        try:  # which of this run's processes are alive (Pi, brokers, terminals), for the post-mortem
            listing = wsl("sh", "-c", 'ps -eo pid,etimes,args | grep -F -- "$1" | grep -v grep | cut -c1-260', "sh", Path(args.runtime).name)
            (self.dir / "processes-at-failure.txt").write_text(listing, encoding="utf-8")
        except Exception:
            pass


# --- the view's reports -----------------------------------------------------------------------------------------------
def occupant(probe: dict[str, Any], ident: str = "terminals") -> dict[str, Any]:
    dock = probe.get("dock")
    if not isinstance(dock, dict):
        return {}
    return next((o for o in dock.get("occupants", []) if o.get("id") == ident), {})


def running_names(probe: dict[str, Any]) -> list[str]:
    items = (probe.get("terminals") or {}).get("items", [])
    return sorted(i["name"] for i in items if i.get("status") in ("running", "stopping") and i.get("background"))


def dock_count(probe: dict[str, Any]) -> int | None:
    state = occupant(probe)
    return state.get("count") if state.get("visible") else 0


def dock_is(count: int, mode: str | None = None) -> Callable[[dict[str, Any]], bool]:
    def predicate(probe: dict[str, Any]) -> bool:
        state = occupant(probe)
        return state.get("visible") is True and state.get("count") == count and (mode is None or state.get("mode") == mode)
    return predicate


# --- keys and the popup ---------------------------------------------------------------------------------------------------
VK = {"enter": 0x0D, "escape": 0x1B, "tab": 0x09, "space": 0x20}
POPUP_DIP = (720, 548)     # the popup's size in a window this big


def post_key(case: Case, vk: int) -> None:
    """A key press posted to the HWND of the App this run started (never to another window)."""
    window = case.app.window
    scan = window.user.MapVirtualKeyW(vk, 0)
    for message, flags in ((0x0100, 0x00000001), (0x0101, 0xC0000001)):   # WM_KEYDOWN, WM_KEYUP
        if window.owner(window.hwnd) != window.pid:
            raise RuntimeError("Refusing input: test window ownership changed.")
        window.user.PostMessageW(window.hwnd, message, vk, flags | (scan << 16))
        time.sleep(0.03)
    time.sleep(0.25)


def type_text(case: Case, text: str) -> None:
    """Characters posted to the App's own window as WM_CHAR."""
    window = case.app.window
    for char in text:
        if window.owner(window.hwnd) != window.pid:
            raise RuntimeError("Refusing input: test window ownership changed.")
        window.user.PostMessageW(window.hwnd, 0x0102, ord(char), 1)
        time.sleep(0.03)
    time.sleep(0.2)


def popup_probe(case: Case) -> dict[str, Any]:
    log = case.dir / "app.log"
    if not log.exists():
        return {}
    for line in reversed(log.read_bytes()[-600_000:].splitlines()):
        _, sep, payload = line.partition(b"stereo-native-popup ")
        if sep and payload.endswith(b"}"):
            try:
                value = json.loads(payload)
            except json.JSONDecodeError:
                continue
            return value if value["at"] >= case.mark else {}
    return {}


def wait_popup(case: Case, predicate: Callable[[dict[str, Any]], bool], what: str, timeout: float = 20) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    value: dict[str, Any] = {}
    while time.monotonic() < deadline:
        value = popup_probe(case)
        if value and predicate(value):
            return value
        time.sleep(0.2)
    raise RuntimeError(f"Timed out waiting for {what}; last popup probe: {json.dumps(value)[:600]}")


def popup_closed(_: Case | None = None) -> Callable[[dict[str, Any]], bool]:
    return lambda p: p.get("open") is False


def esc_close(case: Case) -> None:
    """One Esc closes the popup, as a user presses it. No repeat: a popup that stays open fails the scenario."""
    post_key(case, VK["escape"])
    wait_popup(case, popup_closed(), "the single Esc to close the popup", 10)


# The App's dialog is not in the UI Automation tree of the window, so the popup's controls are located from its geometry (see the
# LPT-2254 harness): it is centred in the client area at 720 x 548 DIP; (edge, dx, dy) in native pixels.
POPUP_POINTS = {
    "close": ("tr", -41, 40), "input": ("bl", 500, -40), "send": ("br", -56, -40),
    "jump": ("bl", 90, -94), "copy": ("br", -202, -94), "stop": ("br", -64, -94),
    "cancel": ("br", -228, -94), "confirm_stop": ("br", -102, -94),
}


def popup_rect(case: Case) -> tuple[int, int, int, int]:
    window = case.app.window
    rect = capture.wintypes.RECT()
    window.user.GetClientRect(window.hwnd, capture.ctypes.byref(rect))
    width, height = round(POPUP_DIP[0] * SCALE), round(POPUP_DIP[1] * SCALE)
    left, top = (rect.right - width) // 2, (rect.bottom - height) // 2
    return left, top, left + width, top + height


def popup_click(case: Case, name: str) -> None:
    left, top, right, bottom = popup_rect(case)
    edge, dx, dy = POPUP_POINTS[name]
    case.app.window.click((left + dx if edge[1] == "l" else right + dx, top + dy if edge[0] == "t" else bottom + dy))
    time.sleep(0.4)


def popup_shot(case: Case, label: str) -> None:
    """The whole window, and the popup with a margin around it, at 1:1 native pixels (<prefix>-<label>-popup.png)."""
    case.shot(label, full=True)
    left, top, right, bottom = popup_rect(case)
    margin = round(10 * SCALE)
    wsl("convert", f"{args.guest_output}/native/{case.prefix}-{label}.png", "-crop", f"{right - left + 2 * margin}x{bottom - top + 2 * margin}+{left - margin}+{top - margin}", "+repage",
        f"{args.guest_output}/crops/{case.prefix}-{label}-popup.png")


def open_popup(case: Case, name: str, rows: int = 20, timeout: float = 30) -> dict[str, Any]:
    case.click_named(f"Open * {name}", f"the dock item {name}")
    return wait_popup(case, lambda p: p.get("open") and p.get("loaded") and p.get("rows", 0) > rows, f"the popup of {name} to load", timeout)


def stop_in_popup(case: Case, name: str, shot_label: str | None = None) -> None:
    """Stop with the confirmation, from an open popup; the output stays."""
    popup_click(case, "stop")
    wait_popup(case, lambda p: p.get("confirming") is True, "the Stop confirmation", 10)
    if shot_label:
        time.sleep(0.5)
        popup_shot(case, f"{shot_label}-confirm")
    popup_click(case, "confirm_stop")
    case.wait_hub(lambda found: found[case.ids[name]]["status"] in ("stopped", "completed", "failed"), f"{name} to stop", 40)


# --- kinds ------------------------------------------------------------------------------------------------------------------
def run_kinds(theme: str, size: str) -> None:
    case = Case(theme, size, "kinds")
    name = case.name
    try:
        case.start_fresh()
        case.start_hub_probe()
        case.wait_probe(lambda p: p.get("rows", 0) >= 12, "seeded history rows (12 tool rows)", 60)
        case.requests0 = case.requests()
        local = case.launch("dev-server", LOCAL_CMD)
        ssh_id = case.launch("worker-logs", SSH_CMD, "ssh")
        ps_id = case.launch("preview-log", PS_CMD, "windows")
        items = case.hub_items()
        kinds = {n: items[i] for n, i in (("dev-server", local), ("worker-logs", ssh_id), ("preview-log", ps_id))}
        check(f"[{name}] three kinds are listed: local Bash, SSH Bash, PowerShell over SSH",
              [kinds[n].get("family") for n in kinds] == ["posix", "posix", "powershell"]
              and kinds["dev-server"]["cwd"].endswith("/work/preview") and kinds["worker-logs"]["cwd"].startswith("ssh://staging/")
              and kinds["preview-log"]["cwd"].startswith("ssh://") and all(k["background"] is True and k["status"] == "running" for k in kinds.values()),
              {n: {k: v.get(k) for k in ("family", "shell", "cwd", "status")} for n, v in kinds.items()})
        time.sleep(3)
        probe = case.wait_probe(dock_is(3), "the dock to count three terminals", 25)
        check(f"[{name}] the view's store and the dock hold the three kinds in start order",
              running_names(probe) == sorted(["dev-server", "worker-logs", "preview-log"]) and occupant(probe).get("count") == 3, {"dockHeight": probe.get("dockHeight")})
        case.shot("kinds-3")
        check(f"[{name}] three launches cost exactly their scripted model turns", case.requests() - case.requests0 == 6, {"requests": case.requests() - case.requests0})

        # The SSH terminal's popup (mockup preset 2): scrollback of the remote log, follow, Jump to latest, input, Stop.
        first = open_popup(case, "worker-logs", 50)
        check(f"[{name}] a click on the SSH terminal opens its popup, following, running, input enabled",
              first["status"] == "Running" and first["following"] and first["canInput"] and first["canStop"], {k: first.get(k) for k in ("status", "following", "rows")})
        time.sleep(1.2)
        popup_shot(case, "popup-follow")
        left, top, right, bottom = popup_rect(case)
        centre = ((left + right) // 2, (top + bottom) // 2)
        for _ in range(12):
            case.app.window.wheel_to_top(centre)
            time.sleep(0.25)
        scrolled = wait_popup(case, lambda p: p.get("following") is False and p.get("rows", 0) > 1200, "the remote log to load while scrolling up", 40)
        check(f"[{name}] scrolling up stops following and pages in the remote output", scrolled["following"] is False and scrolled["rows"] > 1200,
              {"rows": scrolled["rows"], "olderCursor": scrolled.get("olderCursor")})
        popup_shot(case, "popup-scrolled")
        popup_click(case, "jump")
        wait_popup(case, lambda p: p.get("following") is True, "Jump to latest to follow again", 10)
        popup_click(case, "input")
        type_text(case, "echo-from-popup")
        post_key(case, VK["enter"])
        deadline = time.monotonic() + 10
        echoed = False
        while time.monotonic() < deadline and not echoed:
            echoed = any("echo-from-popup" in line for line in case.hub_items()[ssh_id].get("tail") or [])
            time.sleep(0.4)
        check(f"[{name}] typed input and Enter reach the remote terminal", echoed)
        stop_in_popup(case, "worker-logs", "popup")
        stopped = wait_popup(case, lambda p: p.get("canStop") is False and p.get("rows", 0) > 50, "the stopped state", 20)
        time.sleep(1.0)
        popup_shot(case, "popup-stopped")
        check(f"[{name}] a confirmed Stop ends the SSH terminal, the output stays, no model request",
              stopped["canInput"] is False and case.hub_items()[ssh_id]["status"] == "stopped" and case.requests() - case.requests0 == 6,
              {"status": stopped["status"], "rows": stopped["rows"], "hub": case.hub_items()[ssh_id]["status"]})
        post_key(case, VK["escape"])
        wait_popup(case, popup_closed(), "Esc to close the stopped popup", 10)
        gone = linux_processes("LPT2257SSH")
        check(f"[{name}] the remote Bash process of the stopped SSH terminal is gone", gone == 0, {"left": gone})

        # The PowerShell terminal: popup, input read by the remote Read-Host, Stop.
        open_popup(case, "preview-log", 50, 45)
        time.sleep(1.0)
        popup_shot(case, "ps-popup-follow")
        popup_click(case, "input")
        type_text(case, "ps-input")
        post_key(case, VK["enter"])
        deadline = time.monotonic() + 15
        echoed = False
        while time.monotonic() < deadline and not echoed:
            echoed = any("got:ps-input" in line for line in case.hub_items()[ps_id].get("tail") or [])
            time.sleep(0.5)
        check(f"[{name}] typed input and Enter reach the PowerShell terminal (the remote script answers got:ps-input)", echoed,
              {"tail": (case.hub_items()[ps_id].get("tail") or [])[-3:]})
        stop_in_popup(case, "preview-log", "ps-popup")
        time.sleep(1.0)
        popup_shot(case, "ps-popup-stopped")
        check(f"[{name}] a confirmed Stop ends the PowerShell terminal", case.hub_items()[ps_id]["status"] == "stopped", {"hub": case.hub_items()[ps_id]["status"]})
        post_key(case, VK["escape"])
        wait_popup(case, popup_closed(), "Esc to close the PowerShell popup", 10)
        alive = windows_host_processes("LPT2257PS")
        check(f"[{name}] the remote PowerShell process of the stopped terminal is gone", alive == 0, {"left": alive})
        probe = case.wait_probe(dock_is(1), "the dock to keep only the local terminal", 20)
        check(f"[{name}] the dock keeps only the running local terminal", running_names(probe) == ["dev-server"], {"names": running_names(probe)})
        case.shot("kinds-after-stop")
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:
        case.fail(error)
    finally:
        case.close()
    time.sleep(2)
    try:
        left = lingering(["LPT2257LOCAL", "LPT2257SSH"])
        check(f"[{name}] no terminal process outlives the case (Pi's shutdown ends the local one, within 25 s)", not left, {"left": left})
    except Exception as error:
        check(f"[{name}] no terminal process outlives the case", False, str(error)[:200])


# --- flood ----------------------------------------------------------------------------------------------------------------
def app_memory_mb(case: Case) -> float:
    return int(powershell(f"(Get-Process -Id {case.app.process.pid}).WorkingSet64").strip()) / 1e6


def pi_memory_mb(case: Case) -> float:
    # Pi and the broker that serve the view: the broker's process tree without the shells of the terminals.
    listing = wsl("sh", "-c", Case.TREE + '\nfor p in $all; do ps -o rss=,args= -p $p; done | grep -v -E "LPT2257|sh -c|defunct" || true', "sh", case.terminal)
    return sum(int(line.split(None, 1)[0]) for line in listing.splitlines() if line.strip()) / 1024


def run_flood(theme: str, size: str) -> None:
    case = Case(theme, size, "flood")
    name = case.name
    try:
        case.start_fresh()
        case.start_hub_probe()
        case.wait_probe(lambda p: p.get("rows", 0) >= 12, "seeded history rows (12 tool rows)", 60)
        case.requests0 = case.requests()
        fl = case.launch("flood-local", FLOOD_LOCAL)
        fs = case.launch("flood-ssh", FLOOD_SSH, "ssh")
        time.sleep(3)
        case.wait_probe(dock_is(2), "the dock to count the two flooding terminals", 25)
        app0, pi0 = app_memory_mb(case), pi_memory_mb(case)
        window_start = int(time.time() * 1000)
        records0 = len(case.hub_records())
        time.sleep(5)
        case.shot("flood")
        # The view stays alive: its tick keeps reporting and a click on the header is answered within a few seconds.
        started = time.monotonic()
        case.click_named("Agent IDE Processes, *", "the dock header")
        collapsed = case.wait_probe(lambda p: occupant(p).get("open") is False, "the dock to collapse under load", 8)
        answered = time.monotonic() - started
        case.click_named("Agent IDE Processes, *", "the dock header")
        case.wait_probe(lambda p: occupant(p).get("open") is True, "the dock to expand under load", 8)
        check(f"[{name}] under flood the dock header still answers within 8 s (collapse and expand)", collapsed is not None and answered < 8, {"seconds": round(answered, 1)})
        popup_window_start = int(time.time() * 1000)
        open_popup(case, "flood-local", 50, 45)
        time.sleep(2)
        r1 = popup_probe(case)
        time.sleep(2)
        r2 = popup_probe(case)
        check(f"[{name}] the popup follows the flood: rows grow, following stays on", r2.get("following") is True and r2.get("rows", 0) > r1.get("rows", 0),
              {"rows": [r1.get("rows"), r2.get("rows")]})
        popup_shot(case, "flood-popup")
        left, top, right, bottom = popup_rect(case)
        centre = ((left + right) // 2, (top + bottom) // 2)
        for _ in range(8):
            case.app.window.wheel_to_top(centre)
            time.sleep(0.25)
        up = wait_popup(case, lambda p: p.get("following") is False, "scrolling up to stop following under load", 15)
        time.sleep(1.5)
        up2 = popup_probe(case)
        check(f"[{name}] scrolled away from the tail, the view stays anchored while the output keeps coming (offset moves < 3 rows)",
              up2.get("following") is False and abs(up2.get("offset", 0) - up.get("offset", 0)) < 3 * 40, {"offset": [up.get("offset"), up2.get("offset")]})
        # What the user sees must hold still: two frames of the popup 4 s apart, while the flood keeps adding rows at the tail.
        popup_shot(case, "flood-scrolled-a")
        offsets = [popup_probe(case).get("offset")]
        time.sleep(4)
        popup_shot(case, "flood-scrolled-b")
        up3 = popup_probe(case)
        offsets.append(up3.get("offset"))
        crops = f"{args.guest_output}/crops/{case.prefix}"
        changed = wsl("sh", "-c", f'compare -metric AE -fuzz 12% "{crops}-flood-scrolled-a-popup.png" "{crops}-flood-scrolled-b-popup.png" null: 2>&1; true', timeout=30).strip().split()[0]
        pixels = wsl("sh", "-c", f'identify -format "%[fx:w*h]" "{crops}-flood-scrolled-a-popup.png"', timeout=20).strip()
        share = float(changed) / float(pixels)
        check(f"[{name}] scrolled away from the tail, the popup stays anchored while the output keeps coming (under 2% of its pixels change in 4 s)",
              up3.get("following") is False and share < 0.02, {"changed share": round(share, 4), "offsets": [up.get("offset"), up2.get("offset"), *offsets]})
        popup_click(case, "jump")
        wait_popup(case, lambda p: p.get("following") is True, "Jump to latest under load", 10)
        started = time.monotonic()
        post_key(case, VK["escape"])
        wait_popup(case, popup_closed(), "Esc to close the popup under load", 10)
        check(f"[{name}] Jump to latest and Esc work under load", time.monotonic() - started < 10, {"seconds": round(time.monotonic() - started, 1)})
        time.sleep(4)
        # Bounds: hub updates per second per terminal, the view's tick, memory, the agent was not woken.
        records = case.hub_records()
        end = int(time.time() * 1000)
        span = (end - window_start) / 1000
        per = {ident: len([r for r in records[records0:] if r.get("type") == "terminal.changed" and r["item"]["id"] == ident]) / span for ident in (fl, fs)}
        check(f"[{name}] the hub sends bounded item updates per terminal (<= 30 per second)", all(rate <= 30 for rate in per.values()),
              {"per second": {k: round(v, 1) for k, v in per.items()}, "seconds": round(span)})
        ticks = case.probe_times(popup_window_start)
        gaps = [b - a for a, b in zip(ticks, ticks[1:])]
        check(f"[{name}] the view's tick never stalls under flood (longest gap between probe lines <= 2 s)", len(ticks) > 20 and max(gaps, default=9e9) <= 2000,
              {"lines": len(ticks), "longest gap ms": max(gaps, default=None)})
        app1, pi1 = app_memory_mb(case), pi_memory_mb(case)
        check(f"[{name}] memory stays bounded: App +{app1 - app0:.0f} MB, Pi +{pi1 - pi0:.0f} MB over {span:.0f} s of flood (limits 400 / 300 MB)",
              app1 - app0 < 400 and pi1 - pi0 < 300, {"app MB": [round(app0), round(app1)], "pi MB": [round(pi0), round(pi1)]})
        check(f"[{name}] a flood costs no model request beyond the two launches", case.requests() - case.requests0 == 4, {"requests": case.requests() - case.requests0})
        # Stop works while the terminal floods; the output stays.
        open_popup(case, "flood-local", 50, 45)
        stop_in_popup(case, "flood-local")
        ended = wait_popup(case, lambda p: p.get("canStop") is False and p.get("rows", 0) > 50, "the stopped flood", 20)
        check(f"[{name}] Stop under flood ends the terminal and keeps the output", ended["canInput"] is False and case.hub_items()[fl]["status"] == "stopped",
              {"status": ended["status"], "rows": ended["rows"]})
        post_key(case, VK["escape"])
        wait_popup(case, popup_closed(), "Esc to close the stopped popup", 10)
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:
        case.fail(error)
    finally:
        case.close()
    time.sleep(2)
    left = lingering(["LPT2257FLOODL", "LPT2257FLOODS"])
    check(f"[{name}] no flooding process outlives the case (within 25 s)", not left, {"left": left})


# --- keys -------------------------------------------------------------------------------------------------------------------
RING_PIXELS = 60   # changed pixels in the 8 px band around a control's edge that mean "the keyboard focus ring is drawn"


def ring_boxes(case: Case, names: list[str]) -> dict[str, dict[str, int]]:
    """Client-pixel rectangles of the dock header and of the named dock items."""
    boxes: dict[str, dict[str, int]] = {}
    for key, pattern in [("header", "Agent IDE Processes, *"), *[(n, f"Open * {n}") for n in names]]:
        found = case.uia(pattern)
        for _ in range(4):
            if found:
                break
            time.sleep(1)
            found = case.uia(pattern)
        if not found:
            raise RuntimeError(f"No visible control named like {pattern!r}")
        boxes[key] = found[0]
    return boxes


def ring_probe(case: Case, boxes: dict[str, dict[str, int]], tag: str = "keys-probe") -> dict[str, int]:
    """The keyboard focus ring is a blue border drawn around the focused control. Take a frame and count the blue pixels in the 8 px
    band around each control's edge (the blue is the accent: b well above r and g, in both themes). Returns the count per control."""
    shot = case.shots / f"{case.prefix}-{tag}.png"
    case.app.shot(shot)
    guest = f"{args.guest_output}/native/{shot.name}"
    client_h = capture.wintypes.RECT()
    case.app.window.user.GetClientRect(case.app.window.hwnd, capture.ctypes.byref(client_h))
    dx, dy = FRAME[0] - client_h.right, FRAME[1] - client_h.bottom
    lines = []
    for name, box in boxes.items():
        x, y, w, h = box["left"] + dx, box["top"] + dy, box["width"], box["height"]
        strips = [(w + 8, 8, x - 4, y - 4), (w + 8, 8, x - 4, y + h - 4), (8, h, x - 4, y), (8, h, x + w - 4, y)]
        for cw, ch, cx, cy in strips:
            lines.append(f'echo "{name} $(convert "{guest}" -crop {cw}x{ch}+{max(cx, 0)}+{max(cy, 0)} +repage '
                         f'-fx "(b>r+0.25&&b>g+0.15&&b>0.5)?1:0" -format "%[fx:round(mean*w*h)]" info:)"')
    out = wsl("sh", "-c", "\n".join(lines), timeout=40)
    totals: dict[str, int] = {}
    for line in out.splitlines():
        name, _, value = line.rpartition(" ")
        if name:
            totals[name] = totals.get(name, 0) + int(float(value or 0))
    return totals


def ring_owners(case: Case, names: list[str]) -> list[str]:
    """The controls that show the focus ring now, strongest first. Their boxes are looked up each time: the dock moves."""
    counts = ring_probe(case, ring_boxes(case, names))
    return [name for name, count in sorted(counts.items(), key=lambda kv: -kv[1]) if count > RING_PIXELS]


def run_keys(theme: str, size: str) -> None:
    case = Case(theme, size, "keys")
    name = case.name
    try:
        case.start_fresh()
        case.start_hub_probe()
        case.wait_probe(lambda p: p.get("rows", 0) >= 12, "seeded history rows (12 tool rows)", 60)
        case.requests0 = case.requests()
        case.launch("dev-server", LOCAL_CMD)
        second = case.launch("worker-logs", SSH_CMD, "ssh")
        time.sleep(2)
        case.wait_probe(dock_is(2, "expanded"), "the dock to show two cards", 25)
        names = ["dev-server", "worker-logs"]
        quiet = ring_owners(case, names)
        check(f"[{name}] before any key the dock shows no focus ring", quiet == [], {"rings": quiet})
        # Tab to the dock header: the ring is drawn around the control that has the keyboard focus.
        order: list[str] = []
        for _ in range(60):
            post_key(case, VK["tab"])
            owners = ring_owners(case, names)
            if owners and (not order or order[-1] != owners[0]):
                order.append(owners[0])
            if "header" in owners:
                break
        on_header = bool(order) and order[-1] == "header"
        check(f"[{name}] Tab reaches the dock header and draws its focus ring", on_header, {"rings seen in Tab order": order})
        if on_header:
            case.shot("keys-header")
            post_key(case, VK["space"])
            probe = case.wait_probe(lambda p: occupant(p).get("open") is False, "Space to collapse the dock", 8)
            check(f"[{name}] Space on the focused header collapses the dock to a strip", occupant(probe).get("mode") == "strip", occupant(probe))
            case.shot("keys-strip")
            post_key(case, VK["enter"])
            probe = case.wait_probe(lambda p: occupant(p).get("open") is True, "Enter to expand the dock", 8)
            time.sleep(0.8)
            check(f"[{name}] Enter on the focused header expands the dock again, the ring stays on the header",
                  occupant(probe).get("mode") == "expanded" and "header" in ring_owners(case, names), occupant(probe))
            order = []
            for _ in range(2):
                post_key(case, VK["tab"])
                owners = ring_owners(case, names)
                order.append(owners[0] if owners else "")
            check(f"[{name}] Tab moves the ring from the header to the first item, then the second", order == ["dev-server", "worker-logs"], {"rings": order})
            case.shot("keys-item")
            post_key(case, VK["enter"])
            popup = wait_popup(case, lambda p: p.get("open") and p.get("loaded"), "Enter on the focused item to open its popup", 20) if order == ["dev-server", "worker-logs"] else {}
            check(f"[{name}] Enter on the focused second item opens that terminal's popup", popup.get("id") == second, {"id": popup.get("id"), "expected": second})
            if popup:
                for _ in range(6):
                    post_key(case, VK["tab"])
                inside = popup_probe(case)
                check(f"[{name}] Tab stays inside the popup (it stays open, the dock takes no focus)",
                      inside.get("open") is True and not case.probe().get("focusDock"), {"popup focus": inside.get("focus"), "dock focus": case.probe().get("focusDock")})
                popup_shot(case, "keys-popup")
                esc_close(case)
                time.sleep(1.2)
                focus = case.probe()
                owners = ring_owners(case, names)
                check(f"[{name}] Esc closes the popup; the keyboard focus and its ring are back on the item that opened it",
                      second in (focus.get("focusDock") or []) and owners[:1] == ["worker-logs"],
                      {"focusDock": focus.get("focusDock"), "rings": owners})
                case.shot("keys-returned")
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:
        case.fail(error)
    finally:
        case.close()


# --- switch ------------------------------------------------------------------------------------------------------------------
def run_switch(theme: str, size: str) -> None:
    case = Case(theme, size, "switch")
    name = case.name
    try:
        case.start_fresh()
        case.start_hub_probe()
        rows = case.wait_probe(lambda p: p.get("rows", 0) >= 12, "seeded history rows (12 tool rows)", 60)
        case.requests0 = case.requests()
        a = case.launch("dev-server", LOCAL_CMD)
        b = case.launch("worker-logs", SSH_CMD, "ssh")
        time.sleep(2)
        case.wait_probe(dock_is(2), "the dock to count two terminals", 25)
        # One popup after another: each shows its own terminal, closing one opens nothing else.
        ids = []
        for ident, label in ((a, "dev-server"), (b, "worker-logs"), (a, "dev-server")):
            popup = open_popup(case, label, 5, 45)
            ids.append(popup.get("id"))
            esc_close(case)
            time.sleep(0.8)
        check(f"[{name}] opening one terminal's popup after another shows the right terminal each time", ids == [a, b, a], {"ids": ids, "expected": [a, b, a]})
        if size == "wide":
            before = case.probe()

            def try_switch(tag: str) -> tuple[bool, str]:
                """Ask the pane for the TUI; True when the pane really left GUI v2 (the view label)."""
                case.app.do("pane.view", pane=case.pane, view="tui")
                view = ""
                for _ in range(12):   # the label may lag the switch
                    time.sleep(1)
                    try:
                        view = case.labels().get("herdr.view", "")
                    except (RuntimeError, subprocess.TimeoutExpired):
                        continue
                    if view != "gui-v2":
                        break
                time.sleep(2)
                case.shot(tag, full=True)
                return view != "gui-v2", view

            switched, view = try_switch("switch-refused")
            hub_running = sorted(i["name"] for i in case.hub_items().values() if i.get("status") == "running")
            if not switched:
                # A running background terminal is pending work: the fence in Pi (`/herdr-rpc-fence`, Herdr's orchestration
                # extension) refuses while any pending-work item has no end, because the switch ends this Pi and its terminals.
                # The refusal must leave the view and the dock as they were.
                after = case.probe()
                check(f"[{name}] with two background terminals running, the pane switch to the TUI is refused and the view, the history and the dock stay as they were",
                      after.get("rows", 0) >= before.get("rows", 0) and running_names(after) == hub_running == ["dev-server", "worker-logs"],
                      {"dock": running_names(after), "hub running": hub_running, "view label": view})
                for label in ("dev-server", "worker-logs"):
                    open_popup(case, label, 5, 45)
                    stop_in_popup(case, label)
                    esc_close(case)
                    time.sleep(0.8)
                left = lingering(["LPT2257LOCAL", "LPT2257SSH"])
                check(f"[{name}] both terminals stopped from their popups; no terminal process is left", not left, {"left": left})
                before = case.probe()
                switched, view = try_switch("switch-tui")
                check(f"[{name}] with no terminal running, the same switch to the TUI works", switched, {"view label": view})
            else:
                check(f"[{name}] the pane switches to the TUI while terminals run", True, {"view label": view})
            if switched:
                case.mark = time.time_ns() // 1_000_000
                case.app.do("pane.view", pane=case.pane, view="gui-v2")
                case.await_labels(lambda l: l.get("herdr.view") == "gui-v2" and bool(l.get("herdr.rpc")), "the GUI v2 view to come back", 60)
                case.stop_hub_probe()
                case.wait_probe(lambda p: bool(p.get("ready") and p.get("activity") and p.get("rows", 0) >= 12), "the view to come back with its history", 60)
                time.sleep(3)
                after = case.probe()
                case.shot("switch-back")
                case.start_hub_probe()
                time.sleep(2)
                hub_running = sorted(i["name"] for i in case.hub_items().values() if i.get("status") == "running")
                check(f"[{name}] GUI v2 -> TUI -> GUI v2: the history is intact ({before.get('rows')} -> {after.get('rows')} rows) and the dock shows exactly what the hub runs",
                      after.get("rows", 0) >= before.get("rows", 0) and running_names(after) == hub_running,
                      {"dock": running_names(after), "hub running": hub_running})
            else:
                check(f"[{name}] GUI v2 -> TUI -> GUI v2 round trip", False, {"view label": view})
        else:
            check(f"[{name}] switching the pane view (wide only)", None, "not run at this size")
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:
        case.fail(error)
    finally:
        case.close()


# --- esc ---------------------------------------------------------------------------------------------------------------------
def run_esc(theme: str, size: str) -> None:
    """One Esc closes an open popup. Open and close the popups of two terminals many times, with the Esc sent at different delays
    after the popup reported itself loaded, and record for every cycle whether the single Esc closed it. A cycle that fails is
    examined: what the popup reports (focus, input focus), what UI Automation says has the focus, whether a second Esc or a click
    into the popup first makes it close. Nothing here repeats an Esc to make a check pass."""
    case = Case(theme, size, "esc")
    name = case.name
    try:
        case.start_fresh()
        case.start_hub_probe()
        case.wait_probe(lambda p: p.get("rows", 0) >= 12, "seeded history rows (12 tool rows)", 60)
        case.launch("dev-server", LOCAL_CMD)
        case.launch("worker-logs", SSH_CMD, "ssh")
        time.sleep(2)
        case.wait_probe(dock_is(2, "expanded"), "the dock to show two cards", 25)
        cycles: list[dict[str, Any]] = []
        for index in range(args.esc_cycles):
            label = ("dev-server", "worker-logs")[index % 2]
            delay = (0.0, 0.5, 1.5)[index % 3]
            popup = open_popup(case, label, 5, 45)
            time.sleep(delay)
            before = popup_probe(case)
            user = case.app.window.user
            user.GetForegroundWindow.restype = wintypes.HWND
            foreground = user.GetForegroundWindow() == case.app.window.hwnd
            post_key(case, VK["escape"])
            record: dict[str, Any] = {"cycle": index, "terminal": label, "delay": delay, "rows at open": popup.get("rows"),
                                      "app window is the foreground window": foreground,
                                      "input focused": before.get("inputFocused"), "focus": [k for k, v in (before.get("focus") or {}).items() if v]}
            try:
                wait_popup(case, popup_closed(), "the single Esc to close the popup", 3)
                record["closed by the first Esc"] = True
            except RuntimeError:
                record["closed by the first Esc"] = False
                popup_shot(case, f"esc-stuck-{index}")
                stuck = popup_probe(case)
                record["stuck popup"] = {key: stuck.get(key) for key in ("rows", "offset", "content", "viewport", "inputFocused", "focus", "following")}
                record["uia focus"] = case.uia_focused()
                post_key(case, VK["escape"])
                try:
                    wait_popup(case, popup_closed(), "a second Esc to close the popup", 3)
                    record["closed by a second Esc"] = True
                except RuntimeError:
                    record["closed by a second Esc"] = False
                    left, top, right, bottom = popup_rect(case)
                    case.app.window.click((left + 60, top + 60))
                    time.sleep(0.4)
                    post_key(case, VK["escape"])
                    try:
                        wait_popup(case, popup_closed(), "Esc after a click into the popup", 3)
                        record["closed by Esc after a click into the popup"] = True
                    except RuntimeError:
                        record["closed by Esc after a click into the popup"] = False
                        popup_click(case, "close")
                        wait_popup(case, popup_closed(), "the close button", 5)
            cycles.append(record)
            time.sleep(0.8)
        capture.json_file(case.dir / "esc-cycles.json", cycles)
        failed = [c for c in cycles if not c["closed by the first Esc"]]
        check(f"[{name}] one Esc closes the popup, {len(cycles)} cycles over two terminals and three delays after load",
              not failed, {"failed cycles": failed, "first-Esc closes": f"{len(cycles) - len(failed)}/{len(cycles)}"})
    except Exception as error:
        case.fail(error)
    finally:
        case.close()


# --- tui ---------------------------------------------------------------------------------------------------------------------
def settle_text(text: str) -> str:
    """The screen text with everything that legitimately differs between two runs removed: elapsed times, durations and trailing blanks."""
    text = re.sub(r"\b\d+m \d+s\b|\b\d+(\.\d+)?s\b|\b\d+(\.\d+)?ms\b", "<t>", text)
    text = re.sub(r"\b\d{2}:\d{2}(:\d{2})?\b", "<clock>", text)
    return "\n".join(line.rstrip() for line in text.splitlines()).strip()


def run_tui(theme: str) -> None:
    """The TUI box of Agent IDE in a TUI pane, before the GUI work and now: the same scripted launches, the same screen."""
    texts: dict[str, str] = {}
    shots: dict[str, Path] = {}
    for which, ide in (("base", args.ide_base), ("head", args.ide)):
        case = Case(theme, "tui", f"tui-{which}")
        name = case.name
        try:
            config = json.loads(wsl("cat", f"{args.runtime}/agent/settings.json"))
            config["packages"] = [*config["packages"][:-1], ide]   # the Agent IDE checkout is the last package
            write_wsl(f"{args.runtime}/agent/settings.json", json.dumps(config))
            case.start_fresh(gui=False)
            case.mark = time.time_ns() // 1_000_000
            deadline = time.monotonic() + 60
            screen = ""
            while time.monotonic() < deadline:
                try:
                    screen = wsl(f"{args.runtime}/bin/hc", "read", case.terminal, timeout=20)
                except RuntimeError:
                    screen = ""
                if "scripted" in screen:
                    break
                time.sleep(1)
            check(f"[{name}] Pi starts in the TUI pane with Agent IDE {which} ({ide.rsplit('/', 1)[-1]})", "scripted" in screen, {"screen chars": len(screen)})
            case.requests0 = case.requests()
            quiet = "echo '> preview@1.2.0 dev'; echo 'VITE ready in 148 ms'; sleep 3600"
            seen = lambda needle: (lambda: needle in wsl(f"{args.runtime}/bin/hc", "read", case.terminal, timeout=20))
            case.trigger("bash", {"command": quiet, "background": True, "name": "dev-server"}, seen("dev-server"), "the TUI box to show dev-server", 40)
            case.settle_agent()
            case.trigger("bash", {"command": "echo '-- Logs begin --'; echo 'staging worker listening'; sleep 3600", "background": True, "name": "worker-logs", "cwd": args.ssh_cwd},
                         seen("worker-logs"), "the TUI box to show worker-logs", 45)
            case.settle_agent()
            case.trigger("remote_powershell", {"command": "'INFO  Preview watcher started'; Start-Sleep -Seconds 3600", "background": True, "name": "preview-log", "cwd": args.win_cwd},
                         seen("preview-log"), "the TUI box to show preview-log", 60, 1)
            case.settle_agent()
            time.sleep(3)
            screen = wsl(f"{args.runtime}/bin/hc", "read", case.terminal, timeout=20)
            texts[which] = screen
            (args.output / f"{case.prefix}-{which}.txt").write_text(screen, encoding="utf-8")
            check(f"[{name}] the Agent IDE Processes box lists the three terminals", all(n in screen for n in ("Agent IDE Processes", "dev-server", "worker-logs", "preview-log")),
                  {"box line": next((l.strip() for l in screen.splitlines() if "Agent IDE Processes" in l), None)})
            shots[which] = case.shot(which, full=True)
        except Exception as error:
            case.fail(error)
        finally:
            case.close()
    if len(texts) == 2:
        a, b = settle_text(texts["base"]), settle_text(texts["head"])
        same = a == b
        diff = [] if same else [f"{x!r} | {y!r}" for x, y in zip(a.splitlines(), b.splitlines()) if x != y][:6]
        check(f"[{theme}-tui] the TUI screen with the box is identical with Agent IDE before the GUI work and now (times normalised)", same,
              {"lines": len(a.splitlines()), "different lines": diff})
        if len(shots) == 2:
            base, head = (f"{args.guest_output}/crops/{shots[w].name}" for w in ("base", "head"))
            wsl("convert", base, "(", "-size", "12x1394", "xc:#888888", ")", head, "+append", f"{args.guest_output}/crops/{theme}-tui-compare.png")
            changed = wsl("sh", "-c", 'compare -metric AE -fuzz 2% "$1" "$2" null: 2>&1; true', "sh", base, head).strip().split()[0]
            print(f"INFO [{theme}-tui] pixels that differ between the two native frames (times, cursor): {changed}", flush=True)


def main() -> None:
    fixture_date = datetime(2026, 12, 6, tzinfo=timezone.utc)
    if fixture_date.astimezone().utcoffset() != timedelta(hours=1):
        raise RuntimeError("Expected the reference Windows timezone to be UTC+01:00.")
    # The fork App checks GitHub for App and Core updates ~10 s after start, may stage files beside the exe, and shows
    # toasts over the composer. Point it at a local feed that always says "up to date" (NativeApp copies os.environ).
    for kind, body in (("app", {"version": "0.0.1"}), ("core", {"version": "0.0.1", "generation": 0})):
        feed = args.output / "releases" / kind
        feed.mkdir(parents=True, exist_ok=True)
        (feed / "latest.json").write_text(json.dumps(body), encoding="utf-8")
    os.environ["HERDR_RELEASES_URL"] = "file:///" + str((args.output / "releases").resolve()).replace("\\", "/")
    scenarios = args.scenarios.split(",")
    unknown = [name for name in scenarios if name not in ("kinds", "flood", "keys", "switch", "esc", "tui")]
    if unknown:
        raise RuntimeError(f"Unknown scenarios: {unknown}")
    runners = {"kinds": run_kinds, "flood": run_flood, "keys": run_keys, "switch": run_switch, "esc": run_esc}
    for theme in args.themes.split(","):
        for size in args.sizes.split(","):
            for scenario in scenarios:
                if scenario in runners:
                    runners[scenario](theme, size)
                    (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=1), encoding="utf-8")
        if "tui" in scenarios:
            run_tui(theme)
            (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=1), encoding="utf-8")
    failed = [entry for entry in assert_log if entry["result"] == "FAIL"]
    skipped = [entry for entry in assert_log if entry["result"] == "SKIP"]
    print(f"{len(assert_log) - len(failed) - len(skipped)} passed, {len(failed)} failed, {len(skipped)} skipped", flush=True)
    (args.output / "asserts.log").write_text("\n".join(f"{e['result']} {e['check']}" + (f" {json.dumps(e['detail'])[:400]}" if "detail" in e else "") for e in assert_log) + "\n", encoding="utf-8")
    sys.exit(1 if failed else 0)


main()
