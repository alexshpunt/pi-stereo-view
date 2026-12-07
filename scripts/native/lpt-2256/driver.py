"""LPT-2256 native driver: how background terminals end in GUI v2, in a fresh isolated Herdr App.

Runs as Windows Python from WSL (see run.sh). Every case owns a fresh App profile (HERDR_APP_HOME, HC_SESSION) and the run's own
Core. Input goes only to the window of the process this script started. Terminals are synthetic.

One chain per theme x size case: three background terminals (ok, bad, stopme) start; ok exits 0 and bad exits 1 (frame `finish`, compared
with the mockup preset "A terminal finishes"); the view stops stopme through the bridge (a staged-only hook, see stage-probe.mjs); the
App reconnects; Pi restarts on the same session so only the saved history is left, and an ended output reads as expired.
"""

import argparse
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
parser.add_argument("--scripts", required=True, help="WSL path of scripts/native/lpt-2253")
parser.add_argument("--scenarios", default="run")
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
        self.width = capture.SIZES[size]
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
    def open_session(self, seed: bool = True) -> None:
        if seed:
            wsl("sh", "-c", 'mkdir -p "$1/sessions" && cp "$2" "$3"', "sh", args.runtime, f"{args.runtime}/seed.jsonl", self.session)
        self.app.do("space.new", name="Terminal dock", tab="Dock", machine="", folder=f"{args.runtime}/work/preview",
                    argv=[args.pi, "--session", self.session, "--model", "lpt2253/scripted"])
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
        self.to_gui_v2()

    def to_gui_v2(self) -> None:
        """The open Pi has the Stereo bridge: restart the App with the shared split open at this case's width, in GUI v2."""
        capture.await_labels(args.distro, args.runtime, self.terminal, lambda labels: bool(labels.get("herdr.stereo.bridge")))
        self.app.close()
        shared = self.app.profile / "shared.json"
        data = json.loads(shared.read_text(encoding="utf-8"))
        data[f"stereo-view.rpc-split.v1:{self.pane}"] = json.dumps({"open": True, "lastActivityWidth": self.width})
        capture.json_file(shared, data)
        self.start_app_gui_v2()

    def reopen_pi(self) -> None:
        """Close the space (and with it Pi, its hub and its terminals), then open the same session file again: only the saved history is left."""
        self.stop_hub_probe()
        # Closing the App's only space would quit the App: keep a spare one (a plain shell) open meanwhile.
        self.app.do("space.new", name="Spare", tab="Spare", machine="", folder=f"{args.runtime}/work", argv=["sleep", "3600"])
        world = self.app.call("ls")
        target = next(space for space in world["spaces"] if space["name"] == "Terminal dock")
        (self.dir / "spaces-before-close.json").write_text(json.dumps(world, indent=1), encoding="utf-8")
        # Close the Pi space by its own id (the bare command closes the active one, which is now the spare).
        self.app.do("space.close", **{key: target[key] for key in ("id", "space") if key in target}, confirmed=True)
        left = [space["name"] for space in self.app.call("ls")["spaces"]]
        if "Terminal dock" in left:
            raise RuntimeError(f"The Pi space was not closed; spaces: {left}; keys: {sorted(target)}")
        self.kill_pi()
        time.sleep(2)
        self.pane = self.terminal = ""
        self.open_session(seed=False)
        self.to_gui_v2()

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
        wsl("rm", "-f", self.probe_log, f"{self.probe_log}.cmd")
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


LAUNCHES = [
    ("ok", 'echo "> ok"; while [ ! -e done-ok ]; do echo "building ..."; sleep 1; done; echo "all good"'),
    ("bad", 'echo "> bad"; while [ ! -e done-bad ]; do echo "compiling ..."; sleep 1; done; echo "Error: the simulated task could not continue." >&2; exit 1'),
    ("stopme", 'echo "> stopme"; while true; do [ -e stop-now ] && echo "STOP-NOW"; echo "watching"; sleep 1; done'),
]


def settle(case: Case, quiet: float = 4.0, timeout: float = 40) -> int:
    """Wait until the scripted model has not been asked for `quiet` seconds; return the request count."""
    last, since, deadline = case.requests(), time.monotonic(), time.monotonic() + timeout
    while time.monotonic() < deadline:
        now, count = time.monotonic(), case.requests()
        if count != last:
            last, since = count, now
        elif now - since >= quiet:
            break
        time.sleep(0.5)
    return last


def launch(case: Case, name: str, command: str) -> dict[str, Any]:
    """Start one background terminal through the scripted agent (a bash tool call) and return its hub item."""
    trigger = json.dumps({"tool": "bash", "arguments": {"command": command, "background": True, "name": name}})
    listed = lambda found: any(i.get("name") == name and i.get("status") == "running" and len(i.get("tail") or []) >= 1 for i in found.values())
    items: dict[str, dict[str, Any]] = {}
    for attempt in range(3):   # a request sent while the previous turn is still running can be lost: send it again
        write_wsl(f"{args.runtime}/agent/lpt2253-trigger-{case.name}.json", trigger)
        try:
            items = case.wait_hub(listed, f"the hub to list {name}", 20)
            break
        except RuntimeError:
            if attempt == 2:
                raise
    settle(case, quiet=3)
    return next(i for i in items.values() if i["name"] == name)


