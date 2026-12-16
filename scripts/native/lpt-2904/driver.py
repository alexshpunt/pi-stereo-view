"""Capture the real ask peek on a private desktop, in Paper and Ink."""
import ctypes
from ctypes import wintypes
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import traceback
from typing import Any

_spec = importlib.util.spec_from_file_location("lpt2297_driver", Path(__file__).resolve().parent.parent / "lpt-2297" / "driver.py")
if _spec is None or _spec.loader is None:
    raise RuntimeError("Cannot load the native driver helpers")
base = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = base
_spec.loader.exec_module(base)
args, capture, check = base.args, base.capture, base.check


class Case(base.Case):
    def __init__(self, theme: str, size: str) -> None:
        super().__init__(theme, size)
        private = self.dir / "private-home"
        for directory in (private, private / "appdata", private / "pi-agent"):
            directory.mkdir(parents=True, exist_ok=True)
        allowed = {"SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATHEXT"}
        self.app.env = {key: value for key, value in self.app.env.items() if key.upper() in allowed}
        self.app.env.update(HERDR_APP_HOME=str(self.app.profile), LOCALAPPDATA=str(self.dir / "local"),
                            APPDATA=str(private / "appdata"), USERPROFILE=str(private), HOME=str(private),
                            PI_CODING_AGENT_DIR=str(private / "pi-agent"), HC_SESSION=Path(args.runtime).name,
                            HERDR_TEST_INPUT="1", HERDR_RELEASES_URL=os.environ["HERDR_RELEASES_URL"],
                            TEMP=str(private), TMP=str(private), PATH=str(Path(os.environ["WINDIR"]) / "System32"))
        print(f"[{self.name}] isolated App environment: {', '.join(sorted(self.app.env))}", flush=True)

    def open_session(self) -> None:
        base.wsl("sh", "-c", 'mkdir -p "$1/sessions" && cp "$2" "$3"', "sh", args.runtime, f"{args.runtime}/seed.jsonl", self.session)
        space_name = f"LPT-2904 {self.name}"
        self.app.do("space.new", name=space_name, tab="Ask", machine="", folder=f"{args.runtime}/work/preview",
                    argv=[args.pi, "--session", self.session, "--model", "lpt2253/scripted"])
        deadline = time.monotonic() + capture.STARTUP_SECONDS
        while time.monotonic() < deadline:
            world = self.app.call("ls")
            terminals = [term for space in world["spaces"] if space["name"] == space_name
                         for tab in space["tabs"] for term in tab["terminals"]]
            if len(terminals) == 1:
                self.pane, self.terminal = terminals[0]["pane"], terminals[0]["terminal"]
                return
            time.sleep(0.2)
        raise RuntimeError(f"Pi did not open in {space_name}")


def require(case: Case, pattern: str) -> dict[str, Any]:
    nodes = case.uia_retry(pattern, lambda found: len(found) == 1, 25)
    if len(nodes) != 1:
        raise RuntimeError(f"Expected one control {pattern!r}, found {nodes}")
    return nodes[0]


def snapshot(case: Case, label: str) -> None:
    peek = require(case, "Question peek")
    capture.json_file(case.dir / f"uia-{label}.json", case.uia("*"))
    width, height = peek["right"] - peek["left"], peek["bottom"] - peek["top"]
    name = f"{case.name}-{label}.png"
    frame = case.shots / name
    try:
        case.app.shot(frame)
        base.wsl("convert", f"{args.guest_output}/native/{name}", "-crop",
                 f"{width}x{height}+{peek['left']}+{peek['top']}", "+repage", f"{args.guest_output}/crops/{name}", timeout=90)
    finally:
        frame.unlink(missing_ok=True)


def wait_editor_focus(case: Case, peek: dict[str, Any]) -> dict[str, Any]:
    window = case.app.window
    command = """
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$node = [Windows.Automation.AutomationElement]::FocusedElement
if ($null -eq $node) { exit 0 }
$element = $node.Current
$b = $element.BoundingRectangle
@{ pid = $element.ProcessId; type = $element.ControlType.ProgrammaticName; name = $element.Name;
   left = [int]$b.Left; top = [int]$b.Top; right = [int]$b.Right; bottom = [int]$b.Bottom } | ConvertTo-Json -Compress
"""
    deadline = time.monotonic() + 25
    last: dict[str, Any] = {}
    while time.monotonic() < deadline:
        result = subprocess.run([str(base.POWERSHELL), "-NoProfile", "-NonInteractive", "-Command", command],
                                check=True, capture_output=True, text=True, encoding="utf-8", timeout=40,
                                creationflags=subprocess.CREATE_NO_WINDOW)
        if result.stdout.strip():
            last = json.loads(result.stdout)
            low = wintypes.POINT(last["left"], last["top"])
            high = wintypes.POINT(last["right"], last["bottom"])
            if not window.user.ScreenToClient(window.hwnd, ctypes.byref(low)) or not window.user.ScreenToClient(window.hwnd, ctypes.byref(high)):
                raise ctypes.WinError(ctypes.get_last_error())
            last.update(left=low.x, top=low.y, right=high.x, bottom=high.y)
            if (last["pid"] == window.pid and last["type"] == "ControlType.Edit"
                    and peek["left"] <= low.x < high.x <= peek["right"]
                    and peek["top"] <= low.y < high.y <= peek["bottom"]):
                return last
        time.sleep(0.2)
    raise RuntimeError(f"Editor did not mount and focus inside the peek: {last}")


