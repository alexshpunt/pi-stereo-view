import { paintRole } from "../rpc-typography.js";
import { stringWidth } from "../wrap.js";
import { detailColors, mutedToolStatus } from "./presentation.js";

export const CALL_LABEL_GAP = 8;
const DOT_SLOT = 10;
const DOT_GAP = 4;
const WAITING = new Set(["generating", "queued", "running"]);
const STATUS = { generating: "Writing", queued: "Queued", running: "Running", completed: "Done", failed: "Failed", "no-result": "No result" };
const finishedAsk = row => row.askStatus === "answered" || row.askStatus === "cancelled";

export function callMetrics(row, showDuration = true) {
  const done = finishedAsk(row);
  // A live background ask's tool duration only measures its queue receipt.
  const ms = row.durationMs;
  const duration = showDuration && (!row.askStatus || done) && (Number.isFinite(ms) && ms >= 0
    ? ms >= 1000 ? (ms / 1000).toFixed(1) + " s" : Math.round(ms) + " ms"
    : row.duration);
  const exit = row.askStatus ?? (row.terminal ? row.terminal.label : Number.isSafeInteger(row.exitCode) ? "exit " + row.exitCode : "");
  return { duration, exit, metrics: [duration, exit].filter(Boolean).join(" · ") };
}

function callName(row) {
  const name = /^remote_(?:bash|powershell)$/.test(row.name) ? row.name.slice(7)
    : /^mcp__.+__ask_user$/.test(row.name) ? "ask_user" : row.name;
  return row.count ? name + " ×" + row.count : name;
}

export function callDisclosureLabel(row, open, showDuration = true) {
  const { metrics } = callMetrics(row, showDuration);
  const label = callName(row);
  return [`${open ? "Collapse" : "Expand"} ${label}`, row.terminal || row.askStatus ? undefined : STATUS[row.status], metrics, row.hint]
    .filter(Boolean).join(" · ");
}

const HINT_MIN_CELLS = 3;
const METRIC_SEPARATOR = " · ";
const METRIC_LINE_GAP = 4;
const NEXT_ROW_GAP = 8;
const ACTIVITY_MONO_BASELINE_OFFSET = 1; // Align the monospace glyphs with the neighboring UI-font clock.

function callLabelFit(row, ctx) {
  const monoSize = ctx.monoSize ?? ctx.codeSize ?? ctx.fontSize;
  const advance = (ctx.toolHint?.sizeDip ?? monoSize) * .62;
  const nameAdvance = (ctx.toolName?.sizeDip ?? monoSize) * .62;
  const metricAdvance = ctx.metaRole ? ctx.metaRole.sizeDip * .62 : advance;
  const label = callName(row);
  const metrics = callMetrics(row, ctx.showDuration);
  const firstLineEndInset = ctx.firstLineEndInset ?? 0;
  // Closed Activity rows can use the space beneath hover actions for the hint,
  // but the name and metrics need a clear lane even when those actions appear.
  const actionOverlay = ctx.firstLineActionOverlay ?? 0;
  const span = text => CALL_LABEL_GAP + stringWidth(text) * metricAdvance;
  const markerWidth = ctx.hideCallStatus ? 0 : DOT_SLOT + DOT_GAP;
  const remaining = ctx.width - firstLineEndInset - actionOverlay - markerWidth - stringWidth(label) * nameAdvance;
  const hintWidth = row.hint ? CALL_LABEL_GAP + Math.min(HINT_MIN_CELLS, stringWidth(row.hint)) * advance : 0;
  const metricText = finishedAsk(row) ? [metrics.duration, metrics.exit].filter(Boolean).join(" ")
    : row.askStatus && row.hint ? metrics.metrics + " ·" : metrics.metrics;
  const metricsWidth = metricText ? span(metricText) : 0;
  const doesNotFit = metricsWidth > 0 && remaining < metricsWidth + hintWidth;
  const wrapped = !ctx.singleLine && doesNotFit;
  const metricsHidden = !!ctx.singleLine && doesNotFit;
  const tail = remaining - (wrapped || metricsHidden ? 0 : metricsWidth);
  const status = row.status !== "completed" && !(row.status === "failed" && metrics.exit) && !row.terminal && !row.askStatus
    ? STATUS[row.status] : undefined;
  const showStatus = !ctx.hideCallStatus && !!status && tail >= span(status) + hintWidth;
  const showHint = !!row.hint && !(row.askStatus && wrapped) && tail + actionOverlay - (showStatus ? span(status) : 0) >= hintWidth;
  const callHeight = ctx.callHeight ?? 26;
  const nameHeight = Math.min(callHeight, Math.ceil(ctx.toolName?.lineHeightDip ?? monoSize * 1.618));
  const metricHeight = Math.ceil(ctx.metaRole?.lineHeightDip ?? monoSize * 1.2);
  // The name is centered in its fixed-height row; its trailing whitespace
  // already supplies part of the gap both above and below a wrapped line.
  const nameInset = (callHeight - nameHeight) / 2;
  return { label, metrics, showHint, status, showStatus, wrapped, metricsHidden, firstLineEndInset, monoSize, callHeight, nameHeight, metricHeight,
    beforeMetric: Math.max(0, METRIC_LINE_GAP - nameInset), afterMetric: Math.max(0, NEXT_ROW_GAP - nameInset) };
}

