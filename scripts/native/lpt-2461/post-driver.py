"""Post-fix native LPT-2461 scenarios; run via lpt-2297/run.sh --driver.

Each theme/width starts an isolated App and exercises four synthetic blocking forms
on a private copy of a real session. Captures contain only the visible form, never
the private session or the full frame. Closed forms have no safe crop: their outcome
is recorded from the hub instead of capturing whatever private history replaces them.
"""

import importlib.util
import json
from pathlib import Path
import sys
import time
from typing import Any

base_path = Path(__file__).resolve().parent.parent / "lpt-2297" / "driver.py"
spec = importlib.util.spec_from_file_location("lpt2297_driver", base_path)
if spec is None or spec.loader is None:
    raise RuntimeError(f"Cannot load native harness: {base_path}")
base = importlib.util.module_from_spec(spec)
sys.modules["lpt2297_driver"] = base
spec.loader.exec_module(base)


def crop_form(case: Any, label: str, bottom_control: str) -> None:
    """Keep the form only; delete the transient full-window image even on failure."""
    header = case.uia_retry("Cancel blocking form", lambda boxes: len(boxes) == 1, 8)
    footer = case.uia_retry(bottom_control, lambda boxes: len(boxes) == 1, 8)
    if len(header) != 1 or len(footer) != 1:
        raise RuntimeError(f"Cannot crop {label}: form boundaries are not visible")
    frame = case.shots / f"{case.name}-{label}-temporary.png"
    crop = case.crops / f"{case.name}-{label}.png"
    try:
        case.app.shot(frame)
        guest_frame = f"{base.args.guest_output}/native/{frame.name}"
        width, height = (int(value) for value in base.wsl("identify", "-format", "%w %h", guest_frame).split())
        activity_width = min(width, round((case.width + base.DIVIDER_DIP) * case.scale))
        left = width - activity_width
        top = max(0, header[0]["top"] - round(18 * case.scale))
        bottom = min(height, footer[0]["bottom"] + round(14 * case.scale))
        if bottom <= top or header[0]["left"] < left or footer[0]["right"] > width:
            raise RuntimeError(f"Cannot crop {label}: invalid form geometry")
        base.wsl("convert", guest_frame, "-crop", f"{activity_width}x{bottom - top}+{left}+{top}", "+repage",
                 f"{base.args.guest_output}/crops/{crop.name}")
    finally:
        frame.unlink(missing_ok=True)


def open_form(case: Any, title: str) -> str:
    case.trigger("ask_user", base.ask_arguments(title), lambda: case.hub_flow(title) is not None, f"{title} announced")
    case.wait_probe(base.form_open, f"{title} visible", 25)
    flow = case.hub_flow(title)
    if not flow:
        raise RuntimeError(f"Missing flow for {title}")
    return flow["flowId"]


def choose_and_review(case: Any) -> None:
    case.click_named("12 labels*")
    case.wait_probe(lambda p: base.ask_state(p).get("answered") == 1, "choice recorded", 10)
    case.click_named("Next")
    case.wait_probe(lambda p: base.ask_state(p).get("step") == 1, "Review", 10)


def write_question_note(case: Any) -> None:
    case.click_named("Add question note")
    # Depending on the available editor host, the note is in the composer or in the form.
    if not case.uia_retry("Save*", bool, 12):
        raise RuntimeError("The question note editor did not open")
    case.type_text("Check the east bench first.")
    case.click_named("Save*")
    if not case.uia_retry("Edit question note", bool, 8):
        raise RuntimeError("The typed question note was not saved")


def closed_once(case: Any, flow_id: str, outcome: str, label: str, results_before: int) -> None:
    deadline = time.monotonic() + 30
    closed: list[dict[str, Any]] = []
    while time.monotonic() < deadline:
        closed = case.hub_closed(flow_id)
        if closed:
            break
        time.sleep(0.4)
    time.sleep(0.8)
    closed = case.hub_closed(flow_id)
    base.check(f"[{case.name}] {label}: exactly one {outcome} close", len(closed) == 1 and closed[0].get("outcome") == outcome,
               {"count": len(closed), "outcomes": [record.get("outcome") for record in closed]})
    case.wait_probe(base.form_closed, f"{label} form closes", 15)
    case.settle_agent()
    if outcome == "cancelled":
        results = case.ask_results()[results_before:]
        result = results[0] if len(results) == 1 else ""
        # Pi prepends the tool name and a random id, which can itself contain an answer such as "12".
        header, separator, body = result.partition("\n")
        cancelled_only = bool(separator) and header.startswith("ask_user [") and body == "User cancelled the ask flow"
        base.check(f"[{case.name}] {label}: cancellation carries no answer", len(results) == 1 and cancelled_only,
                   {"count": len(results), "cancelled_only": cancelled_only, "result": result[:300]})


