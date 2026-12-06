"""Join scoped driver, GPUI, mod and guest samples without saving history text."""

import argparse
from bisect import bisect_left
from collections import defaultdict
import json
from math import ceil
from pathlib import Path
from statistics import median

FRAME_BUDGET_MS = 16.7
MOD_TAG = b"stereo-bench "
COMMON_ACTIONS = ("idle", "streaming")
GUI_ACTIONS = (*COMMON_ACTIONS, "wheel-up", "wheel-down", "thumb-drag", "jump-start", "jump-end",
               "hover-sweep", "expand-bash", "collapse-bash", "expand-code", "collapse-code")
SPLIT_GUI_ACTIONS = (*GUI_ACTIONS, "scroll-expanded-bash", "scroll-expanded-code")


def records(path: Path, tag: bytes = b"") -> list[dict]:
    if not path.is_file():
        return []
    result = []
    with path.open("rb") as source:
        for line in source:
            if tag and tag not in line:
                continue
            payload = line.split(tag, 1)[-1] if tag else line
            try:
                result.append(json.JSONDecoder().raw_decode(payload.decode("utf-8-sig").strip())[0])
            except (UnicodeDecodeError, json.JSONDecodeError) as error:
                # Preserve raw logs but do not print their contents into the report.
                raise ValueError(f"Invalid trace record in {path.name}") from error
    return result


def summary(values: list[float]) -> dict:
    ordered = sorted(values)

    def percentile(p: float) -> float | None:
        return round(ordered[max(0, ceil(p * len(ordered)) - 1)], 3) if ordered else None

    return {"count": len(ordered), "p50": percentile(0.5), "p95": percentile(0.95),
            "p99": percentile(0.99), "max": percentile(1)}


def in_window(rows: list[dict], start: float, end: float, field: str = "epochMs") -> list[dict]:
    return [row for row in rows if start <= row[field] < end]


def process_samples(guest: list[dict], role: str, start: float, end: float) -> dict | None:
    samples = in_window([sample for sample in guest if sample["event"] == "process" and sample["role"] == role], start, end)
    if len(samples) < 2 or samples[0]["pid"] != samples[-1]["pid"]:
        return None
    first, last = samples[0], samples[-1]
    cpu = sum(last["cpu"][key] - first["cpu"][key] for key in ("user", "system")) / 1000
    return {"cpuMs": round(cpu, 3), "coveredMs": last["epochMs"] - first["epochMs"], "sampleCount": len(samples),
            "rssBytes": {"start": first["rssBytes"], "end": last["rssBytes"], "peak": max(s["rssBytes"] for s in samples)}}


def materialized_rows(spans: list[dict]) -> dict[int, int]:
    ranges = {(span["frame"], span["id"]): span for span in spans if span["name"] == "list_render_range"}
    count = defaultdict(int)
    for span in spans:
        if span["name"] != "list_materialize":
            continue
        parent = ranges.get((span["frame"], span["parent"]))
        if parent and not parent["detail"]["measuring"]:
            count[span["frame"]] += span["detail"]["roots"]
    return count


