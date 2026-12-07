"""LPT-2254 native driver: one live local terminal pinned in the GUI v2 Activity dock, in a fresh isolated Herdr App.

Runs as Windows Python from WSL (see run.sh). Every case owns a fresh App profile (HERDR_APP_HOME, HC_SESSION) and the run's own
Core. Input goes only to the window of the process this script started. Terminals are synthetic; only their synthetic output
tails are recorded.

Scenarios (one chain per theme x size case, in this order):
  live       the agent starts one background shell; the dock shows it; the history scrolls independently
  reconnect  the App restarts on the same profile; the dock comes back with the same terminal
  finish     the shell exits 0; the item leaves the dock and the timeline keeps one tool row
  stack      (own case, not in the default chain) three live shells stacked, one finishes (two cards stay), two more start
             (four cards hit the dock's height cap and scroll inside); frames <case>-stack-{3,2,4}
"""

import argparse
from ctypes import wintypes
from datetime import datetime, timezone, timedelta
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
parser.add_argument("--scripts", required=True, help="WSL path of scripts/native/lpt-2254")
parser.add_argument("--scenarios", default="live,reconnect,finish")
parser.add_argument("--themes", default="paper,ink")
parser.add_argument("--sizes", default="wide,280")
args = parser.parse_args()

sys.path.insert(0, str(Path(args.repo) / "test" / "gui-v2-native"))
import capture  # noqa: E402  (the GUI v2 regression runner's App and window helpers)

THEMES = {"paper": "light", "ink": "dark"}
SCALE = capture.DPI / 96
CHROME_TOP = 100         # native pixels of the system title bar and the tab strip above the pane (1494 - 1394)
PANE_HEIGHT = 1394       # native pixels of the pane: 929.3 DIP at 150%
FRAME = (1920, 1494)
DIVIDER_DIP = 8
ORDER = ["live", "reconnect", "finish"]
TOOL_NAME = "dev-server"
LAUNCH = ('echo "> preview@1.2.0 dev"; echo "> vite --host 127.0.0.1"; i=0; '
          'while [ ! -e finish ]; do i=$((i+1)); echo "HMR App.tsx update $i  [vite]"; sleep 1; done; echo "dev server stopped"')
WSL = Path(os.environ["WINDIR"]) / "System32" / "wsl.exe"
assert_log: list[dict[str, Any]] = []