def call_of(item: dict[str, Any]) -> str | None:
    return (item.get("origin") or {}).get("parentToolCallId")


def row_for(probe: dict[str, Any], item: dict[str, Any]) -> dict[str, Any]:
    return next((row for row in probe.get("tools") or [] if row.get("callId") and row.get("callId") == call_of(item)), {})


def dock_names(probe: dict[str, Any]) -> list[str]:
    """Names of the terminals the dock lists (running ones, as the view's store holds them)."""
    terminals = terminals_probe(probe)
    return sorted(i.get("name") for i in (terminals or {"items": []})["items"] if i.get("background") and i.get("status") in ("running", "stopping"))


def dock_visible_count(probe: dict[str, Any]) -> int | None:
    dock = dock_probe(probe)
    if dock is None:
        return None
    visible = [o for o in dock["occupants"] if o.get("visible")]
    return (visible[0].get("count") if visible else 0)


def labels_of(case: Case, items: dict[str, dict[str, Any]], probe: dict[str, Any]) -> dict[str, str | None]:
    return {name: row_for(probe, items[name]).get("label") for name, _ in LAUNCHES}


def saved_endings(case: Case) -> list[dict[str, Any]]:
    """The endings Agent IDE saved in the session file: one (status, parentToolCallId) per terminal."""
    found = []
    for line in wsl("cat", case.session).splitlines():
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if entry.get("type") == "custom" and entry.get("customType") == "terminal-completion-display":
            for session in (entry.get("data") or {}).get("sessions") or []:
                found.append({"id": session.get("id"), "status": session.get("status"), "call": (entry.get("data") or {}).get("parentToolCallId")})
    return found


def read_ended(case: Case, ident: str, rq: int) -> dict[str, Any]:
    """Ask the broker to read an ended terminal's output, through the harness's second view."""
    wsl("sh", "-c", 'cat >> "$1"', "sh", f"{case.probe_log}.cmd", stdin=json.dumps({"rq": rq, "id": ident}) + "\n")
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        for record in case.hub_records():
            if record.get("type") == "response" and record.get("rq") == rq:
                return record
        time.sleep(0.3)
    return {}