def native_metrics(frames: list[dict], spans: list[dict], build_rows: list[dict], gui: bool) -> dict:
    render_frames = [frame for frame in frames if frame["status"] == "draw"]
    frame_ends = [item["endMs"] for item in render_frames]
    churn = [{key: 0 for key in ("created", "changed", "unchanged", "unchangedOverlap", "placeholders")} for _ in render_frames]
    unmatched = 0
    for batch in build_rows:
        # JS uses a millisecond wall clock. Allow one millisecond of quantization
        # around native start, but never assign a batch to a distant frame.
        index = bisect_left(frame_ends, batch["epochMs"])
        if index == len(frame_ends) or batch["epochMs"] < render_frames[index]["startMs"] - 1:
            unmatched += 1
            continue
        for key in churn[index]:
            churn[index][key] += batch[key]

    phases = defaultdict(list)
    for span in spans:
        phases[span["name"]].append(span)
    profiles = {name: {"inclusiveWallMs": summary([item["wallMs"] for item in values]),
                       "totalWallMs": round(sum(item["wallMs"] for item in values), 3),
                       "totalCpuCycles": sum(item["cpuCycles"] for item in values if item["cpuCycles"] is not None)}
                for name, values in sorted(phases.items())}
    lists = [span for span in phases["list_prepaint"] if span["detail"]["list"].startswith("rpc-preview-")]
    measurable = [span for span in lists if span["detail"]["itemCount"] > 0 and
                  span["detail"]["viewportEndPx"] > span["detail"]["viewportStartPx"]]
    presented = {item["frame"] for item in phases["present"]}
    blank = {span["frame"] for span in measurable if span["frame"] in presented
             and span["detail"]["end"] > span["detail"]["first"] and span["detail"]["placed"] == 0}
    short = {span["frame"] for span in measurable if span["frame"] in presented
             and 0 < span["detail"]["placed"] < span["detail"]["end"] - span["detail"]["first"]}
    present_ends = sorted(item["endMs"] for item in phases["present"])
    draw_times = [item["wallMs"] for item in phases["draw"]]
    cache_records = [item for item in phases["list_cache_outcome"] if item["detail"]["enabled"]]
    failed_descriptions = [item for item in phases["list_vm_describe"] if item["frame"] in blank]
    materialized = materialized_rows(spans)
    return {"frameCallbackWallMs": summary([item["wallMs"] for item in render_frames]),
            "drawWallMs": summary(draw_times), "framesOver16_7Ms": sum(value > FRAME_BUDGET_MS for value in draw_times),
            "presentOnly": sum(frame["status"] == "present_only" for frame in frames),
            "traceDroppedFramesSoFar": max((frame["droppedFrames"] for frame in frames), default=0),
            "presentIntervalsMs": summary([end - start for start, end in zip(present_ends, present_ends[1:])]),
            "phases": profiles,
            "rangeCache": {"hits": sum(item["detail"]["hit"] for item in cache_records), "calls": len(cache_records)},
            "blankFrameDescriptionMs": summary([item["wallMs"] for item in failed_descriptions]),
            "nativeRowsMaterializedPerFrame": summary([materialized.get(frame["frame"], 0) for frame in render_frames])
            if gui else None,
            "rowsCreatedPerFrame": summary([row["created"] for row in churn]) if gui else None,
            "rowsRebuiltPerFrame": summary([row["changed"] + row["unchanged"] for row in churn]) if gui else None,
            "unchangedRematerializations": sum(row["unchanged"] for row in churn) if gui else None,
            "unchangedSameOffsetRematerializations": sum(row["unchangedOverlap"] for row in churn) if gui else None,
            "blankListFrames": len(blank) if measurable else None,
            "shortListFrames": len(short) if measurable else None,
            "toolPlaceholderBuildFrames": sum(row["placeholders"] > 0 for row in churn) if gui else None,
            "unmatchedBuildBatches": unmatched if gui else None}


