"""Capture Plannotator communication in a private native App using synthetic history."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import time
import traceback

_spec = importlib.util.spec_from_file_location("lpt2828_driver", Path(__file__).resolve().parent.parent / "lpt-2828" / "driver.py")
if _spec is None or _spec.loader is None:
    raise RuntimeError("Cannot load the native driver helpers")
helpers = importlib.util.module_from_spec(_spec)
sys.modules["lpt2828_driver"] = helpers
_spec.loader.exec_module(helpers)
base = helpers.base
args, Case, check, capture, assert_log = base.args, base.Case, base.check, base.capture, base.assert_log


def click_in_chat(case, name):
    node, _ = helpers.first_in_chat(case, name)
    case.app.window.click(((node["left"] + node["right"]) // 2, (node["top"] + node["bottom"]) // 2))


def run_case(theme):
    case = Case(theme, "wide")
    approval = "Review from you: Approved*7 files*"
    feedback = "Review from you: Feedback, 2 comments*throughput-monitoring.md*"
    try:
        case.start_fresh()
        case.geometry()
        # The dock probe does not include Chat layout metrics. Wait for the
        # fixture's real accessible disclosure in the Chat viewport instead.
        chat = case.uia_retry("Chat history", lambda nodes: len(nodes) == 1, 15)
        if len(chat) != 1:
            raise RuntimeError(f"Expected a Chat history viewport, got {chat}")
        capture.json_file(case.dir / "uia-ready.json", case.uia_retry("*", bool, 15))
        try:
            helpers.first_in_chat(case, approval + ", collapsed")
        except RuntimeError:
            # Diagnostic fallback only: fixed fixture and wide frame. The approval
            # line is approximately 200 DIP right and 497 DIP below the Chat viewport's top-left
            # in the saved folded frame. A later visual review must confirm the click.
            case.shot("coordinate-folded", full=True)
            box = chat[0]
            case.app.window.click((box["left"] + round(200 * case.scale), box["top"] + round(497 * case.scale)))
            time.sleep(1)
            case.shot("coordinate-open", full=True)
            # With left-aligned +2 the expected point is near 130,598 DIP
            # from the viewport origin. These are fixture-specific diagnostics,
            # not assertions about arbitrary chat geometry.
            case.app.window.click((box["left"] + round(130 * case.scale), box["top"] + round(598 * case.scale)))
            time.sleep(1)
            case.shot("coordinate-more", full=True)
            # Reopen the private view so approval's expanded height cannot move
            # the feedback line away from its folded-fixture position.
            case.app.close()
            case.start_app_gui_v2(restart=True)
            case.geometry()
            chat = case.uia_retry("Chat history", lambda nodes: len(nodes) == 1, 15)
            if len(chat) != 1:
                raise RuntimeError(f"Expected a Chat history viewport after restart, got {chat}")
            box = chat[0]
            case.shot("coordinate-feedback-folded", full=True)
            case.app.window.click((box["left"] + round(200 * case.scale), box["top"] + round(547 * case.scale)))
            time.sleep(1)
            case.shot("coordinate-feedback-open", full=True)
            case.app.close()
            case.start_app_gui_v2(restart=True)
            case.geometry()
            chat = case.uia_retry("Chat history", lambda nodes: len(nodes) == 1, 15)
            if len(chat) != 1:
                raise RuntimeError(f"Expected a Chat history viewport after restart, got {chat}")
            box = chat[0]
            case.shot("coordinate-communication-group-folded", full=True)
            case.app.window.click((box["left"] + round(200 * case.scale), box["top"] + round(598 * case.scale)))
            time.sleep(1)
            case.shot("coordinate-communication-group-open", full=True)
            # The private fixture steers a real Pi turn with a decision, then
            # holds the next model request so the live group can be inspected.
            case.trigger("bash", {"command": "printf LPT2861_LIVE_MARKER; sleep 2"},
                         lambda: any("Plannotator: live-review.md" in json.dumps(entry) for entry in case.session_lines()),
                         "the live Plannotator steer")
            time.sleep(2)
            # Establish a known away position before the comparison frame.
            case.app.window.post(0x0200, 0, 3, 3)
            time.sleep(1)
            case.shot("live-working-candidate", full=True)
            # Fixed physical coordinates for this private wide fixture; the
            # saved frame must be visually checked for the hovered target.
            case.app.window.post(0x0200, 0, 400, 1175)  # WM_MOUSEMOVE
            time.sleep(1)
            case.shot("live-working-hover-candidate", full=True)
            case.app.window.post(0x0200, 0, 3, 3)
            raise RuntimeError("UIA disclosure unavailable; coordinate frames require visual review")
        case.click_named("Hide History")
        helpers.first_in_chat(case, approval + ", collapsed")
        check(f"[{theme}] approval is a collapsed communication line", True)
        case.shot("folded", full=True)
        click_in_chat(case, approval + ", collapsed")
        helpers.first_in_chat(case, approval + ", expanded")
        helpers.first_in_chat(case, "Show 2 more files")
        case.shot("approval-open", full=True)
        click_in_chat(case, "Show 2 more files")
        time.sleep(0.7)
        check(f"[{theme}] remaining files expand in place", not case.uia("Show 2 more files"))
        case.shot("approval-more", full=True)
        click_in_chat(case, approval + ", expanded")
        helpers.first_in_chat(case, approval + ", collapsed")
        click_in_chat(case, feedback + ", collapsed")
        helpers.first_in_chat(case, feedback + ", expanded")
        case.shot("feedback-open", full=True)
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:
        check(f"[{theme}] native scenario completed", False, {"error": str(error), "traceback": traceback.format_exc()})
        try:
            capture.json_file(case.dir / "uia-failure.json", case.uia("*"))
        except Exception:
            pass
        try:
            case.shot("failure", full=True)
            capture.json_file(case.dir / "final-probe.json", case.probe())
        except Exception:
            pass
    finally:
        case.close()


def main():
    for kind, body in (("app", {"version": "0.0.1"}), ("core", {"version": "0.0.1", "generation": 0})):
        feed = args.output / "releases" / kind
        feed.mkdir(parents=True, exist_ok=True)
        (feed / "latest.json").write_text(json.dumps(body), encoding="utf-8")
    os.environ["HERDR_RELEASES_URL"] = "file:///" + str((args.output / "releases").resolve()).replace("\\", "/")
    for theme in ("paper", "ink"):
        run_case(theme)
    (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=2), encoding="utf-8")
    (args.output / "asserts.log").write_text("\n".join(f"{a['result']} {a['check']}" for a in assert_log) + "\n", encoding="utf-8")
    sys.exit(1 if any(a["result"] == "FAIL" for a in assert_log) else 0)


if __name__ == "__main__":
    main()