def run_case(theme: str, size: str, scenarios: list[str]) -> None:
    case = Case(theme, size)
    n = case.name
    try:
        case.start_fresh()
        dpi = case.app.window.user.GetDpiForWindow(case.app.window.hwnd)
        check(f"[{n}] App window is at 150% DPI and the view reports ready", dpi == capture.DPI, {"dpi": dpi})
        case.start_hub_probe()
        before = case.wait_probe(lambda p: p.get("rows", 0) >= 12, "seeded history rows (12 tool rows)", 60)
        rows0 = case.bash_rows(before)
        check(f"[{n}] history comes from a real saved Pi session", rows0 >= 5 and before.get("rows", 0) >= 12, {"rows": before.get("rows"), "bash rows": rows0})
        for marker in ("done-ok", "done-bad", "stop-now"):
            wsl("rm", "-f", f"{args.runtime}/work/preview/{marker}")
        requests0 = case.requests()
        items = {name: launch(case, name, command) for name, command in LAUNCHES}
        requests1 = settle(case)
        check(f"[{n}] three launches cost two model requests each", requests1 - requests0 == 6, {"requests": requests1 - requests0})
        time.sleep(2)
        probe = case.probe()
        labels = labels_of(case, items, probe)
        check(f"[{n}] three tool rows, each tied to its terminal by call id, all say running",
              case.bash_rows(probe) == rows0 + 3 and all(call_of(item) for item in items.values()) and all(label == "running" for label in labels.values()),
              {"bash rows": case.bash_rows(probe), "labels": labels})
        check(f"[{n}] the dock lists the three terminals", dock_names(probe) == ["bad", "ok", "stopme"] and dock_visible_count(probe) in (3, None),
              {"names": dock_names(probe), "count": dock_visible_count(probe)})
        case.shot("running")

        # --- two terminals end by themselves: exit 0 and exit 1 --------------------------------------------------------
        write_wsl(f"{args.runtime}/work/preview/done-ok", "")
        write_wsl(f"{args.runtime}/work/preview/done-bad", "")
        ended = case.wait_hub(lambda found: all(found[items[k]["id"]]["status"] not in ("running", "stopping") for k in ("ok", "bad")), "ok and bad to end", 30)
        hub = {k: (ended[items[k]["id"]]["status"], ended[items[k]["id"]].get("exitCode")) for k in ("ok", "bad")}
        check(f"[{n}] the hub reports exit 0 and exit 1", hub["ok"] == ("completed", 0) and hub["bad"][1] == 1, hub)
        requests2 = settle(case)
        check(f"[{n}] each natural ending wakes the agent (Agent IDE's completion message, as in the TUI)", requests2 > requests1, {"extra requests": requests2 - requests1})
        probe = case.wait_probe(lambda p: dock_names(p) == ["stopme"], "the dock to keep only stopme", 20)
        labels = labels_of(case, items, probe)
        check(f"[{n}] the original rows say exit 0 and exit 1; stopme still runs; no extra rows",
              labels == {"ok": "exit 0", "bad": "exit 1", "stopme": "running"} and case.bash_rows(probe) == rows0 + 3, {"labels": labels, "bash rows": case.bash_rows(probe)})
        count = dock_visible_count(probe)
        check(f"[{n}] the dock shows the one running terminal", count in (1, None), {"count": count})
        case.shot("finish")

        # --- the user stops the third one from the view (the composer's owner) ----------------------------------------
        write_wsl(f"{args.runtime}/work/preview/stop-now", "")
        case.wait_hub(lambda found: found[items["stopme"]["id"]]["status"] not in ("running", "stopping"), "stopme to stop", 40)
        requests3 = settle(case, quiet=6)
        stopped = case.hub_items()[items["stopme"]["id"]]
        check(f"[{n}] a GUI Stop ends the terminal and costs no model request", requests3 == requests2, {"status": stopped["status"], "signal": stopped.get("signal"),
              "exitCode": stopped.get("exitCode"), "requests before": requests2, "after": requests3})
        probe = case.wait_probe(lambda p: dock_names(p) == [], "the dock to empty", 20)
        labels = labels_of(case, items, probe)
        check(f"[{n}] the third row says stopped and the dock is empty", labels["stopme"] == "stopped" and dock_visible_count(probe) in (0, None), {"labels": labels, "count": dock_visible_count(probe)})
        case.shot("stopped")

        # --- saved history and ended output -------------------------------------------------------------------------
        endings = saved_endings(case)
        by_call = {e["call"]: e["status"] for e in endings}
        check(f"[{n}] Agent IDE saved one ending per terminal, each on its launch call",
              len(endings) == 3 and {call_of(i) for i in items.values()} == set(by_call) and by_call[call_of(items["stopme"])] == "stopped", endings)
        reply = read_ended(case, items["ok"]["id"], 101)
        check(f"[{n}] the ended output of exit 0 can still be read", bool(reply) and not reply.get("error") and reply.get("ended") is True and "all good" in (reply.get("text") or ""), reply)

        # --- the App reconnects -----------------------------------------------------------------------------------------
        case.app.close()
        case.stop_hub_probe()
        time.sleep(1)
        case.start_app_gui_v2(restart=True)
        case.start_hub_probe()
        time.sleep(3)
        probe = case.probe()
        labels = labels_of(case, items, probe)
        check(f"[{n}] after the App reconnected the rows keep their final state", labels == {"ok": "exit 0", "bad": "exit 1", "stopme": "stopped"} and case.bash_rows(probe) == rows0 + 3, {"labels": labels})
        case.shot("reconnect")

        # --- Pi restarts on the same session: only the saved history is left -------------------------------------------
        case.reopen_pi()
        case.start_hub_probe()
        probe = case.wait_probe(lambda p: p.get("rows", 0) >= 12 and case.bash_rows(p) >= rows0 + 3, "the saved history to load", 60)
        time.sleep(2)
        probe = case.probe()
        by_id = {row["callId"]: row.get("label") for row in probe.get("tools") or [] if row.get("callId")}
        labels = {name: by_id.get(call_of(items[name])) for name, _ in LAUNCHES}
        check(f"[{n}] a restarted Pi shows the same final rows from the saved session alone", labels == {"ok": "exit 0", "bad": "exit 1", "stopme": "stopped"}, {"labels": labels})
        check(f"[{n}] the new hub keeps no terminal and the dock is empty", case.hub_items() == {} and dock_names(probe) == [], {"hub": list(case.hub_items())})
        reply = read_ended(case, items["ok"]["id"], 102)
        check(f"[{n}] reading an output the manager no longer keeps says expired, never invented text",
              (reply.get("error") or {}).get("code") == "expired" and not reply.get("text"), reply)
        case.shot("reopened")
        stops = [line for line in (case.dir / "app.log").read_text(encoding="utf-8", errors="replace").splitlines() if "stereo-native-stop" in line]
        check(f"[{n}] the view's Stop request was answered without an error", bool(stops) and '"error"' not in stops[0], stops[:1])
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:  # Keep the evidence of a failed case, then go on.
        check(f"[{n}] case completed", False, str(error)[:600])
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
    for theme in args.themes.split(","):
        for size in args.sizes.split(","):
            run_case(theme, size, args.scenarios.split(","))
            (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=1), encoding="utf-8")
    failed = [entry for entry in assert_log if entry["result"] == "FAIL"]
    skipped = [entry for entry in assert_log if entry["result"] == "SKIP"]
    print(f"{len(assert_log) - len(failed) - len(skipped)} passed, {len(failed)} failed, {len(skipped)} skipped", flush=True)
    (args.output / "asserts.log").write_text("\n".join(f"{e['result']} {e['check']}" + (f" {json.dumps(e['detail'])[:400]}" if "detail" in e else "") for e in assert_log) + "\n", encoding="utf-8")
    sys.exit(1 if failed else 0)


main()