def wsl(*command: str, stdin: str | None = None, timeout: int = 20) -> str:
    result = subprocess.run([str(WSL), "-d", args.distro, "--exec", *command], input=stdin, capture_output=True, text=True,
                            encoding="utf-8", errors="replace", timeout=timeout, creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        raise RuntimeError(f"wsl {command[:2]}: {result.stderr.strip()[:300]}")
    return result.stdout


def write_wsl(path: str, text: str) -> None:
    wsl("sh", "-c", 'cat > "$1.tmp" && mv "$1.tmp" "$1"', "sh", path, stdin=text)


def check(name: str, ok: bool | None, detail: object = None) -> None:
    """ok True = PASS, False = FAIL, None = SKIP (the thing under test is not exposed yet)."""
    state = "SKIP" if ok is None else "PASS" if ok else "FAIL"
    assert_log.append({"check": name, "result": state, **({"detail": detail} if detail is not None else {})})
    print(f"{state} {name}" + (f" {json.dumps(detail)[:300]}" if detail is not None else ""), flush=True)


class Case:
    def __init__(self, theme: str, size: str, suffix: str = ""):
        self.theme, self.size = theme, size
        self.name = f"{theme}-{size}{suffix}"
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
        self.state: dict[str, Any] = {}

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

    def start_fresh(self) -> None:
        capture.configure(self.app.profile, args.runtime, args.distro, THEMES[self.theme])
        shutil.copytree(args.output / "stage/mods/stereo-view", self.app.profile / "mods/stereo-view")
        self.app.start()
        self.open_session()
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
        if restart:
            # The App may restore the view by itself; give it a moment before switching.
            try:
                self.await_labels(lambda l: l.get("herdr.view") == "gui-v2", "the restored GUI v2 view", 12)
            except RuntimeError:
                pass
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
                if value["at"] >= self.mark:
                    return value
                return {}
        return {}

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
        raise RuntimeError(f"Timed out waiting for {what}; hub items: {json.dumps(list(items.values()))[:400]}; "
                           f"hub records: {len(records)} {[r.get('type') for r in records[-6:]]}; model requests: {self.requests()}")

    # --- pictures -------------------------------------------------------------------------------------------------
    def shot(self, label: str) -> Path:
        target = self.shots / f"{self.name}-{label}.png"
        self.app.shot(target)
        size = tuple(int(v) for v in wsl("identify", "-format", "%w %h", f"{args.guest_output}/native/{target.name}").split())
        if size != FRAME:
            raise RuntimeError(f"Unexpected native frame size for {target.name}: {size}")
        # The Activity column: its width plus the divider, at the right edge of the window, below the system title bar.
        width = round((self.width + DIVIDER_DIP) * SCALE)
        crop = self.crops / target.name
        wsl("convert", f"{args.guest_output}/native/{target.name}", "-crop", f"{width}x{PANE_HEIGHT}+{FRAME[0] - width}+{CHROME_TOP}", "+repage",
            f"{args.guest_output}/crops/{target.name}")
        return crop

    def differs(self, a: Path, b: Path) -> int:
        result = wsl("sh", "-c", 'compare -metric AE -fuzz 2% "$1" "$2" null: 2>&1; true', "sh",
                     f"{args.guest_output}/crops/{a.name}", f"{args.guest_output}/crops/{b.name}")
        return int(float(result.strip().split()[0]))

    # --- state of the run ----------------------------------------------------------------------------------------
    def requests(self) -> int:
        return len([line for line in wsl("cat", f"{args.runtime}/requests.log").splitlines() if line.strip()])

    def bash_rows(self, probe: dict[str, Any]) -> int:
        return len([row for row in probe.get("tools") or [] if row.get("name") == "bash"])

    def kill_pi(self) -> None:
        """End this case's Pi (and with it the hub and its terminals): the next case reuses the trigger file name, and a
        leftover Pi would take the request. The pattern is this case's session file inside this run's private runtime."""
        try:
            wsl("pkill", "-f", "--", f"--session {self.session}")
        except RuntimeError:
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


def terminals_probe(probe: dict[str, Any]) -> dict[str, Any] | None:
    value = probe.get("terminals")
    return value if isinstance(value, dict) and "items" in value else None


def dock_probe(probe: dict[str, Any]) -> dict[str, Any] | None:
    value = probe.get("dock")
    return value if isinstance(value, dict) and "occupants" in value else None


def assert_mod(case: Case, probe: dict[str, Any], expect_running: bool, ident: str | None) -> None:
    """What the real view holds after the relay delivered the hub's records."""
    terminals, dock = terminals_probe(probe), dock_probe(probe)
    if terminals is None:
        check(f"[{case.name}] the view exposes snapshotForProbe on its terminal store", None, "not exposed yet")
    else:
        names = [item.get("name") for item in terminals["items"] if item.get("status") in ("running", "stopping")]
        running = names == [TOOL_NAME]
        check(f"[{case.name}] the view's terminal store shows {'only dev-server running' if expect_running else 'no running terminal'}",
              running if expect_running else not names, {"connected": terminals.get("connected"), "items": terminals["items"]})
        if ident and expect_running:
            check(f"[{case.name}] the view holds the same terminal id as the hub", any(item.get("id") == ident for item in terminals["items"]))
    if dock is None:
        check(f"[{case.name}] the view exposes snapshotForProbe on its dock host", None, "not exposed yet")
    else:
        visible = [o for o in dock["occupants"] if o.get("visible")]
        check(f"[{case.name}] the dock host {'shows an occupant' if expect_running else 'shows no occupant'}",
              bool(visible) if expect_running else not visible, dock)


def run_case(theme: str, size: str, scenarios: list[str]) -> None:
    case = Case(theme, size)
    chain = [name for name in ORDER if name in scenarios]
    try:
        case.start_fresh()
        dpi = case.app.window.user.GetDpiForWindow(case.app.window.hwnd)
        check(f"[{case.name}] App window is at 150% DPI and the view reports ready", dpi == capture.DPI, {"dpi": dpi})
        case.start_hub_probe()
        before = case.wait_probe(lambda p: p.get("rows", 0) >= 12, "seeded history rows (12 tool rows)", 60)
        rows0 = case.bash_rows(before)
        check(f"[{case.name}] history comes from a real saved Pi session", rows0 >= 5 and before.get("rows", 0) >= 12, {"rows": before.get("rows"), "bash rows": rows0})
        requests0 = case.requests()
        wsl("rm", "-f", f"{args.runtime}/work/preview/finish")  # a previous case's finish marker would end this dev server at once
        # The agent starts the terminal through Agent IDE's bash tool; the harness only places the request.
        write_wsl(f"{args.runtime}/agent/lpt2254-trigger-{case.name}.json",
                  json.dumps({"tool": "bash", "arguments": {"command": LAUNCH, "background": True, "name": TOOL_NAME}}))
        items = case.wait_hub(lambda found: any(i.get("name") == TOOL_NAME and i.get("status") == "running" for i in found.values()), "the hub to list dev-server")
        item = next(i for i in items.values() if i["name"] == TOOL_NAME)
        ident = item["id"]
        check(f"[{case.name}] the hub lists one running background dev-server in its cwd",
              len(items) == 1 and item["background"] is True and item["cwd"].endswith("/work/preview"), {"id": ident, "status": item["status"]})
        case.wait_hub(lambda found: len(found[ident].get("tail") or []) >= 2, "two tail lines", 20)
        time.sleep(2)
        probe = case.probe()
        if "live" in chain:
            check(f"[{case.name}] the timeline keeps one normal tool row for the launch",
                  case.bash_rows(probe) == rows0 + 1, {"bash rows before": rows0, "after": case.bash_rows(probe)})
            first = case.shot("live-1")
            time.sleep(3)
            probe = case.probe()
            second = case.shot("live-2")
            changed = case.differs(first, second)
            check(f"[{case.name}] the dock changes while the terminal runs (tail and elapsed time tick)", changed > 40, {"changed pixels": changed})
            assert_mod(case, probe, True, ident)
            check(f"[{case.name}] one scripted agent turn started the terminal; control and live state cost no model request",
                  case.requests() - requests0 == 2, {"requests": case.requests() - requests0})
        if "reconnect" in chain:
            case.app.close()
            case.stop_hub_probe()
            time.sleep(1)
            case.start_app_gui_v2(restart=True)
            probe = case.wait_probe(lambda p: (terminals_probe(p) or {"items": [1]})["items"] != [] or terminals_probe(p) is None,
                                    "the restarted view to hold the terminal", 40)
            case.start_hub_probe()
            time.sleep(2)
            probe = case.probe()
            case.wait_hub(lambda found: ident in found and found[ident]["status"] == "running", "the same terminal after reconnect")
            check(f"[{case.name}] the hub still runs the same terminal id after the App reconnected", True, {"id": ident})
            assert_mod(case, probe, True, ident)
            case.shot("reconnect")
        if "finish" in chain:
            write_wsl(f"{args.runtime}/work/preview/finish", "")
            items = case.wait_hub(lambda found: found[ident]["status"] not in ("running", "stopping"), "dev-server to end", 30)
            check(f"[{case.name}] the hub reports exit 0 for the finished terminal", items[ident]["status"] == "completed" and items[ident].get("exitCode") == 0,
                  {"status": items[ident]["status"], "exitCode": items[ident].get("exitCode")})
            time.sleep(2.5)
            probe = case.probe()
            assert_mod(case, probe, False, None)
            check(f"[{case.name}] the timeline still has one tool row for the launch",
                  case.bash_rows(probe) == rows0 + 1, {"bash rows": case.bash_rows(probe), "expected": rows0 + 1})
            case.shot("finish")
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:  # Keep the evidence of a failed case, then go on.
        check(f"[{case.name}] case completed", False, str(error)[:600])
        try:
            case.shot("failure")
        except Exception:
            pass
        try:  # which of this run's processes are alive (Pi, brokers, terminals), for the post-mortem
            runtime_name = Path(args.runtime).name
            listing = wsl("sh", "-c", 'ps -eo pid,etimes,args | grep -F -- "$1" | grep -v grep | cut -c1-260', "sh", runtime_name)
            (case.dir / "processes-at-failure.txt").write_text(listing, encoding="utf-8")
        except Exception:
            pass
    finally:
        case.close()


STACK_SHELLS = [("dev-server", "HMR App.tsx update"), ("test-watch", "RERUN src/App.test.tsx"), ("worker-logs", "Job queued worker"),
                ("type-check", "tsc --watch: 0 errors, pass"), ("docs-build", "Rebuilt docs page")]
DOCK_CAP_DIP = 340 + 28 + 18   # item list cap + header + the stack's padding


def launch_shell(case: Case, name: str, body: str, launched: int, requests0: int, lines: int = 0) -> str:
    """Start one more background shell through the scripted agent (two model requests per launch) and return its id.
    With `lines`, the shell first prints that many numbered lines (scrollback for the popup), then one line per second."""
    marker = f"finish-{name}"
    burst = f'for n in $(seq 1 {lines}); do echo "[vite] transformed module $n  ✓ 漢字 😀"; done; ' if lines else ""
    command = (f'echo "> {name}"; {burst}i=0; while [ ! -e {marker} ]; do i=$((i+1)); echo "{body} $i"; sleep 1; done; echo "{name} stopped"')
    wsl("rm", "-f", f"{args.runtime}/work/preview/{marker}")
    trigger = json.dumps({"tool": "bash", "arguments": {"command": command, "background": True, "name": name}})
    listed = lambda found: any(i.get("name") == name and i.get("status") == "running" and len(i.get("tail") or []) >= 2 for i in found.values())
    items: dict[str, dict[str, Any]] = {}
    for attempt in range(3):   # a request sent while the previous turn is still running can be lost: send it again
        write_wsl(f"{args.runtime}/agent/lpt2254-trigger-{case.name}.json", trigger)
        try:
            items = case.wait_hub(listed, f"the hub to list {name}", 20)
            break
        except RuntimeError:
            if attempt == 2:
                raise
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline and case.requests() - requests0 < 2 * launched:   # let the agent's closing turn finish before the next launch
        time.sleep(0.3)
    time.sleep(2)
    return next(i["id"] for i in items.values() if i["name"] == name)


def dock_count(probe: dict[str, Any]) -> int | None:
    dock = dock_probe(probe)
    visible = [o for o in (dock or {"occupants": []})["occupants"] if o.get("visible")]
    return visible[0].get("count") if visible else 0


def run_stack(theme: str, size: str) -> None:
    """Several live shells: the stacked dock (dividers, count, height cap and its own scroll) and a finish that leaves the rest."""
    case = Case(theme, size, "-stack")
    try:
        case.start_fresh()
        case.start_hub_probe()
        case.wait_probe(lambda p: p.get("rows", 0) >= 12, "seeded history rows (12 tool rows)", 60)
        requests0 = case.requests()
        ids: dict[str, str] = {}
        for index, (name, body) in enumerate(STACK_SHELLS[:3], start=1):
            ids[name] = launch_shell(case, name, body, index, requests0)
        time.sleep(3)
        probe = case.wait_probe(lambda p: dock_count(p) == 3, "the dock to count three terminals", 20)
        names = sorted(item.get("name") for item in terminals_probe(probe)["items"] if item.get("status") == "running")
        check(f"[{case.name}] three live shells are in the view's store and the dock counts 3",
              names == sorted(n for n, _ in STACK_SHELLS[:3]) and dock_count(probe) == 3, {"names": names, "dockHeight": probe.get("dockHeight")})
        case.shot("3")
        victim = STACK_SHELLS[1][0]
        write_wsl(f"{args.runtime}/work/preview/finish-{victim}", "")
        case.wait_hub(lambda found: found[ids[victim]]["status"] not in ("running", "stopping"), f"{victim} to end", 30)
        time.sleep(2.5)
        probe = case.wait_probe(lambda p: dock_count(p) == 2, "the dock to count two terminals", 20)
        names = sorted(item.get("name") for item in terminals_probe(probe)["items"] if item.get("status") == "running")
        check(f"[{case.name}] finishing one shell leaves two cards",
              names == sorted(n for n, _ in (STACK_SHELLS[0], STACK_SHELLS[2])) and dock_count(probe) == 2, {"names": names, "dockHeight": probe.get("dockHeight")})
        case.shot("2")
        for index, (name, body) in enumerate(STACK_SHELLS[3:], start=4):
            ids[name] = launch_shell(case, name, body, index, requests0)
        time.sleep(3)
        probe = case.wait_probe(lambda p: dock_count(p) == 4, "the dock to count four terminals", 20)
        height = probe.get("dockHeight") or 0
        check(f"[{case.name}] four cards do not fit: the dock stops at its height cap and scrolls inside",
              dock_count(probe) == 4 and 0 < height <= DOCK_CAP_DIP + 1, {"dockHeight": height, "cap": DOCK_CAP_DIP})
        case.shot("4")
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:
        check(f"[{case.name}] case completed", False, str(error)[:600])
        try:
            case.shot("failure")
        except Exception:
            pass
    finally:
        case.close()


# --- the terminal popup (LPT-2254) ---------------------------------------------------------------------------------
POPUP_DIP = (720, 548)     # the popup's size in a window this big
VK = {"enter": 0x0D, "escape": 0x1B, "ctrl": 0x11, "c": 0x43, "d": 0x44, "y": 0x59, "n": 0x4E, "tab": 0x09}
POWERSHELL = Path(os.environ["WINDIR"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"


def powershell(command: str, timeout: int = 15) -> str:
    return subprocess.run([str(POWERSHELL), "-NoProfile", "-NonInteractive", "-Command", command], check=True, capture_output=True,
                          text=True, encoding="utf-8", timeout=timeout, creationflags=subprocess.CREATE_NO_WINDOW).stdout


def uia(case: Case, pattern: str) -> list[dict[str, Any]]:
    """Visible controls of this case's App window whose accessible name matches a -like pattern, in client pixels."""
    window = case.app.window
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
    rows = json.loads(powershell(command) or "[]")
    origin = capture.wintypes.POINT(0, 0)
    window.user.ClientToScreen(window.hwnd, capture.ctypes.byref(origin))
    return [{**row, "left": row["left"] - origin.x, "top": row["top"] - origin.y,
             "x": row["left"] - origin.x + row["width"] // 2, "y": row["top"] - origin.y + row["height"] // 2} for row in rows]


def uia_focused(case: Case) -> str:
    """The accessible name of the control that has the keyboard focus (empty when none is reported)."""
    window = case.app.window
    command = f"""
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$root = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]{window.hwnd})
$focus = [Windows.Automation.AutomationElement]::FocusedElement
if ($focus -and $focus.Current.ProcessId -eq {window.pid}) {{ $focus.Current.Name }}
"""
    return powershell(command).strip()


class visible_desktop:
    """Hold the machine's desktop lock only for a step that needs the visible desktop (the clipboard, a foreground chord);
    everything else of the run (frames, posted keys, UI Automation) works on the App's own private desktop without it.
    `LPT2254_DESKTOP_LOCK_SCRIPT` is the path (in WSL) of remote-machines' desktop-lock.sh; without it no lock is taken."""

    def __enter__(self) -> "visible_desktop":
        self.process = None
        script = os.environ.get("LPT2254_DESKTOP_LOCK_SCRIPT")
        if not script:
            return self
        self.process = subprocess.Popen(
            ["C:\\Windows\\System32\\wsl.exe", "-d", "Ubuntu", "--exec", "bash", script, "run",
             "--agent", os.environ.get("LPT2254_HOLDER", "laptop-wsl/t35z"), "--issue", os.environ.get("LPT2254_ISSUE", "LPT-2257"),
             "--expect", "3m", "--timeout", "15m", "--", "bash", "-c", "echo LOCKED; read -r _"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        for line in self.process.stdout:
            if line.strip() == "LOCKED":
                return self
        raise RuntimeError("The desktop lock was not granted.")

    def __exit__(self, *_: object) -> None:
        if self.process is not None:
            try:
                self.process.stdin.write("\n")
                self.process.stdin.flush()
            except OSError:
                pass
            try:
                self.process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                self.process.kill()


class NotForeground(RuntimeError):
    """A chord needs the App's window in front; the run never sends input to another window."""


def post_key(case: Case, vk: int) -> None:
    """A key press posted to the HWND of the App this run started (never to another window)."""
    window = case.app.window
    scan = window.user.MapVirtualKeyW(vk, 0)
    for message, flags in ((0x0100, 0x00000001), (0x0101, 0xC0000001)):   # WM_KEYDOWN, WM_KEYUP
        if window.owner(window.hwnd) != window.pid:
            raise RuntimeError("Refusing input: test window ownership changed.")
        window.user.PostMessageW(window.hwnd, message, vk, flags | (scan << 16))
        time.sleep(0.03)


def press(case: Case, *keys: str) -> None:
    """One key, or a chord. A single key is posted to the App's own window. A chord needs real modifier state, which a posted
    message cannot carry: it is sent as input only while the App's window is the foreground window, else the run stops."""
    window = case.app.window
    user = window.user
    codes = [VK[key] for key in keys]
    if len(codes) == 1:
        post_key(case, codes[0])
        time.sleep(0.25)
        return
    user.GetForegroundWindow.restype = wintypes.HWND
    user.BringWindowToTop.argtypes = [wintypes.HWND]
    user.SwitchToThisWindow.argtypes = [wintypes.HWND, wintypes.BOOL]
    for attempt in range(4):
        if user.GetForegroundWindow() == window.hwnd:
            break
        # A background process may not take the foreground; a synthetic Alt tap lifts that restriction.
        user.keybd_event(0x12, 0, 0, 0)
        user.keybd_event(0x12, 0, 2, 0)
        user.SetForegroundWindow(window.hwnd)
        user.BringWindowToTop(window.hwnd)
        if attempt >= 2:
            user.SwitchToThisWindow(window.hwnd, True)
        time.sleep(0.5)
    if user.GetForegroundWindow() != window.hwnd:
        raise NotForeground("The App window is not the foreground window; refusing to send a chord.")
    for code in codes:
        user.keybd_event(code, 0, 0, 0)
    for code in reversed(codes):
        user.keybd_event(code, 0, 2, 0)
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


def popup_closed(case: Case) -> Callable[[dict[str, Any]], bool]:
    return lambda p: p.get("open") is False


def click_named(case: Case, pattern: str, what: str) -> dict[str, Any]:
    found = uia(case, pattern)
    for _ in range(6):   # the accessibility tree is rebuilt with the view: look again before giving up
        if found:
            break
        time.sleep(1.0)
        found = uia(case, pattern)
    if not found:
        raise RuntimeError(f"No visible control named like {pattern!r} ({what})")
    case.app.window.click((found[0]["x"], found[0]["y"]))
    time.sleep(0.4)
    return found[0]


# The App's dialog is not in the UI Automation tree of the window, so the popup's controls are located from its geometry: it
# is centred in the client area at 720 x 548 DIP, and its controls sit at fixed offsets from its edges (native pixels, measured
# on the first frames: (edge, dx, dy) where dx is from the left (+) or the right (-) edge and dy from the top (+) or bottom (-)).
POPUP_POINTS = {
    "close": ("tr", -41, 40), "input": ("bl", 500, -40), "send": ("br", -56, -40),
    "jump": ("bl", 90, -94), "copy": ("br", -202, -94), "stop": ("br", -64, -94),
    "cancel": ("br", -228, -94), "confirm_stop": ("br", -102, -94),
    "jump_confirming": ("bl", 90, -148), "copy_confirming": ("br", -202, -148),
}


def popup_rect(case: Case) -> tuple[int, int, int, int]:
    """left, top, right, bottom of the popup in client pixels."""
    window = case.app.window
    rect = capture.wintypes.RECT()
    window.user.GetClientRect(window.hwnd, capture.ctypes.byref(rect))
    width, height = round(POPUP_DIP[0] * SCALE), round(POPUP_DIP[1] * SCALE)
    left, top = (rect.right - width) // 2, (rect.bottom - height) // 2
    return left, top, left + width, top + height


def popup_point(case: Case, name: str) -> tuple[int, int]:
    left, top, right, bottom = popup_rect(case)
    edge, dx, dy = POPUP_POINTS[name]
    return (left + dx if edge[1] == "l" else right + dx, top + dy if edge[0] == "t" else bottom + dy)


def popup_click(case: Case, name: str) -> None:
    case.app.window.click(popup_point(case, name))
    time.sleep(0.4)


def popup_shot(case: Case, label: str) -> None:
    """The whole window, and the popup with a margin around it, at 1:1 native pixels."""
    case.shot(label)
    left, top, right, bottom = popup_rect(case)
    margin = round(10 * SCALE)
    wsl("convert", f"{args.guest_output}/native/{case.name}-{label}.png", "-crop", f"{right - left + 2 * margin}x{bottom - top + 2 * margin}+{left - margin}+{top - margin}", "+repage",
        f"{args.guest_output}/crops/{case.name}-{label}-popup.png")


def clipboard_text() -> str:
    return powershell("[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Clipboard -Raw", 20)


def run_popup(theme: str, size: str) -> None:
    """The interactive popup against a real terminal: open, scrollback, follow, Copy, input, focus return, Ctrl+C, Stop."""
    case = Case(theme, size, "-popup")
    name = case.name
    try:
        case.start_fresh()
        case.start_hub_probe()
        case.wait_probe(lambda p: p.get("rows", 0) >= 12, "seeded history rows (12 tool rows)", 60)
        requests0 = case.requests()
        ident = launch_shell(case, "dev-server", "HMR App.tsx update", 1, requests0, lines=2000)
        time.sleep(3)
        case.wait_probe(lambda p: dock_count(p) == 1, "the dock to count one terminal", 20)
        item_pattern = "Open * dev-server"

        # 1. Open from the dock item: loads the newest page, follows the live tail.
        click_named(case, item_pattern, "the dock item")
        first = wait_popup(case, lambda p: p.get("open") and p.get("loaded") and p.get("rows", 0) > 50, "the popup to open and load", 25)
        check(f"[{name}] a click on the dock item opens the popup, following, running, input enabled",
              first["status"] == "Running" and first["following"] and first["canInput"] and first["canStop"], {k: first.get(k) for k in ("status", "following", "rows", "cols")})
        time.sleep(1.2)
        popup_shot(case, "popup-follow")

        # 2. Scroll up through the retained log: older pages load; following stops; Jump to latest returns.
        left, top, right, bottom = popup_rect(case)
        centre = ((left + right) // 2, (top + bottom) // 2)
        for _ in range(12):
            case.app.window.wheel_to_top(centre)
            time.sleep(0.25)
        scrolled = wait_popup(case, lambda p: p.get("following") is False and p.get("olderCursor") is None and p.get("rows", 0) > 1500, "the whole log to load while scrolling up", 40)
        check(f"[{name}] scrolling up stops following and pages in the older output until the start of the log",
              scrolled["following"] is False and scrolled["rows"] > 1500, {"rows": scrolled["rows"], "offset": scrolled["offset"], "olderCursor": scrolled.get("olderCursor")})
        popup_shot(case, "popup-scrolled")
        popup_click(case, "jump")
        latest = wait_popup(case, lambda p: p.get("following") is True, "Jump to latest to follow again", 10)
        check(f"[{name}] Jump to latest follows the tail again", latest["following"] is True, {"offset": latest["offset"], "content": latest["content"]})

        # 3. Copy: the whole retained output reaches the clipboard, not only what is loaded.
        with visible_desktop():   # the clipboard is shared by the whole window station
            powershell("Set-Clipboard -Value 'before'")
            popup_click(case, "copy")
            copied = wait_popup(case, lambda p: p.get("copyLabel") == "Copied", "Copied", 20)
            text = clipboard_text()
        check(f"[{name}] Copy output puts the whole log on the clipboard",
              "transformed module 1  ✓" in text and "transformed module 2000 " in text and len(text) > 70_000, {"chars": len(text), "label": copied["copyLabel"]})
        popup_shot(case, "popup-copied")

        # 4. Input: Send appends Enter; the terminal's own echo comes back.
        popup_click(case, "input")
        type_text(case, "echo-from-popup")
        press(case, "enter")
        deadline = time.monotonic() + 8
        echoed = False
        while time.monotonic() < deadline and not echoed:
            echoed = any("echo-from-popup" in line for line in case.hub_items()[ident].get("tail") or [])
            time.sleep(0.4)
        check(f"[{name}] typed input and Enter reach the terminal", echoed)

        # 5. Esc closes without stopping and gives the keyboard back to the dock item.
        press(case, "escape")
        wait_popup(case, popup_closed(case), "Esc to close the popup", 10)
        time.sleep(1.0)
        focus = case.probe()
        check(f"[{name}] Esc closes the popup, the terminal keeps running, focus is back on the dock item",
              case.hub_items()[ident]["status"] == "running" and ident in (focus.get("focusDock") or []),
              {"focusDock": focus.get("focusDock"), "focusControls": focus.get("focusControls"), "focusToggle": focus.get("focusToggle")})

        # 6. The tool row opens it too; an outside click closes it.
        tool = uia(case, "Open terminal") if case.activity_open else []
        if case.activity_open:
            check(f"[{name}] the launching tool row has an Open terminal action", len(tool) >= 1, {"found": len(tool)})
        else:
            check(f"[{name}] the tool row's Open terminal action (Activity is hidden: no tool rows)", None, "not shown")
        if tool:
            case.app.window.click((tool[0]["x"], tool[0]["y"]))
            wait_popup(case, lambda p: p.get("open") is True, "the popup to open from the tool row", 15)
            time.sleep(0.8)
            case.app.window.click((12, 380))
            wait_popup(case, popup_closed(case), "an outside click to close the popup", 10)
            time.sleep(1.0)
            focus = case.probe()
            check(f"[{name}] an outside click closes the popup without stopping; focus returns to the tool row's action",
                  case.hub_items()[ident]["status"] == "running" and any(c.startswith("rpc-terminal-") for c in focus.get("focusControls") or []),
                  {"focusDock": focus.get("focusDock"), "focusControls": focus.get("focusControls"), "focusToggle": focus.get("focusToggle")})

        # 7. Ctrl+C in the input interrupts the shell: ended state, input disabled.
        click_named(case, item_pattern, "the dock item")
        wait_popup(case, lambda p: p.get("open") and p.get("loaded"), "the popup to open again", 20)
        time.sleep(0.8)
        chord = True
        try:
            with visible_desktop():   # a chord needs real modifier state: the App's window in the foreground
                press(case, "ctrl", "c")
                time.sleep(1.0)
        except NotForeground as error:
            # No real modifier state without the foreground: say so, and end the shell by its marker for the ended frame.
            chord = False
            check(f"[{name}] Ctrl+C in the popup interrupts the terminal", None, str(error))
            write_wsl(f"{args.runtime}/work/preview/finish-dev-server", "")
        case.wait_hub(lambda found: found[ident]["status"] not in ("running", "stopping"), "the shell to end", 25)
        ended = wait_popup(case, lambda p: p.get("canInput") is False and p.get("canStop") is False and "Running" not in p.get("status", ""), "the ended state", 20)
        final = case.hub_items()[ident]
        what = "Ctrl+C reaches the terminal (SIGINT)" if chord else "the popup shows the ended state"
        check(f"[{name}] {what}; the popup shows the ended state with input disabled",
              ended["canInput"] is False and (not chord or final.get("signal") == 2 or final.get("exitCode") in (130, 0)),
              {"status": ended["status"], "signal": final.get("signal"), "exitCode": final.get("exitCode"), "chord": chord})
        time.sleep(1.0)
        popup_shot(case, "popup-ended")
        press(case, "escape")
        wait_popup(case, popup_closed(case), "Esc to close the ended popup", 10)

        # 8. A second terminal: D asks, Esc cancels, Stop stops and keeps the output.
        ident_b = launch_shell(case, "worker-logs", "Job queued worker", 2, requests0, lines=300)
        time.sleep(3)
        click_named(case, "Open * worker-logs", "the dock item")
        wait_popup(case, lambda p: p.get("open") and p.get("loaded") and p.get("rows", 0) > 50, "the second popup to load", 25)
        time.sleep(0.8)
        popup_click(case, "stop")
        asked = wait_popup(case, lambda p: p.get("confirming") is True, "the Stop confirmation", 10)
        check(f"[{name}] Stop asks for confirmation first and sends nothing yet",
              asked["confirming"] is True and case.hub_items()[ident_b]["status"] == "running")
        time.sleep(0.6)
        popup_shot(case, "popup-confirm")
        press(case, "escape")
        cancelled = wait_popup(case, lambda p: p.get("confirming") is False or p.get("open") is False, "Esc to cancel the confirmation", 10)
        check(f"[{name}] Esc in the confirmation cancels it" + ("" if cancelled.get("open") else " (the App closed the popup instead)"),
              cancelled.get("open") is True and cancelled["confirming"] is False, {"open": cancelled.get("open"), "confirming": cancelled.get("confirming")})
        if cancelled.get("open") is False:
            click_named(case, "Open * worker-logs", "the dock item")
            wait_popup(case, lambda p: p.get("open") and p.get("loaded"), "the popup to open again", 20)
        popup_click(case, "stop")
        wait_popup(case, lambda p: p.get("confirming") is True, "the Stop confirmation again", 10)
        popup_click(case, "confirm_stop")
        case.wait_hub(lambda found: found[ident_b]["status"] in ("stopped", "completed", "failed"), "the terminal to stop", 25)
        stopped = wait_popup(case, lambda p: p.get("canStop") is False and p.get("rows", 0) > 50, "the stopped state", 20)
        check(f"[{name}] a confirmed Stop ends the terminal and the output stays", stopped["rows"] > 50 and stopped["canInput"] is False,
              {"status": stopped["status"], "rows": stopped["rows"], "hub": case.hub_items()[ident_b]["status"]})
        time.sleep(1.0)
        popup_shot(case, "popup-stopped")
        press(case, "escape")
        wait_popup(case, popup_closed(case), "Esc to close the stopped popup", 10)
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:
        check(f"[{name}] case completed", False, str(error)[:700])
        try:
            case.shot("failure")
        except Exception:
            pass
    finally:
        case.close()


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
    unknown = [name for name in scenarios if name not in [*ORDER, "stack", "popup"]]
    if unknown:
        raise RuntimeError(f"Unknown scenarios: {unknown}")
    for theme in args.themes.split(","):
        for size in args.sizes.split(","):
            if any(name in ORDER for name in scenarios):
                run_case(theme, size, scenarios)
            if "stack" in scenarios:
                run_stack(theme, size)
            if "popup" in scenarios:
                run_popup(theme, size)
            (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=1), encoding="utf-8")
    failed = [entry for entry in assert_log if entry["result"] == "FAIL"]
    skipped = [entry for entry in assert_log if entry["result"] == "SKIP"]
    print(f"{len(assert_log) - len(failed) - len(skipped)} passed, {len(failed)} failed, {len(skipped)} skipped", flush=True)
    (args.output / "asserts.log").write_text("\n".join(f"{e['result']} {e['check']}" + (f" {json.dumps(e['detail'])[:400]}" if "detail" in e else "") for e in assert_log) + "\n", encoding="utf-8")
    sys.exit(1 if failed else 0)


main()
