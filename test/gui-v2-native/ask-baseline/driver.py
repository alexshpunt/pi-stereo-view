"""Wrap the pinned native ask fixture without changing its interaction driver."""
import importlib.util
import json
from pathlib import Path
import sys
import time

fixture = Path(__file__).with_name("fixture-driver.py")
spec = importlib.util.spec_from_file_location("ask_baseline_fixture", fixture)
if spec is None or spec.loader is None:
    raise RuntimeError(f"Cannot load fixture: {fixture}")
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
original_snapshot = module.snapshot


def snapshot(case, label):
    if label in ("short", "single-150ms"):
        flow = case.hub_flow(f"LPT-2904 {label}")
        if not flow:
            raise RuntimeError(f"Missing live flow for {label}")
        required = ["rpc-ask-option-0-label", "rpc-ask-option-0-description", "rpc-ask-cancel-label"]
        required += (["rpc-ask-tab-0-number", "rpc-ask-tab-0-label"] if label == "short"
                     else ["rpc-ask-footer-hint", "rpc-ask-continue-label"])
        last = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            try:
                shared = json.loads((case.app.profile / "shared.json").read_text(encoding="utf-8"))
                raw = shared.get("stereo-native.ask-baselines")
                last = json.loads(raw) if isinstance(raw, str) else raw
                if (isinstance(last, dict) and last.get("flowId") == flow["flowId"]
                        and all(last.get("text", {}).get(key) for key in required)
                        and last.get("bounds", {}).get("rpc-ask-option-0-mark")):
                    (case.dir / f"baselines-{label}.json").write_text(json.dumps(last, indent=2), encoding="utf-8")
                    break
            except (OSError, ValueError):
                pass
            time.sleep(0.2)
        else:
            (case.dir / f"baselines-{label}-timeout.json").write_text(json.dumps(last, indent=2), encoding="utf-8")
            raise RuntimeError(f"No complete baseline frame for {label}; missing APIs or element IDs")
    original_snapshot(case, label)


module.snapshot = snapshot
module.main()
