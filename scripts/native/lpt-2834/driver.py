"""Private native check of the Chat viewport above the composer."""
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


def run_case(theme, size):
    case = Case(theme, size)
    try:
        case.start_fresh()
        case.geometry()
        probe = case.wait_probe(lambda p: (p.get("chatLayout") or {}).get("footerHeight", 0) > 0,
                                "the measured composer", 60)
        layout = probe["chatLayout"]
        check(f"[{case.name}] viewport ends above the measured composer", layout["floating"] and
              layout["viewportHeight"] <= layout["areaHeight"] - layout["footerHeight"] - 14, layout)
        case.shot("at-end", full=True)
        # Grow the real editor through keyboard input, then wait for its measured height.
        for line in ("first line", "second line", "third line", "fourth line"):
            case.type_text(line)
            if line != "fourth line":
                case.key("shift-enter")
        grown = case.wait_probe(lambda p: (p.get("chatLayout") or {}).get("footerHeight", 0) > layout["footerHeight"] + 20,
                                "the multi-line composer to grow", 15)["chatLayout"]
        check(f"[{case.name}] viewport tracks the multi-line composer", grown["viewportHeight"] <=
              grown["areaHeight"] - grown["footerHeight"] - 14, grown)
        case.shot("multiline", full=True)
        viewport = case.uia_retry("Chat history", lambda nodes: len(nodes) == 1, 15)
        check(f"[{case.name}] Chat history viewport is accessible", len(viewport) == 1, viewport)
        if viewport:
            box = viewport[0]
            point = base.wintypes.POINT((box["left"] + box["right"]) // 2, (box["top"] + box["bottom"]) // 2)
            window = case.app.window
            case.app.do("ui.pointer", action="move", x=point.x, y=point.y, settle_ms=500)
            window.user.ClientToScreen(window.hwnd, base.ctypes.byref(point))
            for _ in range(8):
                if not window.user.PostMessageW(window.hwnd, 0x020A, (120 * 3) << 16,
                                                (point.x & 0xFFFF) | ((point.y & 0xFFFF) << 16)):
                    raise base.ctypes.WinError(base.ctypes.get_last_error())
                time.sleep(0.15)
            jump = case.uia_retry("Jump to latest", lambda nodes: len(nodes) == 1, 10)
            check(f"[{case.name}] scrolling reveals Jump to latest", len(jump) == 1, jump)
            case.shot("scrolled", full=True)
            if jump:
                case.click_named("Jump to latest")
                check(f"[{case.name}] Jump to latest returns to the end", not case.uia_retry("Jump to latest", timeout=3))
        capture.json_file(case.dir / "final-probe.json", case.probe())
    except Exception as error:
        check(f"[{case.name}] native scenario completed", False, {"error": str(error), "traceback": traceback.format_exc()})
        try:
            case.shot("failure", full=True)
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
        for size in ("wide", "280"):
            run_case(theme, size)
    (args.output / "asserts.json").write_text(json.dumps(assert_log, indent=2), encoding="utf-8")
    (args.output / "asserts.log").write_text("\n".join(f"{a['result']} {a['check']}" for a in assert_log) + "\n", encoding="utf-8")
    sys.exit(1 if any(a["result"] == "FAIL" for a in assert_log) else 0)


if __name__ == "__main__":
    main()