def question(number: int, context: str = "") -> dict[str, Any]:
    item = {"id": f"q{number}", "label": f"Q{number}", "prompt": f"What should happen for question {number}?", "type": "single",
            "options": [{"value": "alpha", "label": f"Alpha {number}", "recommended": True, "description": "Recommended choice"},
                        {"value": "beta", "label": f"Beta {number}"}, {"value": "gamma", "label": f"Gamma {number}"}]}
    if context:
        item["context"] = context
    return item


def scenarios() -> list[tuple[str, list[dict[str, Any]]]]:
    short = "Six lines of context:\nFirst point.\nSecond point.\nThird point.\nFourth point.\nFifth point."
    long = "# Detailed spec\n\n| Key | Value |\n| --- | --- |\n| Render | Table marker |\n\n```js\nconst marker = 'code block';\n```\n\n" + "\n\n".join(f"Paragraph {i:03d}: The context must scroll independently of the answers." for i in range(1, 101))
    return [("short", [question(1, short), question(2)]), ("no-context", [question(1), question(2)]),
            ("long-markdown", [question(1, long), question(2)]),
            ("three", [question(1, short), question(2), question(3)]),
            ("single-150ms", [question(1)]), ("single-focus", [question(1)])]


def wait_result(case: Case, flow: dict[str, Any], before: int, expected: list[str]) -> None:
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        closed = case.hub_closed(flow["flowId"])
        results = case.ask_results()[before:]
        if closed and results:
            check(f"[{case.name}] answer reaches the real Pi exactly once", len(closed) == 1 and closed[0].get("outcome") == "answered" and len(results) == 1 and all(value in results[0] for value in expected), {"closed": closed, "results": results})
            case.settle_agent()
            return
        time.sleep(0.4)
    raise RuntimeError("The answer did not reach Pi")


def open_peek(case: Case, name: str, questions: list[dict[str, Any]]) -> tuple[dict[str, Any], int]:
    title = f"LPT-2904 {name}"
    before = len(case.ask_results())
    case.trigger("ask_user", {"title": title, "questions": questions}, lambda: case.hub_flow(title) is not None, title)
    flow = case.hub_flow(title)
    if not flow:
        raise RuntimeError("The ask flow disappeared")
    case.await_labels(lambda labels: flow["flowId"] in labels.get("pi.ask.open", ""), "open form metadata")
    case.app.do("terminal.peek", terminal=case.terminal, view="ask", flowId=flow["flowId"])
    require(case, "Alpha 1*")
    snapshot(case, name)
    return flow, before