def analyze_case(case: Path, *, require_native: bool = False) -> dict:
    driver = json.loads((case / "scenarios.json").read_text())
    history = json.loads((case / "history.json").read_text())
    mod = records(case / "app.log", MOD_TAG)
    guest = records(case / "guest.jsonl")
    host = records(case / "host.jsonl")
    gui = driver["view"] == "gui-v2"
    host_frames = sorted((item for item in host if item["type"] == "frame"), key=lambda item: item["endMs"])
    host_spans = [item for item in host if item["type"] == "span"]
    if require_native:
        draw_ids = {item["frame"] for item in host_frames if item["status"] == "draw"}
        if not any(item["name"] == "draw" and item["frame"] in draw_ids for item in host_spans):
            raise ValueError(f"No native draw samples for instrumented case {case.name}")
        dropped = max(item["droppedFrames"] for item in host_frames)
        frame_ids = sorted(item["frame"] for item in host_frames)
        if dropped:
            raise ValueError(f"Incomplete native trace for {case.name}: {dropped} dropped frames")
        if any(actual != expected for expected, actual in enumerate(frame_ids, 1)):
            raise ValueError(f"Incomplete native trace for {case.name}: noncontiguous frame IDs")
    for scenario in driver["scenarios"]:
        start, end = scenario["startMs"], scenario["endMs"]
        js = in_window(mod, start, end)
        js_built = [item for item in js if item["event"] == "buildRows"]
        frames = in_window(host_frames, start, end, "startMs")
        frame_ids = {item["frame"] for item in frames}
        spans = [item for item in host_spans if item["frame"] in frame_ids]
        provider = in_window([item for item in guest if item["role"] == "provider"], start, end)
        broker = in_window([item for item in guest if item["role"] == "broker" and "ms" in item], start, end)
        scenario.update({
            "native": native_metrics(frames, spans, js_built, gui) if host else None,
            "r13WindowSummaries": [item for item in js if item["event"] == "windowSummary"],
            "mod": {"buildBatches": len(js_built), "rowsBuilt": sum(item["end"] - item["first"] for item in js_built),
                    "phases": {kind: summary([item["ms"] for item in js if item["event"] == kind])
                               for kind in ("render", "buildRows", "positions", "applyRows", "syncVisible")}}
            if gui else None,
            "broker": process_samples(guest, "broker", start, end) if gui else None,
            "pi": process_samples(guest, "pi-rpc" if gui else "pi-tui", start, end),
            "brokerTimings": {kind: summary([item["ms"] for item in broker if item["event"] == kind])
                              for kind in sorted({item["event"] for item in broker})},
            "offlineReply": [item["event"] for item in provider],
        })
    return {**driver, "history": history, "sources": {"modRecords": len(mod), "nativeRecords": len(host), "guestRecords": len(guest)}}


def table(cases: list[dict]) -> str:
    lines = ["# Native GUI v2 benchmark", "", "All times are in milliseconds. TUI has no GUI list or broker.", "",
             "| Fixture | Build | Scenario | Input evidence | Frames | Draw p50 / p95 / p99 / max | >16.7 | Unchanged rows | Blank / tool placeholder frames | App / broker CPU |",
             "|---|---|---|---|---:|---|---:|---:|---|---|"]

    def show(value) -> str:
        return "n/a" if value is None else str(value)

    for case in cases:
        for scenario in case["scenarios"]:
            native = scenario["native"] or {}
            draw = native.get("drawWallMs", {})
            values = [case["fixture"], case["revision"], scenario["id"], scenario["status"], draw.get("count"),
                      " / ".join(show(draw.get(key)) for key in ("p50", "p95", "p99", "max")), native.get("framesOver16_7Ms"),
                      native.get("unchangedRematerializations"),
                      show(native.get("blankListFrames")) + " / " + show(native.get("toolPlaceholderBuildFrames")),
                      show((scenario.get("app") or {}).get("cpuMs")) + " / " + show((scenario["broker"] or {}).get("cpuMs"))]
            lines.append("| " + " | ".join(map(show, values)) + " |")
    return "\n".join(lines) + "\n"


def repeatability(first: list[dict], second: list[dict]) -> list[dict]:
    def p95(cases: list[dict]) -> dict:
        return {(case["fixture"], case["revision"], scenario["id"]): scenario["native"]["drawWallMs"]["p95"]
                for case in cases for scenario in case["scenarios"]
                if scenario["status"] == "ok" and scenario["native"] and scenario["native"]["drawWallMs"]["count"]}

    a, b = p95(first), p95(second)
    return [{"fixture": key[0], "revision": key[1], "scenario": key[2], "repeat1P95Ms": a[key], "repeat2P95Ms": b[key],
             "observedHalfBandMs": round(abs(a[key] - b[key]) / 2, 3), "midpointMs": median((a[key], b[key]))}
            for key in sorted(a.keys() & b.keys())]


