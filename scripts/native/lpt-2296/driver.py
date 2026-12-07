"""LPT-2296 native channel driver: the ask_user bridge between a real RPC Pi, the GUI v2 broker and the Stereo mod running
inside a fresh isolated Herdr App.

Runs as Windows Python from WSL (see run.sh). Every case owns a fresh App profile (HERDR_APP_HOME, HC_SESSION) and the run's own
Core. Nothing here types into the App: the scripted agent is started by a trigger file, and the staged mod answers each form
through its own client and ask store (see stage-probe.mjs). The questions are synthetic and their text never reaches a log.

Flows (in this order), all asserted against three independent witnesses: the mod's own probe line in app.log, a second read-only
view of the hub (probe-client.mjs) and the saved Pi session:
  native-A  draft write then answer      native-B  cancel with a comment        native-C  the same submit twice (duplicate)
  native-D  submit while the extension's connection is cut (uncertain -> state)
  native-E  a draft written, the App restarted on the same profile, the draft found again, then answered
"""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from typing import Any, Callable

# A private-desktop run starts `python driver.py --run-id ID --config FILE`; the real arguments are the config's `argv`.
if "--config" in sys.argv:
    _config = json.loads(Path(sys.argv[sys.argv.index("--config") + 1]).read_text(encoding="utf-8-sig"))
    sys.argv = [sys.argv[0], *_config["argv"]]

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("app", type=Path)
parser.add_argument("output", type=Path)
parser.add_argument("runtime")
parser.add_argument("pi")
parser.add_argument("distro")
parser.add_argument("guest_output")
parser.add_argument("--repo", required=True, help="Windows view of the Stereo View checkout (for capture.py)")
parser.add_argument("--scripts", required=True, help="WSL path of scripts/native/lpt-2296")
parser.add_argument("--theme", default="paper")
parser.add_argument("--size", default="wide")
args = parser.parse_args()

sys.path.insert(0, str(Path(args.repo) / "test" / "gui-v2-native"))
import capture  # noqa: E402  (the GUI v2 regression runner's App and window helpers)

def _lenient_window(self: Any, pid: int) -> None:
    """On a private desktop the App process has several visible windows and the display may not be at 150%: take its
    largest visible window and skip the DPI check (this harness posts no input; the check only records the DPI)."""
    import ctypes
    from ctypes import wintypes
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.GetDpiForWindow.argtypes = [wintypes.HWND]
    user.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user.IsWindowVisible.argtypes = [wintypes.HWND]
    found: list[tuple[int, int]] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def visit(hwnd, _):
        owner = wintypes.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid and user.IsWindowVisible(hwnd):
            rect = wintypes.RECT()
            user.GetWindowRect(hwnd, ctypes.byref(rect))
            found.append(((rect.right - rect.left) * (rect.bottom - rect.top), hwnd))
        return True

    user.EnumWindows(visit, 0)
    if not found:
        raise RuntimeError(f"No visible window for PID {pid}")
    self.user, self.pid, self.hwnd = user, pid, max(found)[1]