def run_scenario(case: Case, name: str, questions: list[dict[str, Any]]) -> None:
    flow, before = open_peek(case, name, questions)
    check(f"[{case.name}] {name}: context visibility", bool(case.uia("Question context")) == (name in ("short", "long-markdown", "three")))
    if name == "long-markdown":
        context = require(case, "Question context")
        x, y = (context["left"] + context["right"]) // 2, (context["top"] + context["bottom"]) // 2
        window = case.app.window
        point = wintypes.POINT(x, y)
        if window.owner(window.hwnd) != window.pid or not window.user.ClientToScreen(window.hwnd, ctypes.byref(point)):
            raise RuntimeError("Refusing wheel input: test window ownership or coordinates failed")
        window.post(0x0200, 0, x, y)
        if not window.user.PostMessageW(window.hwnd, 0x020A, ((-720 & 0xFFFF) << 16), (point.x & 0xFFFF) | ((point.y & 0xFFFF) << 16)):
            raise ctypes.WinError(ctypes.get_last_error())
        time.sleep(1)
        snapshot(case, "long-markdown-scrolled")
        require(case, "Gamma 1*")
        require(case, "Next")
    if name == "three":
        case.click_named("Alpha 1*")
        case.click_named("Q2")
        case.click_named("Beta 2*")
        case.click_named("Q3")
        require(case, "Alpha 3*")
        snapshot(case, "three-q3")
        case.click_named("Gamma 3*")
        reviews = case.uia_retry("Review", lambda found: len(found) >= 1, 25)
        if not reviews:
            raise RuntimeError("The Review control is missing")
        button = max(reviews, key=lambda node: node["top"])
        case.app.window.click(((button["left"] + button["right"]) // 2, (button["top"] + button["bottom"]) // 2))
        require(case, "Send")
        snapshot(case, "three-review")
        case.click_named("Send")
        wait_result(case, flow, before, ["Alpha 1", "Beta 2", "Gamma 3"])
        return
    if name in ("single-150ms", "single-focus"):
        check(f"[{case.name}] {name}: single question has no review tab or skip", not case.uia("Review") and not case.uia("Skip"))
        peek = require(case, "Question peek")
        other = require(case, "Write your own answer")
        point = ((other["left"] + other["right"]) // 2, (other["top"] + other["bottom"]) // 2)
        case.app.window.click(point)
        clicked = time.monotonic()
        if name == "single-focus":
            focused = wait_editor_focus(case, peek)
            print(f"[{case.name}] {name}: focused mounted editor {focused}", flush=True)
        else:
            time.sleep(max(0, clicked + 0.150 - time.monotonic()))
        elapsed_ms = (time.monotonic() - clicked) * 1000
        case.type_text("custom native answer")
        print(f"[{case.name}] {name}: first input after click {elapsed_ms:.1f} ms", flush=True)
        case.key("escape")
        snapshot(case, f"{name}-custom")
        case.click_named("Send")
        wait_result(case, flow, before, ["custom native answer"])
        return
    case.click_named("Cancel")
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline and not case.hub_closed(flow["flowId"]):
        time.sleep(0.3)
    check(f"[{case.name}] {name}: cancelled", bool(case.hub_closed(flow["flowId"])))
    case.settle_agent()


def run_case(theme: str) -> None:
    case = Case(theme, "wide")
    try:
        case.start_fresh()
        case.geometry()
        case.start_hub_probe()
        for name, questions in scenarios():
            run_scenario(case, name, questions)
    except Exception as error:
        check(f"[{case.name}] native scenario completed", False, {"error": str(error), "traceback": traceback.format_exc()})
        if case.terminal:
            try:
                screen = base.wsl(f"{args.runtime}/bin/hc", "read", case.terminal, timeout=20)
                (case.dir / "terminal-failure.txt").write_text(screen, encoding="utf-8")
            except Exception as diagnostic_error:
                print(f"Terminal diagnostics failed: {diagnostic_error}", flush=True)
        try:
            snapshot(case, "failure")
        except Exception:
            pass
    finally:
        case.close()


def main() -> None:
    # The base harness seeds with a flat extension; the current App installs its own managed revision.
    base.wsl("rm", "-rf", f"{args.runtime}/agent/extensions/herdr-orchestration")
    for kind, body in (("app", {"version": "0.0.1"}), ("core", {"version": "0.0.1", "generation": 0})):
        feed = args.output / "releases" / kind
        feed.mkdir(parents=True, exist_ok=True)
        (feed / "latest.json").write_text(json.dumps(body), encoding="utf-8")
    os.environ["HERDR_RELEASES_URL"] = "file:///" + str((args.output / "releases").resolve()).replace("\\", "/")
    configure = capture.configure
    capture.LAYOUT = "personal"
    plugins = args.output.parent / "lpt2904-plugins"

    def configure_with_composer(profile: Path, runtime: str, distro: str, appearance: str) -> None:
        configure(profile, runtime, distro, appearance)
        capture.json_file(profile / "quota-profiles.json", {"profiles": []})
        layout = json.loads((plugins / "layouts/personal.json").read_text(encoding="utf-8"))
        sidebar = next(child for child in layout["children"] if child["id"] == "sidebar")
        lists = next(child for child in sidebar["children"] if child["id"] == "sidebar-lists")
        assert len(lists["children"]) == 1 and lists["children"][0]["content"]["mod"] == "project-spaces"
        sidebar["children"].remove(lists)
        capture.json_file(profile / "layouts/personal.json", layout)
        # Copy project-specific layout mods only; the App supplies its built-in mods.
        mods = ("project-chrome", "project-tabs", "project-pane", "project-status", "project-toast")
        for mod in mods:
            shutil.copytree(plugins / "mods" / mod, profile / "mods" / mod)
        assert not (profile / "mods/project-spaces").exists()
        shutil.copytree(args.output / "stage/mods/stereo-view/paste-composer", profile / "mods/paste-composer")
    capture.configure = configure_with_composer
    for theme in args.themes.split(","):
        run_case(theme)
    (args.output / "asserts.json").write_text(json.dumps(base.assert_log, indent=2), encoding="utf-8")
    (args.output / "asserts.log").write_text("\n".join(f"{a['result']} {a['check']}" for a in base.assert_log) + "\n", encoding="utf-8")
    sys.exit(1 if any(a["result"] == "FAIL" for a in base.assert_log) else 0)


if __name__ == "__main__":
    main()
