#!/usr/bin/env python3
"""Exercise Rune follow behavior against the synthetic long-transcript fixture.

Run from the repository root with a release binary and an isolated 1240x820 X11
screen: xvfb-run -a -s '-screen 0 1240x820x24' python3 tests/rune_follow_x11.py PATH
Requires python-xlib, ImageMagick, and Tesseract. No real sessions are opened.
"""

import subprocess
import sys
import tempfile
import time
from pathlib import Path

from Xlib import X, display
from Xlib.ext import xtest


def find_window(window):
    if "Pi Renderer Playground" in str(window.get_wm_name() or ""):
        return window
    for child in window.query_tree().children:
        result = find_window(child)
        if result:
            return result
    return None


def screenshot(path):
    subprocess.run(["import", "-window", "root", str(path)], check=True)


def crop(path, geometry, output):
    subprocess.run(["convert", str(path), "-crop", geometry, "+repage", str(output)], check=True)


def difference(first, second):
    result = subprocess.run(["compare", "-metric", "AE", str(first), str(second), "null:"],
                            capture_output=True, text=True, check=False)
    if result.returncode not in (0, 1):
        raise RuntimeError(result.stderr)
    return float(result.stderr.strip().split()[0])


def main():
    binary = str(Path(sys.argv[1]).resolve())
    d = display.Display()
    with tempfile.TemporaryDirectory(prefix="rune-follow-") as temp:
        root = Path(temp)
        with open(root / "app.log", "wb") as log:
            app = subprocess.Popen([binary, "--fixtures-dir", "fixtures", "--session",
                                    "fixtures/long-transcript.jsonl", "--scenario", "mixed",
                                    "--speed", "120"], stdout=log, stderr=subprocess.STDOUT)
            try:
                for _ in range(150):
                    window = find_window(d.screen().root)
                    if window:
                        break
                    if app.poll() is not None:
                        raise RuntimeError(f"application exited: {app.returncode}")
                    time.sleep(0.2)
                else:
                    raise RuntimeError("application window did not appear")
                geometry = window.get_geometry()

                def move(x, y):
                    xtest.fake_input(d, X.MotionNotify, x=geometry.x + x, y=geometry.y + y)
                    d.sync()

                def button(number):
                    xtest.fake_input(d, X.ButtonPress, number)
                    xtest.fake_input(d, X.ButtonRelease, number)
                    d.sync()

                def click(x, y):
                    move(x, y)
                    time.sleep(0.06)
                    button(1)
                    time.sleep(0.15)

                def wheel(number, count):
                    move(600, 450)
                    for _ in range(count):
                        button(number)
                        time.sleep(0.04)
                    time.sleep(0.3)

                time.sleep(2)
                click(460, 115)  # Restart the mixed scenario at the tail.
                time.sleep(0.6)
                click(313, 116)  # Start the replay.
                time.sleep(0.8)
                wheel(4, 14)
                screenshot(root / "away.png")
                time.sleep(1)
                screenshot(root / "later.png")
                wheel(5, 25)
                time.sleep(0.5)
                screenshot(root / "returned.png")
                time.sleep(1)
                screenshot(root / "following.png")
            finally:
                app.terminate()
                app.wait(timeout=5)
                d.close()

        for name in ("away", "later", "returned", "following"):
            crop(root / f"{name}.png", "560x550+292+230", root / f"{name}-view.png")
        crop(root / "away.png", "628x145+282+55", root / "away-controls.png")
        crop(root / "later.png", "628x145+282+55", root / "later-controls.png")
        crop(root / "returned.png", "560x220+292+230", root / "returned-top.png")
        crop(root / "following.png", "560x220+292+230", root / "following-top.png")
        ocr = subprocess.run(["tesseract", str(root / "away-view.png"), "stdout"],
                             capture_output=True, text=True, check=True).stdout
        assert "Synthetic reply 10" in ocr, "wheel did not reach the earlier synthetic turn"
        assert difference(root / "away-controls.png", root / "later-controls.png") > 50, "replay did not advance"
        assert difference(root / "away-view.png", root / "later-view.png") < 50, "stream moved the history"
        assert difference(root / "returned-top.png", root / "following-top.png") > 500, "return to tail did not resume follow"
        print("Rune follow: scroll-away stays stable; returning to tail resumes following")


if __name__ == "__main__":
    main()
