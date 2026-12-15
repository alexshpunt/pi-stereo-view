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
        p = case.wait_probe(lambda v: len(work(v)) == 1 and (v.get("chatLayout") or {}).get("columnWidth", 0) > 0,
                            "the synthetic work group and Chat layout", 60)
        check("Synthetic completed work starts collapsed", work(p)[0].get("open") is False, work(p))
        case.shot("collapsed-split", full=True)
        case.click_named("Hide History")
        case.wait_probe(lambda v: len(work(v)) == 1 and not work(v)[0].get("open"), "the single Chat column", 15)
        time.sleep(0.5)
        case.shot("collapsed-full-width", full=True)
        case.click_named("Show History")
        case.wait_probe(lambda v: len(work(v)) == 1, "Activity restored", 15)
        click_in_chat(case, "Worked for*, collapsed")
        case.wait_probe(lambda v: len(work(v)) == 1 and work(v)[0].get("open"), "the work group to expand", 15)
        case.shot("work-expanded", full=True)
        # The nested tool button is painted but absent from this App's UIA tree.
        # In this synthetic fixture the tool follows one reasoning line; click its
        # visible row relative to the accessible group header, not the Activity row.
        group, _ = first_in_chat(case, "Worked for*, expanded")
        # Observe the changed controls without touching the shared clipboard.
        case.app.do("ui.pointer", action="move", x=group["left"] + 240, y=group["bottom"] + 35, settle_ms=500)
        case.shot("reasoning-hover", full=True)
        case.app.do("ui.pointer", action="move", x=group["right"] - 30, y=group["bottom"] + 85, settle_ms=500)
        case.shot("tool-hover", full=True)
        x = group["left"] + 230  # Past the timestamp and into the bash disclosure.
        y = group["bottom"] + 85  # Past the reasoning row.
        case.app.window.click((x, y))
        # The result body is lazily loaded from the real broker and measured on the App.
        p = case.wait_probe(lambda v: any(h > (v.get("chatLayout") or {}).get("viewportHeight", float("inf"))
                                          for _, h in (v.get("chatLayout") or {}).get("blockHeights") or []),
                            "the tall terminal output to measure", 30)
        case.shot("terminal-expanded", full=True)
        heights = (p.get("chatLayout") or {}).get("blockHeights") or []
        viewport = (p.get("chatLayout") or {}).get("viewportHeight") or 0
        check("At least one terminal block exceeds the visible Chat height", bool(viewport and any(v > viewport for _, v in heights)),
              {"viewportHeight": viewport, "blockHeights": heights})
        reveal_block_top(case, "Native fixture block Terminal output")
        hover_in_chat(case, "Native fixture block Terminal output")
        click_in_chat(case, "Zoom Terminal output")
        zoom = case.uia_retry("Close preview", lambda nodes: len(nodes) == 1, 15)
        check("Tall terminal output opens its preview", len(zoom) == 1, zoom)
        case.shot("terminal-zoom", full=True)
        # Inspect the row's copy menu in the zoom header without using the clipboard.
        close = zoom[0]
        case.app.do("ui.pointer", action="click", button="right", x=close["left"] - 15,
                    y=(close["top"] + close["bottom"]) // 2, settle_ms=500)
        case.shot("terminal-zoom-copy-menu", full=True)
        case.key("escape")
        # WM_MOUSEHWHEEL moves the unwrapped preview horizontally, without
        # depending on a particular scrollbar thumb width.
        win = case.app.window
        point = base.wintypes.POINT(400, 250)
        win.post(0x0200, 0, point.x, point.y)
        win.user.ClientToScreen(win.hwnd, base.ctypes.byref(point))
        win.user.PostMessageW(win.hwnd, 0x020E, (120 * 20) << 16,
                              (point.x & 0xFFFF) | ((point.y & 0xFFFF) << 16))
        time.sleep(0.5)
        case.shot("terminal-zoom-scrolled", full=True)
        case.key("escape")
        closed = case.uia_retry("Close preview", lambda nodes: not nodes, 10)
        check("Escape closes the preview", not closed, closed)
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:
        check("Native Chat scenario completed", False, {"error": str(error), "traceback": traceback.format_exc()})
        try:
            case.shot("failure", full=True)
            capture.json_file(case.dir / "final-probe.json", case.probe())
        except Exception:
            pass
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
