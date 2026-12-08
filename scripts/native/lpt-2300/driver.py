"""LPT-2300 native driver: the ask_user background queue in GUI v2, in a fresh isolated Herdr App.

It reuses the LPT-2297 harness (scripts/native/lpt-2297: `Case`, the probe readers, the posted clicks and `ui.key` keys, the hub
probe) and runs a different chain per theme x size. Start it with `run.sh --driver scripts/native/lpt-2300/driver.py`. Every case
owns a fresh App profile and the run's own Core; input goes only to the window of the process this script started. The
questions are synthetic (the accepted mockup's fixtures: "Greenhouse opening plan", "Opening report", "Confirm the print run").

Visual part (every theme x size; frames in OUT/crops):
  queued          a background form is the dock's occupant: the pending pill "2 pending" and the "Put questions aside" icon
  queued-list     the pill's list: the open form
  queued-focus    keyboard focus on the pill (Tab through the App's test surface)
  aside           "Put questions aside": the strip "2 pending questions - Resume questions", the terminals beside it
  blocking-pending  a blocking form arrives while the queue is aside: its pill still counts the pending questions (mockup case 11)
  blocking-list   the pill's list: the blocking form is Open, the queued one Aside
  blocking-focus  keyboard focus on the pill of the blocking form
  queued-three    a second background form queued behind the first: "3 pending", list with Open and Queued
  hidden          (wide only) Activity hidden: the queue form above the composer
Functional part (the first case only): put aside releases a running wait as a deferred result and wakes nobody; answering the
last form of a wait completes it with the answers and no duplicate message; answering while the agent is idle wakes it once; a
cancel without a comment wakes nobody; a cut connection keeps the form and the answer arrives once; an App restart with a form
put aside brings the queue back with its drafts.
"""

import importlib.util
import json
import sys
import time
from pathlib import Path
from typing import Any, Callable

_base_path = Path(__file__).resolve().parent.parent / "lpt-2297" / "driver.py"
_spec = importlib.util.spec_from_file_location("lpt2297_driver", _base_path)
base = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
sys.modules["lpt2297_driver"] = base
_spec.loader.exec_module(base)  # type: ignore[union-attr]

args, wsl, capture = base.args, base.wsl, base.capture
Case, check, ask_state, terminals_state, occupant = base.Case, base.check, base.ask_state, base.terminals_state, base.occupant
form_open, assert_log = base.form_open, base.assert_log

# Hidden Activity uses the wide column when reopened. Capture the full Chat pane in these cases.
capture.SIZES["hidden"] = capture.SIZES["wide"]


class QueueCase(Case):
    def shot(self, label: str, full: bool = False) -> Path:
        return super().shot(label, full or self.size == "hidden")

OPENING = {"title": "Greenhouse opening plan", "questions": [
    {"id": "bench", "label": "Bench", "prompt": "Which bench should open first?", "type": "single",
     "context": "BENCH   FREE  LABEL\nEast      12  missing\nWest       8  ready\n\nEast: wide aisle\nWest: near the misting station",
     "options": [{"value": "west", "label": "Open the west bench", "recommended": True, "description": "ready now"},
                 {"value": "east", "label": "Open the east bench"}, {"value": "none", "label": "Keep both closed"}]},
    {"id": "signage", "label": "Signage", "prompt": "What should go on the opening sign?", "type": "multi",
     "context": "The sign has space for three short lines. Visitors enter from the west aisle.",
     "options": [{"value": "hours", "label": "Opening hours", "recommended": True, "description": "useful at the entrance"},
                 {"value": "aisle", "label": "Aisle directions"}, {"value": "water", "label": "Watering reminder"}]}]}


def report(title: str) -> dict[str, Any]:
    return {"title": title, "questions": [
        {"id": "report", "label": "Report", "prompt": "Who should get the opening report?", "type": "multi",
         "options": [{"value": "lead", "label": "Greenhouse lead"}, {"value": "volunteers", "label": "Morning volunteers"},
                     {"value": "session", "label": "Keep it in the session"}]}]}


def background(form: dict[str, Any]) -> dict[str, Any]:
    return {**form, "background": True}


# --- what the agent and the hub did ---------------------------------------------------------------------------------------

def tool_results(case: Any, name: str) -> list[str]:
    results = []
    for line in case.session_lines():
        message = line.get("message") or {}
        if message.get("role") == "toolResult" and message.get("toolName") == name:
            content = message.get("content")
            results.append(content if isinstance(content, str) else "".join(b.get("text", "") for b in content or [] if isinstance(b, dict)))
    return results


