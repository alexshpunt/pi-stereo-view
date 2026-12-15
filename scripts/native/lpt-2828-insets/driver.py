"""Private native Chat spot check for LPT-2828, run by lpt-2297/run.sh.

The fixture is synthetic. Frames are evidence, not pixel-golden assertions. It exercises
one collapsed completed work group, a long bash summary and its tall, coloured output.
It does not test clipboard or claim to cover Markdown blocks, streaming, or every width.
"""
import importlib.util
import json
import os
from pathlib import Path
import sys
import time
import traceback

_spec = importlib.util.spec_from_file_location("lpt2297_driver", Path(__file__).resolve().parent.parent / "lpt-2297" / "driver.py")
base = importlib.util.module_from_spec(_spec)
sys.modules["lpt2297_driver"] = base
_spec.loader.exec_module(base)
args, Case, check, capture, assert_log = base.args, base.Case, base.check, base.capture, base.assert_log


def first_in_chat(case, pattern):
    chat = case.uia_retry("Chat history", lambda nodes: len(nodes) == 1, 15)
    if len(chat) != 1:
        raise RuntimeError(f"Expected a Chat history viewport, got {chat}")
    box = chat[0]
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        nodes = case.uia(pattern)
        candidates = [n for n in nodes if n["left"] < box["right"] and n["right"] > box["left"]
                      and n["top"] < box["bottom"] and n["bottom"] > box["top"]]
        if len(candidates) == 1:
            return candidates[0], box
        time.sleep(0.4)
    raise RuntimeError(f"Expected one visible {pattern!r} in Chat; found {candidates}; matching bash nodes: {case.uia('*bash*')}")


def click_in_chat(case, pattern):
    node, _ = first_in_chat(case, pattern)
    case.app.window.click(((node["left"] + node["right"]) // 2, (node["top"] + node["bottom"]) // 2))
    return node


def hover_in_chat(case, pattern):
    node, viewport = first_in_chat(case, pattern)
    x = (max(node["left"], viewport["left"]) + min(node["right"], viewport["right"])) // 2
    y = max(node["top"], viewport["top"]) + 8
    if y >= min(node["bottom"], viewport["bottom"]):
        raise RuntimeError(f"No visible hover point for {pattern}: {node}")
    case.app.do("ui.pointer", action="move", x=x, y=y, settle_ms=500)


def reveal_block_top(case, pattern):
    # Expansion can keep the bottom of a very tall result in view. Scroll until
    # its actual top edge, where the zoom control lives, is inside Chat.
    window = case.app.window
    for _ in range(40):
        block, viewport = first_in_chat(case, pattern)
        if block["top"] >= viewport["top"]:
            return block
        point = base.wintypes.POINT((viewport["left"] + viewport["right"]) // 2,
                                    (viewport["top"] + viewport["bottom"]) // 2)
        window.post(0x0200, 0, point.x, point.y)
        window.user.ClientToScreen(window.hwnd, base.ctypes.byref(point))
        if not window.user.PostMessageW(window.hwnd, 0x020A, (120 * 3) << 16,
                                        (point.x & 0xFFFF) | ((point.y & 0xFFFF) << 16)):
            raise base.ctypes.WinError(base.ctypes.get_last_error())
        time.sleep(0.15)
    raise RuntimeError("The terminal block top could not be brought into view")


def work(p):
    return (p.get("chatLayout") or {}).get("work") or []


def run_case():
    case = Case("paper", "wide")
    try:
        case.start_fresh()
        case.geometry()
        case.wait_probe(lambda v: len(work(v)) == 1, "synthetic work", 60)
        click_in_chat(case, "Worked for*, collapsed")
        case.wait_probe(lambda v: len(work(v)) == 1 and work(v)[0].get("open"), "work open", 15)
        group, _ = first_in_chat(case, "Worked for*, expanded")
        x = group["left"] + 230
        y = group["bottom"] + 85
        case.app.do("ui.pointer", action="move", x=group["right"] - 30, y=y, settle_ms=600)
        case.shot("chat-row", full=True)
        case.app.do("ui.pointer", action="move", x=1750, y=247, settle_ms=600)
        case.shot("activity-row", full=True)
        case.app.window.click((x, y))
        time.sleep(2)
        case.app.do("ui.pointer", action="move", x=group["right"] - 80, y=y + 260, settle_ms=600)
        case.shot("chat-field", full=True)
        case.app.window.click((1450, 247))
        time.sleep(2)
        case.app.do("ui.pointer", action="move", x=1750, y=430, settle_ms=600)
        case.shot("activity-field", full=True)
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:
        check("Native inset scenario completed", False, {"error": str(error), "traceback": traceback.format_exc()})
        try: case.shot("failure", full=True)
        except Exception: pass
    finally:
        case.close()


def main():
    # Avoid App update requests; this private profile uses a local up-to-date feed.
    for kind, body in (("app", {"version": "0.0.1"}), ("core", {"version": "0.0.1", "generation": 0})):
        feed = args.output / "releases" / kind
        feed.mkdir(parents=True, exist_ok=True)
        (feed / "latest.json").write_text(json.dumps(body), encoding="utf-8")
    os.environ["HERDR_RELEASES_URL"] = "file:///" + str((args.output / "releases").resolve()).replace("\\", "/")
    run_case()
    (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=2), encoding="utf-8")
    (args.output / "asserts.log").write_text("\n".join(f"{a['result']} {a['check']}" for a in assert_log) + "\n", encoding="utf-8")
    sys.exit(1 if any(a["result"] == "FAIL" for a in assert_log) else 0)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except BaseException:
        with (args.output / "driver.log").open("a", encoding="utf-8") as log:
            log.write("CRASH " + traceback.format_exc())
        raise
