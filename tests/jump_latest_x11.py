#!/usr/bin/env python3
"""Exercise Jump to latest during replay of the synthetic long-transcript fixture.

Run from the repository root with a release binary and an isolated 1240x820 X11
screen: xvfb-run -a -s '-screen 0 1240x820x24' python3 tests/jump_latest_x11.py PATH
Requires python-xlib, ImageMagick, and Tesseract. No real sessions are opened.
"""

import re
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
    subprocess.run(["convert", str(path), "-crop", geometry, "+repage", "-resize", "300%", str(output)], check=True)


def progress(image):
    text = subprocess.run(["tesseract", str(image), "stdout", "--psm", "7"],
                          capture_output=True, text=True, check=True).stdout
    match = re.search(r"Playing\s+(\d+)\s*/\s*(\d+)\s*tokens", text)
    assert match, f"replay is not playing or token counter is unreadable: {text}"
    return int(match.group(1)), int(match.group(2))


def main():
    binary = str(Path(sys.argv[1]).resolve())
    controls_y = 132 if "gpui" in Path(binary).name.lower() else 115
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
                click(385, controls_y)  # Restart the mixed scenario at the tail.
                time.sleep(0.6)
                click(313, controls_y)  # Start the replay.
                time.sleep(0.8)
                wheel(4, 14)
                screenshot(root / "away.png")
                time.sleep(1)
                screenshot(root / "later.png")
                click(475, controls_y)  # Return to the current tail without ending replay.
                screenshot(root / "returned.png")
                time.sleep(1)
                screenshot(root / "following.png")
            finally:
                app.terminate()
                app.wait(timeout=5)
                d.close()

        for name in ("away", "later", "returned", "following"):
            crop(root / f"{name}.png", f"260x28+530+{controls_y - 14}", root / f"{name}-controls.png")
        away, away_total = progress(root / "away-controls.png")
        later, later_total = progress(root / "later-controls.png")
        returned, returned_total = progress(root / "returned-controls.png")
        following, following_total = progress(root / "following-controls.png")
        assert away_total == later_total == returned_total == following_total
        assert away < later <= returned < following < following_total, (
            f"jump must preserve replay position and playback: {away}, {later}, {returned}, {following} / {following_total}"
        )
        print("Jump to latest preserves replay and it continues advancing")


if __name__ == "__main__":
    main()