export function callLabelHeight(row, ctx) {
  const { callHeight, wrapped, metricHeight, beforeMetric, afterMetric } = callLabelFit(row, ctx);
  return callHeight + (wrapped ? beforeMetric + metricHeight + afterMetric : 0);
}

/** Shared name, status marker, metrics and argument cell. Time and action
 * columns belong to the outer transcript, not the call label. */
export function paintCallLabel(gpui, row, ctx) {
  const { div, h_flex, v_flex } = gpui;
  const { theme: t, monoFamily = ctx.fontFamily } = ctx;
  const { label, metrics, showHint, status, showStatus, wrapped, metricsHidden, firstLineEndInset, monoSize, callHeight, nameHeight,
    metricHeight, beforeMetric, afterMetric } = callLabelFit(row, ctx);
  const waiting = WAITING.has(row.status);
  const queued = row.status === "queued" || row.status === "generating";
  const color = waiting ? t.working ?? t.accent : row.askStatus === "cancelled" ? t.danger ?? t.ansi1
    : row.status === "completed" ? t.ansi2 ?? t.done
    : row.status === "failed" ? t.danger ?? t.ansi1 : t.unknown ?? t.muted;
  const tint = ctx.detailTint ?? t.muted;
  const danger = detailColors(t, ctx.toolSurface ?? t.surface).dangerText;
  const ink = mutedToolStatus(t, color);
  // A failed terminal ending keeps the full error hue (mockup preset 3); other dots stay muted.
  const strong = row.status === "failed" && !!row.terminal;
  // The caller supplies a pane- and row-scoped prefix for native layout probes.
  const probe = (el, part) => ctx.baselineProbeId ? el.id(`${ctx.baselineProbeId}-${part}`) : el;
  const dot = ctx.paintCallStatus?.(color, queued ? 5 : 6, waiting, strong) ??
    h_flex().size(DOT_SLOT).flex_none().rounded_full()
      .when(!ctx.textBaselines, el => el.relative().top(.667))
      .justify_center().items_center().when(waiting && !!ink, el => el.bg(ink.slice(0, 7) + "24"))
      .child(probe(div().size(queued ? 5 : 6).rounded_full().bg(strong ? color : ink), "status-dot"));
  const mono = (height = nameHeight) => div().font_family(monoFamily).text_size(monoSize).line_height(`${height}px`);
  const name = () => ctx.toolName ? paintRole(div(), ctx.toolName).font_weight(ctx.boldWeight ?? ctx.toolName.weight) : mono();
  const hint = () => ctx.toolHint ? paintRole(div(), ctx.toolHint)
    .when(ctx.singleLine && !ctx.textBaselines, el => el.relative().top(ACTIVITY_MONO_BASELINE_OFFSET)) : mono();
  const metadata = () => ctx.metaRole ? paintRole(div(), ctx.metaRole) : mono(metricHeight);
  const metric = (part, text, color = tint) => probe(metadata().flex_none().whitespace_nowrap().text_color(color).child(text), part);
  // Leave the actions their own lane. At 280 DIP the remaining line may
  // be shorter than its measured text, so let the native text ellipsize.
  const askDone = finishedAsk(row);
  const completedLine = () => probe(metadata().min_w(0).when(!ctx.paintResponseUsage, el => el.flex_1()).pr(4).truncate().text_color(tint)
    .child([[metrics.duration, metrics.exit].filter(Boolean).join(" "), row.hint].filter(Boolean).join(METRIC_SEPARATOR)), "completion");
  const metricLine = () => h_flex().h(metricHeight).flex_none()
    .when(ctx.textBaselines, el => el.items_baseline()).when(!ctx.textBaselines, el => el.items_center())
    .when(!!metrics.duration, el => el.child(metric("duration", metrics.duration)))
    .when(!!metrics.duration && !!metrics.exit, el => el.child(metric("separator", METRIC_SEPARATOR)))
    .when(!!metrics.exit, el => el.child(metric("exit", row.askStatus && row.hint ? metrics.exit + " ·" : metrics.exit,
      !row.askStatus && (row.terminal ? row.terminal.tone === "bad" : row.exitCode !== 0) ? danger : tint)))
    .when(!!row.askStatus && wrapped && !!row.hint, el => el.child(
      probe(hint().pl(CALL_LABEL_GAP).min_w(0).flex_1().truncate().text_color(tint).child(row.hint), "hint")));
  const line = h_flex().w_full().min_w(0).gap(CALL_LABEL_GAP).flex_none()
    .when(ctx.textBaselines, el => el.items_baseline())
    .when(!ctx.textBaselines, el => el.items_center().h(callHeight))
    .when(firstLineEndInset > 0, el => el.pr(firstLineEndInset))
    .child(h_flex().flex_none().gap(DOT_GAP)
      .when(ctx.textBaselines, el => el.items_baseline()).when(!ctx.textBaselines, el => el.items_center())
      .when(!ctx.hideCallStatus, el => el.child(probe(ctx.textBaselines ? dot.self_center() : dot, "status-box")))
      .child(ctx.paintCallNamePlaceholder ? ctx.paintCallNamePlaceholder() : probe(name().flex_none().text_color(t.foreground).child(label), "name")))
    .when(!!metrics.metrics && !wrapped && !metricsHidden, el => el.child(askDone ? completedLine() : metricLine()))
    .when(showStatus, el => el.child(probe(metadata().flex_none().whitespace_nowrap().text_color(tint).child(status), "status")))
    .when(showHint && (!askDone || metricsHidden), el => el.child((row.askStatus ? undefined : ctx.paintCallSummary?.(row, ctx.width - firstLineEndInset, !!ctx.paintResponseUsage)
      ?.when(ctx.singleLine && !ctx.textBaselines, summary => summary.relative().top(ACTIVITY_MONO_BASELINE_OFFSET))) ??
      probe(hint().min_w(0).when(!ctx.paintResponseUsage, el => el.flex_1()).truncate().text_color(tint).child(row.hint), "hint")))
    .when(!!ctx.paintResponseUsage, el => el.child(h_flex().flex_none().child(ctx.paintResponseUsage())));
  // Center the first baseline-aligned line as a unit without giving its text boxes a fixed height.
  const firstLine = ctx.textBaselines ? h_flex().w_full().h(callHeight).flex_none().items_center().child(line) : line;
  return v_flex().flex_1().min_w(0).child(firstLine)
    .when(wrapped, el => el.child((askDone ? h_flex().h(metricHeight).child(completedLine()) : metricLine())
      .w_full().min_w(0).pl(ctx.hideCallStatus ? 0 : DOT_SLOT + DOT_GAP).mt(beforeMetric).mb(afterMetric).overflow_hidden()));
}