def repeat_table(rows: list[dict]) -> str:
    lines = ["", "## Repeatability", "",
             "Observed p95 half-spread across two runs, not a confidence interval. Unverified actions are excluded.", "",
             "| Fixture | Build | Scenario | Run 1 p95 | Run 2 p95 | Half-spread |",
             "|---|---|---|---:|---:|---:|"]
    for row in rows:
        lines.append("| {fixture} | {revision} | {scenario} | {repeat1P95Ms} | {repeat2P95Ms} | {observedHalfBandMs} |".format(**row))
    return "\n".join(lines) + "\n"


def unverified_scenarios(cases: list[dict], require_native: bool) -> list[dict]:
    issues = []
    for case in cases:
        key = f'{case["revision"]}-{case["fixture"]}'
        gui = case["view"] == "gui-v2"
        scenarios = {item["id"]: item for item in case["scenarios"]}
        actions = (SPLIT_GUI_ACTIONS if case["revision"] == "tip" else GUI_ACTIONS) if gui else COMMON_ACTIONS
        for action in actions:
            item = scenarios.get(action)
            status = item["status"] if item else "missing"
            if status == "ok" and require_native and action != "idle":
                if not (item["native"] or {}).get("drawWallMs", {}).get("count"):
                    status = "no-native-draw"
            if status != "ok":
                issues.append({"case": key, "scenario": action, "status": status})
    return issues


def history_pins(cases: list[dict]) -> dict[tuple[str, str], str]:
    return {(case["fixture"], case["revision"]): case["history"]["payloadSha256"] for case in cases}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--compare", type=Path, help="results.json from another run at the same pins")
    parser.add_argument("--require-native", action="store_true", help="reject cases without a native draw trace")
    args = parser.parse_args()
    cases = [analyze_case(path.parent, require_native=args.require_native)
             for path in sorted(args.output.glob("*/scenarios.json"))]
    exits = {path.parent.name: int(path.read_text().strip()) for path in sorted(args.output.glob("*/driver-exit.txt"))}
    failures = [{"case": name, "driverExit": code} for name, code in exits.items() if code != 0]
    if not cases and not failures:
        raise RuntimeError("No case wrote a result or driver exit receipt")
    binary_hashes = [line.split()[0] for line in (args.output / "binaries.sha256").read_text().splitlines()]
    revisions = (args.output / "stereo-revisions.txt").read_text().splitlines()
    unverified = unverified_scenarios(cases, args.require_native)
    result = {"schema": 1, "pins": {"appCorePi": binary_hashes, "revisions": revisions}, "cases": cases,
              "failedCases": failures, "unverifiedScenarios": unverified}
    incomplete_comparison = False
    if args.compare:
        other = json.loads(args.compare.read_text())
        if other["pins"] != result["pins"]:
            raise ValueError("Compare only runs with the same App, Core, Pi and Stereo View pins.")
        first_histories, second_histories = history_pins(other["cases"]), history_pins(cases)
        if first_histories.keys() != second_histories.keys():
            raise ValueError("Compare only runs with the same benchmark cases.")
        for key, digest in second_histories.items():
            if digest != first_histories[key]:
                raise ValueError(f"History payload differs for {key[0]} / {key[1]}.")
        incomplete_comparison = bool(other["failedCases"] or unverified_scenarios(other["cases"], args.require_native))
        result["repeatability"] = repeatability(other["cases"], cases)
    (args.output / "results.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    report = table(cases)
    if args.compare:
        report += repeat_table(result["repeatability"])
    if failures:
        report += "\nDriver failures: " + ", ".join(item["case"] for item in failures) + ".\n"
    if unverified:
        report += "\nUnverified required scenarios:\n\n"
        report += "".join("- {case} / {scenario}: {status}\n".format(**item) for item in unverified)
    if incomplete_comparison:
        report += "\nThe comparison run did not verify every required scenario.\n"
    (args.output / "results.md").write_text(report, encoding="utf-8")
    print(f"Results: {args.output / 'results.json'}")
    return int(bool(failures or unverified or incomplete_comparison))


if __name__ == "__main__":
    raise SystemExit(main())
