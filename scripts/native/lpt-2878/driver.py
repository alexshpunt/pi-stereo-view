"""Exercise a real ask flow in an isolated native App and its ask peek."""
import importlib.util
import json
import os
from pathlib import Path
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
args, Case, check, capture, assert_log = base.args, base.Case, base.check, base.capture, base.assert_log


def require_control(case: Any, pattern: str) -> None:
    nodes = case.uia_retry(pattern, lambda found: len(found) == 1, 25)
    if len(nodes) != 1:
        raise RuntimeError(f"Expected one control {pattern!r}, found {nodes}")


def shot_element(case: Any, label: str, pattern: str) -> None:
    """Capture the native frame and crop exactly to an accessible element's client bounds."""
    nodes = case.uia_retry(pattern, lambda found: len(found) == 1, 25)
    if len(nodes) != 1:
        raise RuntimeError(f"Expected one crop element {pattern!r}, found {nodes}")
    node = nodes[0]
    case.shot(label, full=True)
    capture.json_file(case.dir / f"uia-{label}.json", case.uia("*"))
    width, height = node["right"] - node["left"], node["bottom"] - node["top"]
    name = f"{case.name}-{label}.png"
    base.wsl("convert", f"{args.guest_output}/native/{name}", "-crop",
             f"{width}x{height}+{node['left']}+{node['top']}", "+repage", f"{args.guest_output}/crops/{name}")