capture.OwnedWindow.__init__ = _lenient_window  # type: ignore[method-assign]
THEMES = {"paper": "light", "ink": "dark"}
WSL = Path(os.environ["WINDIR"]) / "System32" / "wsl.exe"
QUESTIONS = [
    {"id": "color", "prompt": "Pick a color", "options": [{"value": "blue", "label": "Blue", "recommended": True}, {"value": "red", "label": "Red"}]},
    {"id": "size", "prompt": "Pick a size", "type": "multi", "options": [{"value": "s", "label": "S"}, {"value": "m", "label": "M"}]},
]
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
        self.width = capture.SIZES[size]
        self.dir = args.output / self.name
        self.shots = args.output / "native"
        self.shots.mkdir(exist_ok=True)
        self.app = capture.NativeApp(args.app, self.dir, Path(args.runtime).name)
        self.pane = self.terminal = ""
        self.probe_log = f"{args.guest_output}/{self.name}-hub.jsonl"
        self.probe_pid: int | None = None
        self.session = f"{args.runtime}/sessions/{self.name}.jsonl"
        self.mark = 0

    # --- App lifecycle ---------------------------------------------------------------------------------------------
    def open_session(self) -> None:
        wsl("sh", "-c", 'mkdir -p "$1/sessions" && cp "$2" "$3"', "sh", args.runtime, f"{args.runtime}/seed.jsonl", self.session)
        self.app.do("space.new", name="Ask channel", tab="Ask", machine="", folder=f"{args.runtime}/work/preview",
                    argv=[args.pi, "--session", self.session, "--model", "lpt2296/scripted"])
        deadline = time.monotonic() + capture.STARTUP_SECONDS
        while time.monotonic() < deadline:
            world = self.app.call("ls")
            terminals = [term for space in world["spaces"] if space["name"] == "Ask channel"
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
        (args.output / f"labels-timeout-{int(time.time())}.json").write_text(json.dumps(labels, indent=1), encoding="utf-8")
        raise RuntimeError(f"Timed out waiting for {what}; label names: {sorted(k for k, v in labels.items() if v)}; view={labels.get('herdr.view')}; last error: {error}")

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
        self.wait_probe(lambda p: bool(p.get("ready")) and bool((p.get("asks") or {}).get("connected")), "the view to report ready with the ask channel connected", 60)

    # --- witness 1: the view's own report (staged probe in app.log) ----------------------------------------------------
    def probe(self) -> dict[str, Any]:
        log = self.dir / "app.log"
        if not log.exists():
            return {}
        for line in reversed(log.read_bytes()[-600_000:].splitlines()):
            _, sep, payload = line.partition(b"stereo-native-ask ")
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
            time.sleep(0.25)
        raise RuntimeError(f"Timed out waiting for {what}; last probe: {json.dumps(value)[:600]}")

    def notes(self, title: str) -> list[dict[str, Any]]:
        return [note for note in self.probe().get("notes", []) if note.get("flow") == title]

    # --- witness 2: the hub's truth through a second read-only view in WSL -----------------------------------------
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

    def hub_flow(self, title: str) -> dict[str, Any] | None:
        """The latest picture of the flow with this title that the hub announced."""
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

    # --- witness 3: the saved Pi session and the model request log -----------------------------------------------------
    def tool_results(self) -> int:
        try:
            text = wsl("cat", self.session)
        except RuntimeError:
            return 0
        count = 0
        for line in text.splitlines():
            try:
                message = json.loads(line).get("message") or {}
            except json.JSONDecodeError:
                continue
            count += message.get("role") == "toolResult" and message.get("toolName") == "ask_user"
        return count

    def requests(self) -> int:
        return len([line for line in wsl("cat", f"{args.runtime}/requests.log").splitlines() if line.strip()])

    def trigger(self, title: str) -> None:
        write_wsl(f"{args.runtime}/agent/lpt2296-trigger-{self.name}.json",
                  json.dumps({"tool": "ask_user", "arguments": {"title": title, "questions": QUESTIONS}}))

    def shot(self, label: str) -> None:
        self.app.shot(self.shots / f"{self.name}-{label}.png")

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


def run_flow(case: Case, title: str, expect_outcome: str, requests: int, closing_may_be_missed: bool = False) -> dict[str, Any]:
    """Trigger one ask, wait until the hub reports it closed, and return the three witnesses' facts."""
    results0, requests0 = case.tool_results(), case.requests()
    case.trigger(title)
    deadline = time.monotonic() + (25 if closing_may_be_missed else 40)
    flow = closed = None
    while time.monotonic() < deadline:
        flow = flow or case.hub_flow(title)
        if flow:
            closed = case.hub_closed(flow["flowId"])
            if closed:
                break
        time.sleep(0.4)
    if closing_may_be_missed:
        check(f"[{title}] the hub announced the flow", bool(flow), {"flow": flow})
    else:
        check(f"[{title}] the hub announced the flow and its closing", bool(flow) and bool(closed), {"flow": flow, "closed": closed})
    time.sleep(2.5)  # let the model's closing turn and the session write finish
    notes = case.notes(title)
    return {"flow": flow, "closed": closed or [], "notes": notes, "results": case.tool_results() - results0, "requests": case.requests() - requests0,
            "expect": expect_outcome, "expectRequests": requests}


def assert_flow(case: Case, title: str, facts: dict[str, Any], submits: list[str]) -> None:
    closed, notes = facts["closed"], facts["notes"]
    check(f"[{title}] exactly one closing record with outcome {facts['expect']}", len(closed) == 1 and closed[0]["outcome"] == facts["expect"], closed)
    ops = [n for n in notes if n["what"] in submits and n.get("status") in ("done", "uncertain")]
    check(f"[{title}] the closing record carries the operation id the mod sent", bool(closed) and any(n.get("opId") == closed[0].get("opId") for n in ops), {"closed": closed, "notes": ops})
    check(f"[{title}] the agent got exactly one answer as a tool result", facts["results"] == 1, {"toolResults": facts["results"]})
    check(f"[{title}] the answer cost {facts['expectRequests']} scripted model requests and never a prompt", facts["requests"] == facts["expectRequests"], {"requests": facts["requests"]})


def run_case() -> None:
    case = Case(args.theme, args.size)
    try:
        case.start_fresh()
        dpi = case.app.window.user.GetDpiForWindow(case.app.window.hwnd)
        check(f"[{case.name}] the App window exists and the view reports the ask channel connected", dpi > 0, {"dpi": dpi})
        case.start_hub_probe()

        a = run_flow(case, "native-A", "answered", 2)
        assert_flow(case, "native-A", a, ["submit"])
        check("[native-A] the draft write was acknowledged before the answer", any(n["what"] == "draft" and n.get("status") == "done" for n in a["notes"]), a["notes"])

        b = run_flow(case, "native-B", "cancelled", 1)
        assert_flow(case, "native-B", b, ["cancel"])

        c = run_flow(case, "native-C", "answered", 2)
        assert_flow(case, "native-C", c, ["submit"])
        submits = [n for n in c["notes"] if n["what"] == "submit"]
        check("[native-C] the second submit with the same operation id is a duplicate acknowledgment",
              len(submits) == 2 and submits[0]["opId"] == submits[1]["opId"] and submits[1].get("duplicate") is True and submits[1].get("status") == "done", submits)

        d = run_flow(case, "native-D", "answered", 2, closing_may_be_missed=True)
        try:  # the mod asks `state` until the extension is back; give it time
            case.wait_probe(lambda p: any(n.get("flow") == "native-D" and n["what"] == "state" for n in p.get("notes", [])), "the state note of native-D", 45)
        except RuntimeError:
            pass
        d["notes"] = case.notes("native-D")
        resolved = [n for n in d["notes"] if n["what"] == "state"]
        sent = [n for n in d["notes"] if n["what"] == "submit"]
        # When the connection is cut before the closing record is relayed, the new epoch's snapshot simply lacks the flow;
        # `state` is then the authority (closed by this operation id).
        by_record = bool(d["closed"]) and d["closed"][0]["outcome"] == "answered" and sent and d["closed"][0].get("opId") == sent[0]["opId"]
        by_state = bool(resolved) and resolved[0].get("status") == "closed" and sent and resolved[0].get("closedBy") == sent[0]["opId"]
        check("[native-D] the answer reached the agent exactly once, proven by the closing record or by `state`",
              (by_record or by_state) and d["results"] == 1 and d["requests"] == 2, {"record": d["closed"], "state": resolved, "results": d["results"], "requests": d["requests"]})
        check("[native-D] the cut connection never produced a second answer; an uncertain submit was resolved by state, not repeated",
              len([n for n in d["notes"] if n["what"] == "submit"]) == 1 and (not resolved or resolved[0].get("resolved") == "done"), {"state": resolved, "submit": [n.get("status") for n in d["notes"] if n["what"] == "submit"]})

        # native-E: a draft survives the App (mod) restart because the extension owns it.
        results0, requests0 = case.tool_results(), case.requests()
        case.trigger("native-E")
        case.wait_probe(lambda p: any(n.get("flow") == "native-E" and n["what"] == "waiting for the App restart" for n in p.get("notes", [])), "the draft of native-E", 40)
        flow = case.hub_flow("native-E")
        check("[native-E] the hub shows the draft before the restart", bool(flow) and flow.get("hasDraft") is True, flow)
        case.app.close()
        case.stop_hub_probe()
        time.sleep(1)
        case.start_app_gui_v2(restart=True)
        case.start_hub_probe()
        case.wait_probe(lambda p: any(n.get("flow") == "native-E" and n["what"] == "submit" for n in p.get("notes", [])), "the restarted view to answer native-E", 40)
        time.sleep(3)
        e_flow = case.hub_flow("native-E")
        closed = case.hub_closed(e_flow["flowId"]) if e_flow else []
        notes = case.notes("native-E")
        # The second hub probe may connect after the answer, so the closing record is not required; the mod's own reply is.
        submitted = [n for n in notes if n["what"] == "submit"]
        check("[native-E] the restarted mod found the draft in place and answered once",
              any(n["what"] == "resumed with the draft" and n.get("draftTab") == 2 for n in notes) and len(submitted) == 1
              and submitted[0].get("status") == "done" and (not closed or closed[0]["outcome"] == "answered") and case.tool_results() - results0 == 1,
              {"notes": [n["what"] for n in notes], "closed": closed, "submit": [n.get("status") for n in submitted], "results": case.tool_results() - results0})
        check("[native-E] the answer cost 2 scripted model requests", case.requests() - requests0 == 2, {"requests": case.requests() - requests0})
        case.shot("final")
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:  # Keep the evidence of a failed case.
        check(f"[{case.name}] case completed", False, str(error)[:600])
        try:
            case.shot("failure")
        except Exception:
            pass
    finally:
        case.close()


def main() -> None:
    # Keep the fork App off the network: a local release feed that always says "up to date".
    for kind, body in (("app", {"version": "0.0.1"}), ("core", {"version": "0.0.1", "generation": 0})):
        feed = args.output / "releases" / kind
        feed.mkdir(parents=True, exist_ok=True)
        (feed / "latest.json").write_text(json.dumps(body), encoding="utf-8")
    os.environ["HERDR_RELEASES_URL"] = "file:///" + str((args.output / "releases").resolve()).replace("\\", "/")
    run_case()
    failed = [entry for entry in assert_log if entry["result"] == "FAIL"]
    print(f"{len(assert_log) - len(failed)} passed, {len(failed)} failed", flush=True)
    (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=1), encoding="utf-8")
    sys.exit(1 if failed else 0)


try:
    main()
except SystemExit:
    raise
except BaseException:
    import traceback
    with (args.output / "driver.log").open("a", encoding="utf-8") as _log:
        _log.write("CRASH " + traceback.format_exc())
    raise
