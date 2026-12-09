"""Native focus regression for LPT-2461, run via lpt-2297/run.sh --driver.

The baseline uses the existing double-press guard as a tripwire. A stray action must
leave both the guard and hub closing records empty, not merely leave the form open.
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


def assert_untouched(case: Any, title: str, step: int, label: str) -> None:
    time.sleep(0.8)
    state = base.ask_state(case.probe())
    flow = case.hub_flow(title)
    closed = case.hub_closed(flow["flowId"]) if flow else []
    ok = bool(flow) and base.form_open(case.probe()) and state.get("step") == step and not state.get("guard") and not closed
    base.check(f"[{case.name}] {label}: no action or confirmation", ok,
               {"step": state.get("step"), "guard": state.get("guard"), "closed": len(closed), "focused": state.get("focused")})


def held_enter(case: Any) -> None:
    """Send initial down, repeated downs with the OS previous-key bit, then up."""
    window = case.app.window
    if window.owner(window.hwnd) != window.pid:
        raise RuntimeError("Refusing input: test window ownership changed")
    vk = 0x0D
    scan = window.user.MapVirtualKeyW(vk, 0)
    window.user.PostMessageW(window.hwnd, 0x0100, vk, 1 | (scan << 16))
    time.sleep(0.2)
    for _ in range(5):
        window.user.PostMessageW(window.hwnd, 0x0100, vk, 1 | (scan << 16) | (1 << 30))
        time.sleep(0.08)
    window.user.PostMessageW(window.hwnd, 0x0101, vk, 1 | (scan << 16) | (3 << 30))
    time.sleep(0.8)


def baseline(theme: str, size: str) -> None:
    case = base.Case(theme, size)
    title = "LPT-2461 focus baseline"
    try:
        case.start_fresh()
        case.geometry()
        case.start_hub_probe()
        case.wait_probe(lambda p: p.get("rows", 0) >= 10, "seeded history", 60)
        case.trigger("ask_user", base.ask_arguments(title), lambda: case.hub_flow(title) is not None, "ask form")
        case.wait_probe(base.form_open, "form open", 25)
        case.click_named("12 labels*")
        trail = case.tab_to("rpc-ask-continue", anchor="Previous question|Next question")
        base.check(f"[{case.name}] keyboard reaches Next", trail[-1:] == ["rpc-ask-continue"], {"trail": trail})
        if trail[-1:] != ["rpc-ask-continue"]:
            return
        held_enter(case)
        assert_untouched(case, title, 1, "held Enter on Next reaches Review without repeating an action")
        if base.ask_state(case.probe()).get("step") != 1:
            return

        # Clicking outside the form, including the composer, must not activate Review.
        state = case.app.do("window.state")
        width, height = state["client"]["width"], state["client"]["height"]
        for label, x, y in (("composer Enter", width * 0.3, height - 45 * case.scale),
                            ("other pane click and Enter", width * 0.25, height * 0.35)):
            case.app.do("ui.pointer", action="click", x=x, y=y, settle_ms=300)
            tree = case.app.do("ui.tree")
            focused_nodes = [{"id": node.get("id"), "role": node.get("role")} for node in tree.get("nodes", []) if node.get("focused")]
            print(f"[{case.name}] {label} focused nodes: {focused_nodes}", flush=True)
            case.key("enter")
            assert_untouched(case, title, 1, label)

        # Body click is deliberately away from the Review buttons.
        submit = case.uia_retry("Submit answers*", bool, 8)[0]
        header = case.uia_retry("Cancel blocking form", bool, 8)[0]
        x = (submit["left"] + submit["right"]) // 2
        y = (header["bottom"] + submit["top"]) // 2
        case.app.window.click((x, y))
        case.key("enter")
        assert_untouched(case, title, 1, "form body click and Enter")
        # Anchor keyboard focus to the form without changing its final step, then verify Tab really moves inside it.
        case.click_named("Previous question")
        case.click_named("Next question")
        case.key("tab")
        focused = case.focused_id()
        base.check(f"[{case.name}] Tab moves focus inside the form", focused.startswith("rpc-ask-"), {"focused": focused})
        assert_untouched(case, title, 1, "Tab in form")
        # Explicit Enter on the focused Submit is intentional, and should trip the baseline guard exactly once.
        trail = case.tab_to("rpc-ask-submit", anchor="Previous question|Next question")
        base.check(f"[{case.name}] keyboard reaches Submit", trail[-1:] == ["rpc-ask-submit"], {"trail": trail})
        if trail[-1:] == ["rpc-ask-submit"]:
            case.key("enter")
            state = base.ask_state(case.wait_probe(lambda p: base.ask_state(p).get("guard") == "review:submit", "submit guard", 10))
            base.check(f"[{case.name}] intentional keyboard Enter reaches Submit", state.get("guard") == "review:submit")
    finally:
        case.close()


def main() -> None:
    for kind, body in (("app", {"version": "0.0.1"}), ("core", {"version": "0.0.1", "generation": 0})):
        feed = base.args.output / "releases" / kind
        feed.mkdir(parents=True, exist_ok=True)
        (feed / "latest.json").write_text(json.dumps(body), encoding="utf-8")
    base.os.environ["HERDR_RELEASES_URL"] = "file:///" + str((base.args.output / "releases").resolve()).replace("\\", "/")
    for theme in base.args.themes.split(","):
        for size in base.args.sizes.split(","):
            baseline(theme, size)
            (base.args.output / "asserts.json").write_text(json.dumps(base.assert_log, indent=2), encoding="utf-8")
    failed = [entry for entry in base.assert_log if entry["result"] == "FAIL"]
    print(f"{len(base.assert_log) - len(failed)} passed, {len(failed)} failed", flush=True)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