def run_case(theme: str) -> None:
    case = Case(theme, "wide")
    second = None
    title = "First ownership check"
    try:
        case.start_fresh()
        case.geometry()
        case.start_hub_probe()
        results_before = len(case.ask_results())
        first_args = base.ask_arguments(title)
        first_args["questions"][0]["options"][1]["label"] = "First 24 labels"
        case.trigger("ask_user", first_args, lambda: case.hub_flow(title) is not None, "the first ask flow")
        users_before = case.user_messages()
        flow = case.hub_flow(title)
        if not flow:
            raise RuntimeError("The first announced flow disappeared")
        require_control(case, f"Answer {title}")
        shot_element(case, "chat-card-waiting", f"Waiting for answer: {title}")

        # A separate Pi is required: the scripted provider emits one tool call per
        # turn, and the first ask blocks its Pi until it is answered.
        second = Case(theme, "wide")
        second.app = case.app
        second.name = f"{theme}-wide-second"
        second.session = f"{args.runtime}/sessions/{second.name}.jsonl"
        second.probe_log = f"{args.guest_output}/{second.name}-hub.jsonl"
        base.wsl("sh", "-c", 'cp "$1" "$2"', "sh", f"{args.runtime}/seed.jsonl", second.session)
        second_space = f"Second ask form {theme}"
        case.app.do("space.new", name=second_space, tab="Ask", machine="", folder=f"{args.runtime}/work/preview",
                    argv=[args.pi, "--session", second.session, "--model", "lpt2253/scripted"])
        deadline = time.monotonic() + capture.STARTUP_SECONDS
        while time.monotonic() < deadline:
            world = case.app.call("ls")
            terminals = [term for space in world["spaces"] if space["name"] == second_space
                         for tab in space["tabs"] for term in tab["terminals"]]
            if len(terminals) == 1:
                second.pane, second.terminal = terminals[0]["pane"], terminals[0]["terminal"]
                break
            time.sleep(0.2)
        if not second.terminal:
            raise RuntimeError("The second Pi terminal did not open")
        second.await_labels(capture.gui_available, "the second Pi to report GUI v2 capability")
        case.app.do("pane.view", pane=second.pane, view="gui-v2")
        second.await_labels(lambda labels: labels.get("herdr.view") == "gui-v2" and bool(labels.get("herdr.rpc")),
                            "the second GUI v2 view and its RPC socket")
        second.start_hub_probe()
        second_title = "Second ownership check"
        second_args = base.ask_arguments(second_title)
        second_args["questions"][0]["options"][1]["label"] = "Second 24 labels"
        second.trigger("ask_user", second_args, lambda: second.hub_flow(second_title) is not None, "the second ask flow")
        second_flow = second.hub_flow(second_title)
        if not second_flow or case.hub_closed(flow["flowId"]) or second.hub_closed(second_flow["flowId"]):
            raise RuntimeError("Both distinct flows must be pending before opening peek")
        for source, pending in ((case, flow), (second, second_flow)):
            source.await_labels(lambda labels: pending["flowId"] in labels.get("pi.ask.open", ""),
                                "the Herdr open-forms metadata")
        check("Two real Pi sessions have pending forms", True)
        second_results_before = len(second.ask_results())
        require_control(case, f"Answer {second_title}")
        if case.uia("First 24 labels*"):
            raise RuntimeError("The first form is already visible before opening peek")
        capture.json_file(case.dir / "uia-ready.json", case.uia("*"))
        case.app.do("terminal.peek", terminal=case.terminal, view="ask", flowId=flow["flowId"])
        # The underlying current space is the second Pi. Its option has a
        # different accessible name, so this control can only be in the peek.
        require_control(case, "First 24 labels*")
        shot_element(case, "ask-peek", "Question peek")
        require_control(case, "Next form")
        case.click_named("Next form")
        require_control(case, "Second 24 labels*")
        shot_element(case, "ask-peek-second-via-next", "Question peek")
        case.click_named("Previous form")
        require_control(case, "First 24 labels*")
        check("Peek navigation reaches both forms with next and previous", True)
        case.click_named("First 24 labels*")
        require_control(case, "First 24 labels, selected")
        check("Peek accepts a real choice", True)
        case.shot("peek-choice", full=True)
        case.click_named("Next")
        require_control(case, "Submit answers*")
        case.click_named("Submit answers*")
        require_control(case, "Second 24 labels*")
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            if case.hub_closed(flow["flowId"]) and len(case.ask_results()) > results_before:
                break
            time.sleep(0.4)
        case.settle_agent()
        closed = case.hub_closed(flow["flowId"])
        results = case.ask_results()[results_before:]
        check("The real flow closes once as answered", len(closed) == 1 and closed[0].get("outcome") == "answered", closed)
        check("The agent receives the chosen answer once, without an extra user message",
              len(results) == 1 and "24" in results[0] and case.user_messages() == users_before,
              {"results": results, "userMessagesBefore": users_before, "userMessagesAfter": case.user_messages()})
        check("Submitting the first peek leaves the second flow pending",
              not second.hub_closed(second_flow["flowId"]) and len(second.ask_results()) == second_results_before)
        case.click_named("Open chat")
        case.app.do("pane.focus", pane=case.pane)
        time.sleep(1)
        shot_element(case, "chat-card-answered", f"Answered: {title}")
    except Exception as error:
        check("Native scenario completed", False, {"error": str(error), "traceback": traceback.format_exc()})
        try:
            capture.json_file(case.dir / "uia-failure.json", case.uia("*"))
            case.shot("failure", full=True)
        except Exception:
            pass
    finally:
        if second:
            second.stop_hub_probe()
        case.close()


def main() -> None:
    for kind, body in (("app", {"version": "0.0.1"}), ("core", {"version": "0.0.1", "generation": 0})):
        feed = args.output / "releases" / kind
        feed.mkdir(parents=True, exist_ok=True)
        (feed / "latest.json").write_text(json.dumps(body), encoding="utf-8")
    os.environ["HERDR_RELEASES_URL"] = "file:///" + str((args.output / "releases").resolve()).replace("\\", "/")
    for theme in args.themes.split(","):
        run_case(theme)
    (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=2), encoding="utf-8")
    (args.output / "asserts.log").write_text("\n".join(f"{a['result']} {a['check']}" for a in assert_log) + "\n", encoding="utf-8")
    sys.exit(1 if any(a["result"] == "FAIL" for a in assert_log) else 0)


if __name__ == "__main__":
    main()
