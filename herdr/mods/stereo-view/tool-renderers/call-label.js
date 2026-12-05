import { stringWidth } from "../wrap.js";
import { detailColors, mutedToolStatus } from "./presentation.js";

export const CALL_LABEL_GAP = 8;
const DOT_SLOT = 10;
const DOT_GAP = 4;
const WAITING = new Set(["generating", "queued", "running"]);
const STATUS = { generating: "Writing", queued: "Queued", running: "Running", completed: "Done", failed: "Failed", "no-result": "No result" };

export function callMetrics(row, showDuration = true) {
  const ms = row.durationMs;
  const duration = showDuration && (Number.isFinite(ms) && ms >= 0
    ? ms >= 1000 ? (ms / 1000).toFixed(1) + " s" : Math.round(ms) + " ms"
    : row.duration);
  const exit = Number.isSafeInteger(row.exitCode) ? "exit " + row.exitCode : "";
  return { duration, exit, metrics: [duration, exit].filter(Boolean).join(" · ") };
}

function callName(row) {
  const name = /^remote_(?:bash|powershell)$/.test(row.name) ? row.name.slice(7) : row.name;
  return row.count ? name + " ×" + row.count : name;
}

export function callDisclosureLabel(row, open, showDuration = true) {
  const { metrics } = callMetrics(row, showDuration);
  const label = row.count ? row.name + " ×" + row.count : row.name;
  return [`${open ? "Collapse" : "Expand"} ${label}`, STATUS[row.status], metrics, row.hint].filter(Boolean).join(" · ");
}

const NAME_MIN_CELLS = 3;

function callLabelFit(row, ctx) {
  const size = ctx.monoSize ?? ctx.codeSize ?? ctx.fontSize;
  const advance = size * .62;
  const label = callName(row);
  const { metrics } = callMetrics(row, ctx.showDuration);
  const remaining = ctx.width - DOT_SLOT - DOT_GAP - stringWidth(label) * advance;
  const metricsWidth = metrics ? stringWidth(metrics) * advance + CALL_LABEL_GAP : 0;
  const compact = !!metrics && Number.isSafeInteger(row.exitCode) && remaining < metricsWidth;
  const showMetrics = !!metrics && !compact && (Number.isSafeInteger(row.exitCode) ||
    remaining >= metricsWidth + (row.hint ? CALL_LABEL_GAP + NAME_MIN_CELLS * advance : 0));
  const tail = remaining - (showMetrics ? metricsWidth : 0);
  const showHint = !!row.hint && tail >= CALL_LABEL_GAP + NAME_MIN_CELLS * advance;
  const status = row.status !== "completed" ? STATUS[row.status] : undefined;
  const showStatus = !!status && tail >= CALL_LABEL_GAP + 10 * advance;
  const compactSize = Math.max(11, ctx.fontSize - 2);
  return { label, metrics, showMetrics, showHint, status, showStatus, compact, compactSize,
    lineHeight: ctx.callHeight ?? 26, metricHeight: compact ? Math.ceil(compactSize * 1.4) : 0 };
}

export function callLabelHeight(row, ctx) {
  const { lineHeight, metricHeight } = callLabelFit(row, ctx);
  return lineHeight + metricHeight;
}

/** Shared name, status marker, metrics and argument cell. Time and action
 * columns belong to the outer transcript, not the call label. */
export function paintCallLabel(gpui, row, ctx) {
  const { div, h_flex, v_flex } = gpui;
  const { theme: t, width, fontSize, monoFamily = ctx.fontFamily, monoSize = ctx.codeSize ?? fontSize } = ctx;
  const { label, metrics, showMetrics, showHint, status, showStatus, compact, compactSize, lineHeight, metricHeight } = callLabelFit(row, ctx);
  const waiting = WAITING.has(row.status);
  const queued = row.status === "queued" || row.status === "generating";
  const color = waiting ? t.working ?? t.accent : row.status === "completed" ? t.ansi2 ?? t.done
    : row.status === "failed" ? t.danger ?? t.ansi1 : t.unknown ?? t.muted;
  const tint = ctx.detailTint ?? t.muted;
  const danger = detailColors(t, ctx.toolSurface ?? t.surface).dangerText;
  const ink = mutedToolStatus(t, color);
  const dot = ctx.paintCallStatus?.(color, queued ? 5 : 6, waiting) ??
    h_flex().size(DOT_SLOT).flex_none().relative().top(.667).rounded_full()
      .justify_center().items_center().when(waiting && !!ink, el => el.bg(ink.slice(0, 7) + "24"))
      .child(div().size(queued ? 5 : 6).rounded_full().bg(ink));
  const mono = () => div().font_family(monoFamily).text_size(monoSize);
  const line = h_flex().w_full().min_w(0).items_center().gap(CALL_LABEL_GAP)
    .h(lineHeight).flex_none()
    .child(h_flex().min_w(0).items_center().gap(DOT_GAP)
      .child(dot)
      .child(mono().min_w(0).truncate().font_semibold().text_color(t.foreground).child(label)))
    .when(showMetrics, el => el.child(mono().flex_none().whitespace_nowrap()
      .text_color(row.exitCode ? danger : tint).child(metrics)))
    .when(showStatus, el => el.child(div().flex_none().font_family(ctx.fontFamily).text_size(fontSize)
      .whitespace_nowrap().text_color(tint).child(status)))
    .when(showHint, el => el.child(ctx.paintCallSummary?.(row, width) ??
      mono().min_w(0).flex_1().truncate().text_color(tint).child(row.hint)));
  // Use only the space remaining beside the clock and disclosure affordance.
  // A full-width non-shrinking line makes the measured hint overflow that slot.
  return v_flex().flex_1().min_w(0).child(line)
    // Keep an unabridged tool name at the minimum. Both lines still belong
    // to the same disclosure.
    .when(compact, column => column.child(div().w_full().min_w(0).h(metricHeight).truncate().font_family(ctx.fontFamily)
      .text_size(compactSize).line_height(`${metricHeight}px`).text_color(row.exitCode ? danger : tint).child(metrics)));
}
