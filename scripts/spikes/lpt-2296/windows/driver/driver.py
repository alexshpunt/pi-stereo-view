"""Entry point on the private desktop: opens one case (theme x activity placement) and either runs scenario files or serves snippets.

    python -u driver.py --run-id lpt-2296-win-x --config <run-id>.config.json

Config keys: python, driver, app, core, mod (staged mod folder), out, theme, activity, size [w, h], scenarios (module names in ./scenarios),
serve (bool): after the scenarios keep the case open and execute `<out>/repl/cmd-N.py` snippets until `<out>/repl/stop` exists.
"""

import argparse
import contextlib
import importlib
import io
import json
from pathlib import Path
import sys
import time
import traceback

sys.path.insert(0, str(Path(__file__).parent))
import harness  # noqa: E402

parser = argparse.ArgumentParser()
parser.add_argument("--run-id", required=True)
parser.add_argument("--config", required=True)
args = parser.parse_args()
cfg = json.loads(Path(args.config).read_text(encoding="utf-8-sig"))

if cfg.get("visible"):
    # Only for the one step that needs real OS input (see windows-findings.md item 7): the App window is on the visible desktop,
    # so the caller must hold the desktop lock for the whole run.
    print(f"visible run on desktop {harness.desktop_name()!r}", flush=True)
elif harness.desktop_name() != args.run_id:
    print(f"desktop is {harness.desktop_name()!r}", flush=True)
    raise SystemExit(f"Refusing to run: this thread's desktop is {harness.desktop_name()!r}, not the private desktop {args.run_id!r}.")

out = Path(cfg["out"])
out.mkdir(parents=True, exist_ok=True)
sys.stdout = sys.stderr = (out / "driver.log").open("a", buffering=1, encoding="utf-8")
H = harness.Harness(cfg, args.run_id, cfg.get("theme", "paper"), cfg.get("activity", "wide"), tuple(cfg.get("size", (1280, 860))))
exit_code = 0
try:
    H.start()
    print(f"started {H.case}: window {H.window.client()} px, dpi {H.window.dpi}", flush=True)
    sys.path.insert(0, str(Path(__file__).parent / "scenarios"))
    for name in cfg.get("scenarios", []):
        try:
            module = importlib.import_module(name)
            module.run(H)
        except Exception:  # noqa: BLE001
            exit_code = 1
            traceback.print_exc()
            H.check(f"scenario {name} ran", False, traceback.format_exc()[-400:])
    if cfg.get("serve"):
        repl = out / "repl"
        repl.mkdir(exist_ok=True)
        n = 0
        deadline = time.monotonic() + cfg.get("serve_seconds", 1200)
        namespace = {"H": H, "harness": harness, "time": time, "json": json, "Path": Path}
        while time.monotonic() < deadline and not (repl / "stop").exists():
            snippet = repl / f"cmd-{n + 1}.py"
            if not snippet.exists():
                time.sleep(0.2)
                continue
            n += 1
            time.sleep(0.1)
            buffer = io.StringIO()
            with contextlib.redirect_stdout(buffer):
                try:
                    exec(compile(snippet.read_text(encoding="utf-8"), str(snippet), "exec"), namespace)  # noqa: S102
                except Exception:  # noqa: BLE001
                    traceback.print_exc(file=buffer)
            (repl / f"cmd-{n}.out").write_text(buffer.getvalue(), encoding="utf-8")
finally:
    (out / f"checks-{H.case}.json").write_text(json.dumps(H.checks, indent=1), encoding="utf-8")
    H.stop()
sys.exit(exit_code)
