import { div } from "gpui-kit";
import { h_flex, TextView } from "gpui-base";
import { plainHtml } from "./rpc-preview-tools.js";
import { activityClockSample, CLOCK_INK_PAD } from "./rpc-activity-clock.js";
import { rpcNoticeSignalColor, rpcStatusColor } from "./rpc-turn-colors.js";

const DOT_SIZE = 8;
const ROW_GAP = 8;
const DOT_INSET = 3;
const ROW_PAD = 2;

const severityLabel = { info: "Information", warning: "Warning", error: "Error" };

function noticeColors(t, severity) {
  if (severity === "info") return { dot: rpcStatusColor(t, t.info ?? t.ansi4), text: t.foreground };
  const signal = severity === "error" ? t.ansi1 ?? t.blocked : t.working ?? t.ansi3;
  const ink = rpcNoticeSignalColor(t, signal);
  return { dot: ink, text: ink };
}

/** Keep the clock and dot centred on the first line; only the body grows when it wraps. */
export function renderNotice(row, { t, textRole, firstLine, clock, copy, probe = `baseline-notice-${row.id}` }) {
  const severity = severityLabel[row.severity];
  const ink = noticeColors(t, row.severity);
  const label = `${severity}: ${row.text}`;
  const baseline = typeof globalThis.window?.text_baselines === "function";
  const line = h_flex().id(`rpc-extension-notice-${row.id}`).w_full().min_w(0)
    .when(baseline, el => el.items_baseline()).when(!baseline, el => el.items_start()).gap(ROW_GAP)
    .py(ROW_PAD).role("group").accessibility_label(label);
  if (clock) line.child(clock);
  line.child(h_flex().flex_none().h(firstLine).items_center().px(DOT_INSET)
    .when(baseline, el => el.self_start())
    .child(div().id(`${probe}-dot`).size(DOT_SIZE).rounded_full().bg(ink.dot)
      .when(row.severity === "info", dot => dot.opacity(0.55)).tooltip(severity)));
  const body = TextView.html(`rpc-notice-text-${row.id}`, plainHtml(row.text))
    .selectable(true).scrollable(false).text_color(ink.text);
  line.child(div().flex_1().min_w(0).child(textRole(body)));
  if (copy) line.child(baseline ? copy.self_start() : copy);
  return line;
}

/** The virtual list only measures the visible rows; use the same fixed columns for its estimates. */
export function estimateNotice(row, width, glyph, firstLine, showClock, copyHeight) {
  const clockWidth = showClock ? activityClockSample(false).length * glyph + 2 * CLOCK_INK_PAD + ROW_GAP : 0;
  const bodyWidth = width - clockWidth - DOT_SIZE - 2 * DOT_INSET - ROW_GAP - (copyHeight ? copyHeight + ROW_GAP : 0);
  const cols = Math.max(1, Math.floor(bodyWidth / glyph));
  const lines = row.text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / cols)), 0);
  return Math.max(copyHeight, lines * firstLine) + 2 * ROW_PAD;
}