def assert_confirmation(case: Any, flow_id: str, guard: str, label: str) -> None:
    probe = case.wait_probe(lambda p: base.ask_state(p).get("guard") == guard, f"{label} confirmation", 10)
    closed = case.hub_closed(flow_id)
    base.check(f"[{case.name}] {label}: first press confirms without cancelling", base.form_open(probe) and not closed,
               {"guard": base.ask_state(probe).get("guard"), "closed": len(closed)})


def run_case(theme: str, size: str) -> None:
    case = base.Case(theme, size)
    try:
        case.start_fresh()
        case.geometry()
        case.start_hub_probe()
        case.wait_probe(lambda p: p.get("rows", 0) >= 10, "seeded history", 60)
        case.requests0 = case.requests()

        title = "Confirm the print run - submit"
        results_before = len(case.ask_results())
        flow_id = open_form(case, title)
        choose_and_review(case)
        crop_form(case, "review-before-submit", "Submit answers*")
        case.click_named("Submit answers*")
        closed_once(case, flow_id, "answered", "Submit first press", results_before)
        results = case.ask_results()[results_before:]
        body = results[0].partition("\n")[2] if len(results) == 1 else ""
        base.check(f"[{case.name}] Submit: one real tool result carries the chosen value", len(results) == 1 and "12" in body,
                   {"count": len(results), "has_value": "12" in body})
        print(f"[{case.name}] No post-submit crop: closed form is replaced by private session history.", flush=True)

        results_before = len(case.ask_results())
        flow_id = open_form(case, "Confirm the print run - choice cancel")
        choose_and_review(case)
        crop_form(case, "choice-before-cancel", "Cancel form*")
        case.click_named("Cancel form*")
        closed_once(case, flow_id, "cancelled", "choice-only Cancel first press", results_before)
        print(f"[{case.name}] No post-cancel crop: closed form is replaced by private session history.", flush=True)

        results_before = len(case.ask_results())
        flow_id = open_form(case, "Confirm the print run - typed cancel")
        case.click_named("12 labels*")
        write_question_note(case)
        case.click_named("Next")
        case.wait_probe(lambda p: base.ask_state(p).get("step") == 1, "typed Review", 10)
        case.click_named("Cancel form*")
        assert_confirmation(case, flow_id, "review:cancel", "typed Cancel")
        crop_form(case, "typed-cancel-confirm", "Confirm cancel*")
        case.click_named("Confirm cancel*")
        closed_once(case, flow_id, "cancelled", "typed Cancel confirmation", results_before)

        results_before = len(case.ask_results())
        flow_id = open_form(case, "Confirm the print run - header dismiss")
        case.click_named("12 labels*")
        write_question_note(case)
        case.click_named("Cancel blocking form")
        assert_confirmation(case, flow_id, "dismiss", "typed header dismiss")
        crop_form(case, "header-dismiss-confirm", "Next")
        case.click_named("Cancel blocking form")
        closed_once(case, flow_id, "cancelled", "typed header dismiss confirmation", results_before)
    finally:
        case.close()


def main() -> None:
    for kind, body in (("app", {"version": "0.0.1"}), ("core", {"version": "0.0.1", "generation": 0})):
        feed = base.args.output / "releases" / kind
        feed.mkdir(parents=True, exist_ok=True)
        (feed / "latest.json").write_text(json.dumps(body), encoding="utf-8")
    base.os.environ["HERDR_RELEASES_URL"] = "file:///" + str((base.args.output / "releases").resolve()).replace("\\", "/")
    try:
        for theme in base.args.themes.split(","):
            for size in base.args.sizes.split(","):
                run_case(theme, size)
    finally:
        (base.args.output / "asserts.json").write_text(json.dumps(base.assert_log, indent=2), encoding="utf-8")
    failed = [entry for entry in base.assert_log if entry["result"] == "FAIL"]
    print(f"{len(base.assert_log) - len(failed)} passed, {len(failed)} failed", flush=True)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
