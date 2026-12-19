#!/usr/bin/env python3
"""Check GPUI process sampling in idle history and while replay is paused.

Run under isolated 1240x820 X11 with the release binary and synthetic fixtures.
Requires python-xlib, ImageMagick, and Tesseract.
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


def text_at(root, geometry):
    image = root / "region.png"
    subprocess.run(["import", "-window", "root", str(image)], check=True)
    subprocess.run(["convert", str(image), "-crop", geometry, "+repage", "-resize", "300%", str(image)], check=True)
    return subprocess.run(["tesseract", str(image), "stdout", "--psm", "6"],
                          capture_output=True, text=True, check=True).stdout


def metrics(root):
    result = text_at(root, "300x120+920+325")
    cpu = re.search(r"(\d+(?:\.\d+)?)\s*%", result)
    ram = re.search(r"\d+(?:\.\d+)?\s*(?:MiB|MB|GiB)", result, re.I)
    assert cpu and ram, f"CPU or RAM missing: {result!r}"
    return float(cpu.group(1)), result


def run_case(binary, scenario, pause):
    d = display.Display()
    with tempfile.TemporaryDirectory(prefix="gpui-metrics-") as temp:
        root = Path(temp)
        with open(root / "app.log", "wb") as log:
            app = subprocess.Popen([binary, "--fixtures-dir", "fixtures", "--session",
                                    "fixtures/long-transcript.jsonl", "--scenario", scenario,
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
                if pause:
                    geometry = window.get_geometry()
                    xtest.fake_input(d, X.MotionNotify, x=geometry.x + 313, y=geometry.y + 132)
                    d.sync()

                    def click():
                        xtest.fake_input(d, X.ButtonPress, 1)
                        xtest.fake_input(d, X.ButtonRelease, 1)
                        d.sync()

                    click()
                    time.sleep(1.2)
                    click()
                    time.sleep(0.4)
                    status = text_at(root, "360x35+520+115")
                    assert "Paused" in status, f"replay was not paused: {status!r}"
                    initial_cpu, _ = metrics(root)
                    readings = []
                    for _ in range(3):
                        time.sleep(1.2)
                        readings.append(metrics(root)[0])
                    assert any(cpu != initial_cpu for cpu in readings), (
                        f"CPU stayed stale while paused: {initial_cpu}, {readings}"
                    )
                    print(f"paused CPU updated: {initial_cpu} -> {readings}")
                else:
                    time.sleep(2.5)
                    _, result = metrics(root)
                    print(f"history CPU and RAM available: {result!r}")
            finally:
                app.terminate()
                app.wait(timeout=5)
                d.close()


def main():
    binary = str(Path(sys.argv[1]).resolve())
    failures = []
    for scenario, pause in (("history", False), ("streaming", True)):
        try:
            run_case(binary, scenario, pause)
        except AssertionError as error:
            failures.append(f"{scenario}: {error}")
    assert not failures, "\n".join(failures)


if __name__ == "__main__":
    main()
