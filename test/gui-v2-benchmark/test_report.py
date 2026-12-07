"""Verify aggregation joins frame intervals without mistaking discarded work for a present."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from report import analyze_case, main, native_metrics, process_samples, repeat_table, repeatability, summary


def frame(number: int, start: float, end: float, status: str) -> dict:
    return {"frame": number, "startMs": start, "endMs": end, "wallMs": end - start,
            "status": status, "droppedFrames": 0}


def span(number: int, name: str, end: float, duration: float, detail=None) -> dict:
    return {"frame": number, "name": name, "endMs": end, "wallMs": duration, "cpuCycles": None, "detail": detail}


class ReportTest(unittest.TestCase):
    def test_draw_history_does_not_count_present_only_as_an_empty_draw(self):
        frames = [frame(1, 0, 20, "draw"), frame(2, 20, 21, "present_only"), frame(3, 25, 30, "draw")]
        empty = dict(list="rpc-preview-activity", itemCount=100, first=20, end=24, placed=0,
                     viewportStartPx=140, viewportEndPx=320)
        spans = [span(1, "draw", 19, 18), span(1, "list_prepaint", 16, 8, empty),
                 span(1, "present", 20, 1), span(2, "present", 21, 1), span(3, "draw", 30, 5),
                 span(3, "list_prepaint", 29, 1, empty)]
        spans += [dict(span(3, "list_render_range", 27, 1, {"measuring": True}), id=5),
                  dict(span(3, "list_materialize", 27, 0.1, {"roots": 1}), parent=5),
                  dict(span(3, "list_render_range", 29, 1, {"measuring": False}), id=6),
                  dict(span(3, "list_materialize", 29, 0.5, {"roots": 4}), parent=6)]
        batches = [dict(epochMs=28, created=2, changed=0, unchanged=2, unchangedOverlap=2, placeholders=1),
                   dict(epochMs=23, created=9, changed=0, unchanged=0, unchangedOverlap=0, placeholders=0)]
        result = native_metrics(frames, spans, batches, gui=True)
        self.assertEqual(result["drawWallMs"], summary([18, 5]))
        self.assertEqual(result["presentOnly"], 1)
        self.assertEqual(result["framesOver16_7Ms"], 1)
        self.assertEqual(result["blankListFrames"], 1)
        self.assertEqual(result["nativeRowsMaterializedPerFrame"], summary([0, 4]))
        self.assertEqual(result["unchangedRematerializations"], 2)
        self.assertEqual(result["toolPlaceholderBuildFrames"], 1)
        self.assertEqual(result["unmatchedBuildBatches"], 1)

    def test_cpu_uses_counters_from_same_sampled_process(self):
        samples = [dict(event="process", role="broker", epochMs=ms, pid=pid, rssBytes=rss,
                        cpu={"user": cpu, "system": 1000})
                   for ms, pid, rss, cpu in [(100, 1, 30, 1000), (200, 1, 40, 4000), (300, 2, 25, 100)]]
        self.assertEqual(process_samples(samples, "broker", 50, 250),
                         {"cpuMs": 3.0, "coveredMs": 100, "sampleCount": 2,
                          "rssBytes": {"start": 30, "end": 40, "peak": 40}})
        self.assertIsNone(process_samples(samples, "broker", 50, 350))

    def test_repeat_spread_excludes_unverified_input(self):
        def case(p95: float, status: str) -> dict:
            return dict(fixture="real", revision="tip", scenarios=[
                dict(id="wheel-up", status=status, native={"drawWallMs": {"p95": p95, "count": 75}})])
        self.assertEqual(repeatability([case(5, "ok")], [case(7, "attempted")]), [])
        paired = repeatability([case(5, "ok")], [case(7, "ok")])
        self.assertEqual(paired[0]["observedHalfBandMs"], 1.0)
        self.assertIn("| real | tip | wheel-up | 5 | 7 | 1.0 |", repeat_table(paired))

    def test_provider_done_does_not_override_driver_failure(self):
        with TemporaryDirectory() as directory:
            case = Path(directory)
            driver = {"view": "tui", "scenarios": [{"id": "streaming", "status": "failed", "startMs": 0, "endMs": 10}]}
            (case / "scenarios.json").write_text(json.dumps(driver))
            (case / "history.json").write_text("{}")
            (case / "guest.jsonl").write_text('{"role":"provider","event":"providerDone","epochMs":5}\n')
            result = analyze_case(case)["scenarios"][0]
            self.assertEqual(result["offlineReply"], ["providerDone"])
            self.assertEqual(result["status"], "failed")

    def test_unverified_required_input_fails_run_but_keeps_report(self):
        with TemporaryDirectory() as directory:
            output = Path(directory)
            case = output / "tip-real"
            case.mkdir()
            (output / "binaries.sha256").write_text("app  a\ncore  b\npi  c\n")
            (output / "stereo-revisions.txt").write_text("tip\nbefore\n")
            (case / "driver-exit.txt").write_text("0\n")
            (case / "history.json").write_text('{"payloadSha256":"fixture"}')
            actions = ("idle", "wheel-up", "wheel-down", "thumb-drag", "jump-start", "jump-end", "hover-sweep",
                       "expand-bash", "collapse-bash", "expand-code", "collapse-code", "streaming",
                       "scroll-expanded-bash", "scroll-expanded-code")

            def run(bash_status: str) -> int:
                scenarios = [dict(id=action, status=bash_status if action == "collapse-bash" else "ok", startMs=0, endMs=10)
                             for action in actions]
                (case / "scenarios.json").write_text(json.dumps({
                    "view": "gui-v2", "revision": "tip", "fixture": "real", "scenarios": scenarios,
                }))
                with patch("sys.argv", ["report.py", str(output)]):
                    return main()

            self.assertEqual(run("skipped"), 1)
            result = json.loads((output / "results.json").read_text())
            self.assertEqual(result["unverifiedScenarios"], [
                {"case": "tip-real", "scenario": "collapse-bash", "status": "skipped"},
            ])
            self.assertEqual(run("ok"), 0)
            comparison = output / "comparison.json"
            other = json.loads((output / "results.json").read_text())
            other["cases"][0]["fixture"] = "synthetic"
            comparison.write_text(json.dumps(other))
            with patch("sys.argv", ["report.py", str(output), "--compare", str(comparison)]):
                with self.assertRaises(ValueError):
                    main()

    def test_instrumented_case_requires_a_native_draw(self):
        with TemporaryDirectory() as directory:
            case = Path(directory)
            (case / "scenarios.json").write_text(json.dumps({"view": "tui", "scenarios": []}))
            (case / "history.json").write_text("{}")
            self.assertEqual(analyze_case(case)["sources"]["nativeRecords"], 0)
            with self.assertRaises(ValueError):
                analyze_case(case, require_native=True)

            def trace(*items):
                (case / "host.jsonl").write_text("".join(json.dumps(item) + "\n" for item in items))

            trace(dict(frame(1, 0, 1, "present_only"), type="frame"),
                  dict(span(1, "present", 1, 1), type="span"))
            with self.assertRaises(ValueError):
                analyze_case(case, require_native=True)

            trace(dict(frame(1, 1, 2, "draw"), type="frame"), dict(span(1, "draw", 2, 1), type="span"))
            self.assertEqual(analyze_case(case, require_native=True)["sources"]["nativeRecords"], 2)

    def test_instrumented_case_rejects_lost_native_frames(self):
        with TemporaryDirectory() as directory:
            case = Path(directory)
            (case / "scenarios.json").write_text(json.dumps({"view": "tui", "scenarios": []}))
            (case / "history.json").write_text("{}")
            for second_id, dropped in [(2, 1), (3, 0)]:
                with self.subTest(second_id=second_id, dropped=dropped):
                    trace = [dict(frame(1, 0, 1, "draw"), type="frame"),
                             dict(span(1, "draw", 1, 1), type="span"),
                             dict(frame(second_id, 1, 2, "draw"), type="frame", droppedFrames=dropped),
                             dict(span(second_id, "draw", 2, 1), type="span")]
                    (case / "host.jsonl").write_text("".join(json.dumps(item) + "\n" for item in trace))
                    with self.assertRaises(ValueError):
                        analyze_case(case, require_native=True)


if __name__ == "__main__":
    unittest.main()