def answer_messages(case: Any) -> int:
    """Background-answer messages of the saved session (a quiet cancel is one too, but never wakes the agent)."""
    return sum(1 for line in case.session_lines() if line.get("customType") == "ask:background-answer")


class Mark:
    """The agent's counters at one moment: model requests, saved user messages, answer messages, tool results."""

    def __init__(self, case: Any):
        self.case = case
        self.requests = case.requests()
        self.users = case.user_messages()
        self.answers = answer_messages(case)
        self.asks = len(tool_results(case, "ask_user"))
        self.waits = len(tool_results(case, "wait_for_answers"))

    def model_requests(self) -> int:
        return self.case.requests() - self.requests

    def new_asks(self) -> list[str]:
        return tool_results(self.case, "ask_user")[self.asks:]

    def new_waits(self) -> list[str]:
        return tool_results(self.case, "wait_for_answers")[self.waits:]


def settle(case: Any, since: Mark, requests: int, quiet: float = 3.0, timeout: float = 25) -> int:
    """Wait for `requests` model requests since the mark, then stay quiet for a while to see whether more come. Returns the total."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline and since.model_requests() < requests:
        time.sleep(0.3)
    time.sleep(quiet)
    return since.model_requests()


def flow_id(case: Any, title: str) -> str | None:
    flow = case.hub_flow(title)
    return flow["flowId"] if flow else None


def on_surface(case: Any, title: str) -> Callable[[dict[str, Any]], bool]:
    def predicate(probe: dict[str, Any]) -> bool:
        wanted = flow_id(case, title)
        return wanted is not None and form_open(probe) and ask_state(probe).get("flowId") == wanted
    return predicate


def closed_once(case: Any, title: str, outcome: str, timeout: float = 30) -> list[dict[str, Any]]:
    wanted = flow_id(case, title)
    deadline = time.monotonic() + timeout
    closed: list[dict[str, Any]] = []
    while time.monotonic() < deadline and wanted:
        closed = case.hub_closed(wanted)
        if closed:
            break
        time.sleep(0.4)
    time.sleep(1.0)
    return case.hub_closed(wanted) if wanted else closed


def strip_state(probe: dict[str, Any]) -> dict[str, Any]:
    return occupant(probe, "ask-queue")


def queue_of(probe: dict[str, Any]) -> dict[str, Any]:
    return ask_state(probe).get("queue") or strip_state(probe)


def count_named(case: Any, pattern: str, timeout: float = 8) -> int:
    return len(case.uia_retry(pattern, bool, timeout))


def absent(case: Any, pattern: str) -> bool:
    time.sleep(0.6)
    return not case.uia(pattern)


def inside_pane(case: Any, label: str, probe: dict[str, Any], patterns: tuple[str, ...]) -> None:
    """Every named control lies inside the pane (in Activity: inside the Activity column)."""
    width = case.client_width()
    pane_left = 0 if probe.get("placement") == "chat" else width - round(case.width * case.scale)
    boxes = [box for pattern in patterns for box in case.uia_retry(pattern, bool, 4)]
    outside = [box for box in boxes if box["left"] < pane_left - 1 or box["right"] > width + 1]
    check(f"[{case.name}] {label}: every control lies inside the pane (no overflow)", bool(boxes) and not outside,
          {"controls": len(boxes), "pane": [pane_left, width], "outside": outside[:3]})


# --- driving the form ------------------------------------------------------------------------------------------------------

def tab_to_pill(case: Any) -> list[str]:
    # The wide pill comes before the question arrows in focus order; at 280 it comes right after them.
    case.click_named("Previous question")
    case.click_named("Next question")
    trail = []
    for _ in range(5):
        case.key("tab" if case.size == "280" else "shift-tab")
        trail.append(case.focused_id())
        if trail[-1] == "rpc-ask-queue":
            break
    return trail

def next_step(case: Any, step: int) -> None:
    case.click_named("Next")
    case.wait_probe(lambda p: ask_state(p).get("step") == step, f"step {step}", 10)


def confirm(case: Any, button: str, guard: str, final: str) -> None:
    """A guarded button: the first press only asks to confirm, the second acts."""
    case.click_named(button)
    case.wait_probe(lambda p: ask_state(p).get("guard") == guard, f"the {guard} confirmation", 10)
    case.click_named(final)


def answer_report(case: Any, option: str = "Greenhouse lead*") -> None:
    """The one-question multi form: pick, Next, Review, Submit twice."""
    case.click_named(option)
    case.wait_probe(lambda p: ask_state(p).get("answered") == 1, "the pick", 10)
    next_step(case, 1)
    confirm(case, "Submit answers*", "review:submit", "Confirm submit*")


def answer_opening(case: Any) -> None:
    """The two-question form: west bench, Opening hours, Review, Submit twice."""
    if ask_state(case.probe()).get("answered") != 1:   # the visual part already chose it: a second click would clear it
        case.click_named("Open the west bench*")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 1, "the pick", 10)
    next_step(case, 1)
    case.click_named("Opening hours*")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 2, "the second pick", 10)
    next_step(case, 2)
    confirm(case, "Submit answers*", "review:submit", "Confirm submit*")


def cancel_report(case: Any) -> None:
    case.click_named("Greenhouse lead*")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 1, "the pick", 10)
    next_step(case, 1)
    confirm(case, "Cancel form*", "review:cancel", "Confirm cancel*")


def draft_saved(case: Any, title: str, timeout: float = 15) -> bool:
    try:
        case.wait_probe(lambda p: ask_state(p).get("draftDirty") is False and (ask_state(p).get("draftRevision") or 0) >= 1, "the draft to be written", timeout)
    except RuntimeError:
        return False
    flow = case.hub_flow(title)
    return bool(flow) and flow.get("hasDraft") is True


def trigger_background(case: Any, form: dict[str, Any]) -> Mark:
    title = form["title"]
    mark = Mark(case)
    case.trigger("ask_user", background(form), lambda: case.hub_flow(title) is not None, f"the hub to announce {title}")
    return mark


# --- the chain -------------------------------------------------------------------------------------------------------------

def run_queue(theme: str, size: str, first: bool) -> None:
    case = QueueCase(theme, size)
    try:
        case.start_fresh()
        dpi = case.app.window.user.GetDpiForWindow(case.app.window.hwnd)
        case.geometry()
        check(f"[{case.name}] the App window exists and the view reports the ask channel connected", dpi > 0, {"dpi": dpi})
        case.start_hub_probe()
        case.wait_probe(lambda p: p.get("rows", 0) >= 10, "seeded history rows", 60)
        case.requests0 = case.requests()
        wsl("rm", "-f", f"{args.runtime}/work/preview/finish-dev-server")
        case.launch_shell("dev-server", "HMR App.tsx update")
        case.wait_probe(lambda p: terminals_state(p).get("visible") is True and terminals_state(p).get("count") == 1, "the terminals dock", 25)
        case.type_text("Remember the east bench")
        time.sleep(1.0)
        case.wait_probe(lambda p: (p.get("composer") or {}).get("baselineDraft"), "the ordinary draft to be typed", 8)
        case.shot("composer-before")

        if size == "hidden":
            case.click_named("Hide Activity")
            case.wait_probe(lambda p: p.get("placement") == "chat", "the hidden Activity placement", 15)
        visual(case)
        if size == "wide":
            hidden(case)
        if first:
            functional(case)

        time.sleep(1.0)
        case.shot("composer-after")
        check(f"[{case.name}] the ordinary composer draft is intact after the queue scenarios",
              (case.probe().get("composer") or {}).get("baselineDraft") is True)
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:  # Keep the evidence of a failed case, then go on.
        check(f"[{case.name}] case completed", False, str(error)[:900])
        try:
            case.shot("failure")
        except Exception:
            pass
        try:
            capture.json_file(case.dir / "final-probe.json", case.probe())
        except Exception:
            pass
    finally:
        case.close()


def visual(case: Any) -> None:
    opening, blocking = OPENING["title"], "Confirm the print run"

    # --- one background form -----------------------------------------------------------------------------------------
    mark = trigger_background(case, OPENING)
    probe = case.wait_probe(on_surface(case, opening), "the queued form to open", 30)
    total = settle(case, mark, 2, quiet=1.5)
    time.sleep(0.8)
    probe = case.probe()
    state, strip = ask_state(probe), terminals_state(probe)
    receipts = mark.new_asks()
    check(f"[{case.name}] [{opening}] the call returned the queued receipt at once, so the agent did not wait",
          len(receipts) == 1 and "Queued ask_user" in receipts[0] and total == 2, {"requests": total, "results": [r[:80] for r in receipts]})
    check(f"[{case.name}] [{opening}] the queued form is the dock's occupant, expanded, the terminals a forced strip",
          state.get("mode") == "expanded" and state.get("background") is True and strip.get("mode") == "strip" and strip.get("forced") is True,
          {"ask": state, "terminals": strip})
    queue = queue_of(probe)
    check(f"[{case.name}] [{opening}] the queue counts the 2 pending questions", queue.get("pending") == 2 and queue.get("pendingForms") == 1 and queue.get("aside") is False, queue)
    names = {"Pending forms,*": 1, "Put questions aside": 1, "Cancel blocking form": 0}
    found = {n: len(case.uia_retry(n, bool, 8 if want else 2)) for n, want in names.items()}
    check(f"[{case.name}] [{opening}] the pill and the put-aside icon are found by name; a queued form has no blocking cancel", found == names, found)
    pill = case.uia("Pending forms,*")
    check(f"[{case.name}] [{opening}] the pill says it counts 2 pending questions and is collapsed",
          len(pill) == 1 and pill[0]["name"] == "Pending forms, 2 pending questions, collapsed", pill)
    inside_pane(case, opening, probe, ("Pending forms,*", "Put questions aside", "Next"))
    case.shot("queued")

    case.click_named("Pending forms,*")
    probe = case.wait_probe(lambda p: queue_of(p).get("listOpen") is True, "the list to open", 10)
    rows = queue_of(probe).get("rows")
    check(f"[{case.name}] [{opening}] the pill opens the list: the form is Open",
          rows == [{"flowId": flow_id(case, opening), "state": "Open"}], rows)
    time.sleep(0.6)
    case.shot("queued-list")
    case.click_named("Pending forms,*")
    case.wait_probe(lambda p: queue_of(p).get("listOpen") is False, "the list to close", 10)

    # Keyboard: Tab reaches the pill (ringed), Enter opens and closes the list.
    trail = tab_to_pill(case)
    check(f"[{case.name}] [{opening}] Tab reaches the pending pill (keyboard focus)", trail[-1:] == ["rpc-ask-queue"], {"trail": trail})
    case.shot("queued-focus")
    case.key("enter")
    opened = case.wait_probe(lambda p: queue_of(p).get("listOpen") is True, "Enter to open the list", 10)
    case.key("enter")
    closed = case.wait_probe(lambda p: queue_of(p).get("listOpen") is False, "Enter to close the list", 10)
    check(f"[{case.name}] [{opening}] Enter on the focused pill opens and closes the list", opened is not None and closed is not None, None)

    # --- put aside: the draft stays, the strip offers Resume ----------------------------------------------------------------
    case.click_named("Open the west bench*")
    saved = draft_saved(case, opening)
    check(f"[{case.name}] [{opening}] the extension holds the draft", saved, case.hub_flow(opening))
    requests = case.requests()
    case.click_named("Put questions aside")
    probe = case.wait_probe(lambda p: strip_state(p).get("visible") is True and ask_state(p).get("visible") is False, "the Resume strip", 15)
    time.sleep(0.8)
    probe = case.probe()
    strip_names = {"Resume questions": 1, "Questions": 1}
    found = {n: len(case.uia_retry(n, bool, 8)) for n in strip_names}
    check(f"[{case.name}] [{opening}] put aside: the form gives way to the strip with Resume questions, the terminals beside it",
          found["Resume questions"] == 1 and queue_of(probe).get("aside") is True and terminals_state(probe).get("visible") is True,
          {"found": found, "strip": strip_state(probe), "terminals": terminals_state(probe)})
    flow = case.hub_flow(opening)
    check(f"[{case.name}] [{opening}] put aside keeps the form queued: not closed, still has its draft, the agent made no request",
          bool(flow) and not case.hub_closed(flow["flowId"]) and flow.get("hasDraft") is True and case.requests() == requests, flow)
    inside_pane(case, "aside strip", probe, ("Resume questions",))
    case.shot("aside")

    # --- a blocking form arrives while the queue is aside -------------------------------------------------------------------
    mark = Mark(case)
    case.trigger("ask_user", base.ask_arguments(blocking), lambda: case.hub_flow(blocking) is not None, f"the hub to announce {blocking}")
    probe = case.wait_probe(on_surface(case, blocking), "the blocking form to open", 25)
    time.sleep(1.0)
    probe = case.probe()
    state = ask_state(probe)
    check(f"[{case.name}] [{blocking}] a blocking form takes the surface although the queue is aside; the agent waits (one request)",
          state.get("background") is False and mark.model_requests() == 1 and case.uia_retry("Cancel blocking form", bool, 8) != [],
          {"ask": state, "requests": mark.model_requests()})
    pill = case.uia("Pending forms,*")
    check(f"[{case.name}] [{blocking}] its pill still counts the 2 pending questions behind it",
          len(pill) == 1 and pill[0]["name"] == "Pending forms, 2 pending questions, collapsed", pill)
    inside_pane(case, blocking, probe, ("Pending forms,*", "Cancel blocking form", "Next"))
    case.shot("blocking-pending")
    case.click_named("Pending forms,*")
    case.wait_probe(lambda p: queue_of(p).get("listOpen") is True, "the list to open", 10)
    rows = queue_of(case.probe()).get("rows")
    check(f"[{case.name}] [{blocking}] the list shows the blocking form as Open and the put-aside one as Aside",
          rows == [{"flowId": flow_id(case, blocking), "state": "Open"}, {"flowId": flow_id(case, opening), "state": "Aside"}], rows)
    time.sleep(0.6)
    case.shot("blocking-list")
    case.click_named("Pending forms,*")
    case.wait_probe(lambda p: queue_of(p).get("listOpen") is False, "the list to close", 10)
    trail = tab_to_pill(case)
    check(f"[{case.name}] [{blocking}] Tab reaches the pill of the blocking form", trail[-1:] == ["rpc-ask-queue"], {"trail": trail})
    case.shot("blocking-focus")

    # Answer it: the agent gets a real tool result, the form leaves and the aside queue is offered again.
    case.click_named("12 labels*")
    case.wait_probe(lambda p: ask_state(p).get("answered") == 1, "the pick", 10)
    next_step(case, 1)
    confirm(case, "Submit answers*", "review:submit", "Confirm submit*")
    closed = closed_once(case, blocking, "answered")
    total = settle(case, mark, 2, quiet=2.0)
    results = mark.new_asks()
    check(f"[{case.name}] [{blocking}] answered: closed once, one real tool result, one extra model request and no prompt",
          len(closed) == 1 and closed[0].get("outcome") == "answered" and len(results) == 1 and "12" in results[0] and total == 2
          and case.user_messages() - mark.users == 1, {"closed": closed, "requests": total, "results": len(results)})
    probe = case.wait_probe(lambda p: strip_state(p).get("visible") is True and ask_state(p).get("visible") is False, "the Resume strip again", 15)
    check(f"[{case.name}] after the blocking form the put-aside queue is offered again", queue_of(probe).get("aside") is True, strip_state(probe))

    # --- resume: the same form, the same choice ------------------------------------------------------------------------------
    case.click_named("Resume questions")
    probe = case.wait_probe(on_surface(case, opening), "the queue to come back", 15)
    check(f"[{case.name}] [{opening}] Resume brings the form back with its choice", len(case.uia_retry("Open the west bench, selected", bool, 10)) == 1
          and queue_of(probe).get("aside") is False, ask_state(probe))
    # Escape on a background form puts the queue aside (it never cancels it); focus first.
    case.tab_to("rpc-ask-option-0", anchor="Previous question|Next question")
    case.key("escape")
    probe = case.wait_probe(lambda p: strip_state(p).get("visible") is True and ask_state(p).get("visible") is False, "Escape to put the queue aside", 15)
    flow = case.hub_flow(opening)
    check(f"[{case.name}] [{opening}] Escape puts the queued form aside and does not cancel it", bool(flow) and not case.hub_closed(flow["flowId"]), flow)
    case.click_named("Resume questions")
    case.wait_probe(on_surface(case, opening), "the queue to come back", 15)

    # --- a second background form behind the first ---------------------------------------------------------------------------
    followup = report("Opening report")
    mark = trigger_background(case, followup)
    total = settle(case, mark, 2, quiet=1.5)
    probe = case.probe()
    check(f"[{case.name}] [Opening report] a second background form queues behind the first without taking the surface",
          ask_state(probe).get("flowId") == flow_id(case, opening) and queue_of(probe).get("pending") == 3 and queue_of(probe).get("pendingForms") == 2
          and total == 2, {"queue": queue_of(probe), "requests": total})
    case.click_named("Pending forms,*")
    case.wait_probe(lambda p: queue_of(p).get("listOpen") is True, "the list to open", 10)
    rows = queue_of(case.probe()).get("rows")
    check(f"[{case.name}] [Opening report] the list shows the first form Open and the second Queued, in order",
          rows == [{"flowId": flow_id(case, opening), "state": "Open"}, {"flowId": flow_id(case, "Opening report"), "state": "Queued"}], rows)
    time.sleep(0.6)
    case.shot("queued-three")
    case.click_named("Pending forms,*")
    case.wait_probe(lambda p: queue_of(p).get("listOpen") is False, "the list to close", 10)


def hidden(case: Any) -> None:
    """Wide only: with Activity hidden the queue form is in Chat above the composer, pill and put-aside icon included."""
    case.click_named("Hide Activity")
    probe = case.wait_probe(lambda p: p.get("placement") == "chat" and form_open(p), "the form to move into Chat", 15)
    time.sleep(1.2)
    probe = case.probe()
    check(f"[{case.name}] Activity hidden: the queued form is in Chat above the composer", probe.get("placement") == "chat" and ask_state(probe).get("background") is True
          and probe.get("dockHeight") == 0, {"placement": probe.get("placement"), "dockHeight": probe.get("dockHeight")})
    inside_pane(case, "hidden", probe, ("Pending forms,*", "Put questions aside"))
    case.shot("hidden", full=True)
    case.click_named("Show Activity")
    case.wait_probe(lambda p: p.get("placement") == "activity" and form_open(p), "Activity to return", 15)


def composer_defer(case: Any, opening: str) -> None:
    def focus_draft() -> None:
        button = case.uia_retry("Send", bool, 4) or case.uia_retry("Stop", bool, 4)
        if not button:
            raise RuntimeError("The composer has no Send or Stop control")
        anchor = button[0]
        case.app.window.click((anchor["left"] - round(100 * case.scale), anchor["top"] - round(24 * case.scale)))
        case.wait_probe(lambda p: (p.get("composer") or {}).get("focused"), "the ordinary draft field to focus", 8)

    # Replace the synthetic baseline draft only for this check, then restore it for the original pixel comparison.
    focus_draft()
    case.key("ctrl-a backspace")
    case.wait_probe(lambda p: (p.get("composer") or {}).get("empty"), "the ordinary draft to clear", 8)
    mark = Mark(case)
    case.trigger("wait_for_answers", {}, lambda: case.probe().get("answerWait") is True, "an explicit answer wait")
    probe = case.wait_probe(lambda p: p.get("unmarkedPrompt") not in (None, "pending"), "the unmarked prompt to be refused", 10)
    check(f"[{case.name}] an unmarked prompt from the writable client is refused without deferring",
          probe.get("unmarkedPrompt") == "busy-refused" and not mark.new_waits(),
          {"request": probe.get("unmarkedPrompt"), "wait": probe.get("answerWait")})
    check(f"[{case.name}] an empty composer still offers Stop while waiting", count_named(case, "Stop") == 1)
    case.shot("wait-stop", full=True)

    focus_draft()
    case.type_text("!echo native-test")
    case.click_named("Send")
    probe = case.wait_probe(lambda p: (p.get("composer") or {}).get("failed"), "the unavailable command to be refused", 10)
    check(f"[{case.name}] refusal leaves the wait in place and keeps the unsent draft",
          probe.get("answerWait") is True and probe["composer"].get("refusalDraft") is True and not mark.new_waits(), probe["composer"])
    case.shot("wait-refused", full=True)

    focus_draft()
    case.key("ctrl-a backspace")
    message = "Continue without the opening decision."
    case.type_text(message)
    case.shot("wait-send", full=True)
    case.click_named("Send")
    case.wait_probe(lambda p: strip_state(p).get("visible") is True and p.get("answerWait") is False,
                    "the accepted user message to release the wait and put the queue aside", 25)
    case.wait_probe(lambda p: (p.get("composer") or {}).get("empty"), "the acknowledged message to clear from the draft", 15)
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline and (not mark.new_waits() or case.user_messages() <= mark.users + 1):
        time.sleep(0.3)
    waits = mark.new_waits()
    users = [line.get("message", {}) for line in case.session_lines() if line.get("message", {}).get("role") == "user"]
    matching = [user for user in users[mark.users:] if message in json.dumps(user.get("content"))]
    check(f"[{case.name}] a real ordinary composer message is delivered once, with defer reason user_message and no answer message",
          len(waits) == 1 and "(user_message)" in waits[0] and len(matching) == 1 and answer_messages(case) == mark.answers,
          {"waits": [w[:160] for w in waits], "matching_prompts": len(matching)})
    case.click_named("Resume questions")
    case.wait_probe(on_surface(case, opening), "the queue to come back", 15)
    check(f"[{case.name}] Resume after a user message restores the queued form draft",
          count_named(case, "Open the west bench, selected") == 1)
    focus_draft()
    case.type_text("Remember the east bench")
    case.wait_probe(lambda p: (p.get("composer") or {}).get("baselineDraft"), "the ordinary draft to be restored", 8)


def functional(case: Any) -> None:
    opening, followup = OPENING["title"], "Opening report"
    composer_defer(case, opening)

    # --- wait and defer: putting the queue aside releases the wait; nobody is woken ------------------------------------------
    mark = Mark(case)
    case.trigger("wait_for_answers", {}, lambda: mark.model_requests() >= 1, "the wait call")
    time.sleep(2.0)
    check(f"[{case.name}] wait_for_answers waits: one model request, no tool result yet", mark.model_requests() == 1 and not mark.new_waits(), {"requests": mark.model_requests()})
    case.click_named("Put questions aside")
    case.wait_probe(lambda p: strip_state(p).get("visible") is True, "the Resume strip", 15)
    total = settle(case, mark, 2, quiet=3.0)
    waits = mark.new_waits()
    check(f"[{case.name}] putting the queue aside releases the wait as a deferred result; the forms stay pending; nobody is woken",
          len(waits) == 1 and "released" in waits[0] and "remain pending" in waits[0] and total == 2 and mark.answers == answer_messages(case),
          {"requests": total, "waits": [w[:160] for w in waits]})
    case.click_named("Resume questions")
    case.wait_probe(on_surface(case, opening), "the queue to come back", 15)

    # --- answer while the agent is idle: one wake ---------------------------------------------------------------------------------
    mark = Mark(case)
    answer_opening(case)
    closed = closed_once(case, opening, "answered")
    total = settle(case, mark, 1, quiet=4.0)
    check(f"[{case.name}] [{opening}] answered while the agent is idle: closed once, one answer message, one wake (one request), no prompt",
          len(closed) == 1 and closed[0].get("outcome") == "answered" and answer_messages(case) - mark.answers == 1 and total == 1
          and case.user_messages() == mark.users and not mark.new_asks(), {"closed": closed, "requests": total, "messages": answer_messages(case) - mark.answers})
    probe = case.wait_probe(on_surface(case, followup), "the next queued form to take the surface", 15)
    check(f"[{case.name}] [{followup}] the next queued form takes the surface in order", queue_of(probe).get("pendingForms") == 1, queue_of(probe))

    # --- cancel without a comment: nobody is woken --------------------------------------------------------------------------------
    mark = Mark(case)
    cancel_report(case)
    closed = closed_once(case, followup, "cancelled")
    total = settle(case, mark, 1, quiet=5.0, timeout=2)
    probe = case.wait_probe(lambda p: ask_state(p).get("visible") is False and strip_state(p).get("visible") is False, "the surface to empty", 15)
    check(f"[{case.name}] [{followup}] a background cancel without a comment: closed once as cancelled, the agent is not woken, nothing pending",
          len(closed) == 1 and closed[0].get("outcome") == "cancelled" and total == 0 and case.user_messages() == mark.users
          and queue_of(probe).get("pendingForms") in (0, None), {"closed": closed, "requests": total})

    # --- a wait that is answered: the result carries the answers, no duplicate message ---------------------------------------
    waited = report("Opening report 2")
    mark = trigger_background(case, waited)
    case.wait_probe(on_surface(case, waited["title"]), "the form to open", 25)
    settle(case, mark, 2, quiet=1.0)
    mark = Mark(case)
    case.trigger("wait_for_answers", {}, lambda: mark.model_requests() >= 1, "the wait call")
    time.sleep(1.5)
    answer_report(case, "Morning volunteers*")
    closed = closed_once(case, waited["title"], "answered")
    total = settle(case, mark, 2, quiet=4.0)
    waits = mark.new_waits()
    check(f"[{case.name}] [{waited['title']}] answered during a wait: the wait result carries the answer, no duplicate answer message, no extra wake",
          len(closed) == 1 and closed[0].get("outcome") == "answered" and len(waits) == 1 and "volunteers" in waits[0].lower()
          and answer_messages(case) == mark.answers and total == 2, {"closed": closed, "requests": total, "waits": [w[:160] for w in waits]})

    # --- the extension's connection is cut: the form stays, the answer arrives once --------------------------------------------------------
    cut = report("Reconnect check")
    mark = trigger_background(case, cut)
    case.wait_probe(on_surface(case, cut["title"]), "the form to open", 25)
    settle(case, mark, 2, quiet=1.0)
    mark = Mark(case)
    case.click_named("Greenhouse lead*")
    saved = draft_saved(case, cut["title"])
    next_step(case, 1)
    case.cut_extension()
    seen = None
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        p = case.probe()
        if p and (ask_state(p).get("stale") is True or (p.get("asks") or {}).get("connected") is False):
            seen = p
            break
        time.sleep(0.15)
    if seen is not None:
        case.shot("disconnected")
    check(f"[{case.name}] [{cut['title']}] while the extension is away the queue form stays and is marked stale",
          None if seen is None else ask_state(seen).get("visible") is True and ask_state(seen).get("stale") is True,
          "the extension came back before a probe saw the gap" if seen is None else ask_state(seen))
    probe = case.wait_probe(lambda p: (p.get("asks") or {}).get("connected") is True and ask_state(p).get("stale") is False and on_surface(case, cut["title"])(p),
                            "the extension to come back", 60)
    flows = [f for f in (probe.get("asks") or {}).get("flows", []) if f.get("background")]
    check(f"[{case.name}] [{cut['title']}] after the reconnect the same form is back (Review, one answer, draft held) and no form is duplicated",
          saved and ask_state(probe).get("step") == 1 and ask_state(probe).get("answered") == 1 and len(flows) == 1, {"ask": ask_state(probe), "flows": flows})
    confirm(case, "Submit answers*", "review:submit", "Confirm submit*")
    closed = closed_once(case, cut["title"], "answered")
    total = settle(case, mark, 1, quiet=4.0)
    check(f"[{case.name}] [{cut['title']}] after the cut the answer reaches the agent exactly once (one message, one wake)",
          len(closed) == 1 and answer_messages(case) - mark.answers == 1 and total == 1, {"closed": closed, "requests": total})

    # --- an App restart with the queue put aside: the queue and its drafts return ---------------------------------------------------------
    first, second = report("Restart check"), report("Restart second")
    trigger_background(case, first)
    case.wait_probe(on_surface(case, first["title"]), "the form to open", 25)
    trigger_background(case, second)
    time.sleep(2.0)
    case.click_named("Morning volunteers*")
    saved = draft_saved(case, first["title"])
    case.click_named("Put questions aside")
    case.wait_probe(lambda p: strip_state(p).get("visible") is True, "the Resume strip", 15)
    check(f"[{case.name}] [{first['title']}] before the restart the extension holds the draft and two forms are pending", saved
          and queue_of(case.probe()).get("pendingForms") == 2, queue_of(case.probe()))
    case.app.close()
    case.stop_hub_probe()
    time.sleep(1)
    case.start_app_gui_v2(restart=True)
    case.start_hub_probe()
    probe = case.wait_probe(lambda p: strip_state(p).get("visible") is True and queue_of(p).get("pendingForms") == 2, "the restarted view to show the aside queue", 60)
    check(f"[{case.name}] [{first['title']}] the restarted App shows the queue still put aside, 2 pending, nothing duplicated",
          queue_of(probe).get("aside") is True and len([f for f in (probe.get("asks") or {}).get("flows", []) if f.get("background")]) == 2, queue_of(probe))
    case.click_named("Resume questions")
    probe = case.wait_probe(on_surface(case, first["title"]), "the first form to come back", 30)
    check(f"[{case.name}] [{first['title']}] Resume after the restart: the first form is back with its choice",
          len(case.uia_retry("Morning volunteers, selected", bool, 10)) == 1, ask_state(probe))
    case.shot("restarted")
    mark = Mark(case)
    next_step(case, 1)
    confirm(case, "Submit answers*", "review:submit", "Confirm submit*")
    closed = closed_once(case, first["title"], "answered")
    case.wait_probe(on_surface(case, second["title"]), "the second form to take the surface", 20)
    cancel_report(case)
    closed_second = closed_once(case, second["title"], "cancelled")
    total = settle(case, mark, 1, quiet=4.0)
    check(f"[{case.name}] after the restart one answer wakes the agent once; the cancel wakes nobody; both closed once",
          len(closed) == 1 and len(closed_second) == 1 and total == 1 and answer_messages(case) - mark.answers >= 1,
          {"requests": total, "closed": closed, "second": closed_second})


def main() -> None:
    for kind, body in (("app", {"version": "0.0.1"}), ("core", {"version": "0.0.1", "generation": 0})):
        feed = args.output / "releases" / kind
        feed.mkdir(parents=True, exist_ok=True)
        (feed / "latest.json").write_text(json.dumps(body), encoding="utf-8")
    import os
    os.environ["HERDR_RELEASES_URL"] = "file:///" + str((args.output / "releases").resolve()).replace("\\", "/")
    first = True
    for theme in args.themes.split(","):
        for size in args.sizes.split(","):
            run_queue(theme, size, first)
            first = False
            (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=1), encoding="utf-8")
    failed = [entry for entry in assert_log if entry["result"] == "FAIL"]
    skipped = [entry for entry in assert_log if entry["result"] == "SKIP"]
    print(f"{len(assert_log) - len(failed) - len(skipped)} passed, {len(failed)} failed, {len(skipped)} skipped", flush=True)
    (args.output / "asserts.log").write_text("\n".join(f"{e['result']} {e['check']}" + (f" {json.dumps(e['detail'])[:400]}" if "detail" in e else "") for e in assert_log) + "\n", encoding="utf-8")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    base.main = main  # the harness's own crash log wraps this main
    base.run_main()
