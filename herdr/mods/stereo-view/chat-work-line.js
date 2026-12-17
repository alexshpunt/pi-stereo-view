import { div, svg } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { rpcFold } from "./rpc-fold.js";
import { focusRing } from "./rpc-focus-ring.js";
import { paintRole } from "./rpc-typography.js";
import { formatWorkDuration, workDotFrame, workDurationCells } from "./chat-work-line-model.js";

const DIGITS = "0123456789";
const DOT_SIZE = 3;
const DOT_GAP = 2.5;
const DOT_BASELINE_RISE = 3; // Align shape bottoms with the text baseline, not the flex box bottom.
const FOLD_BASELINE_RISE = 5; // Baseline-aligned fold box needs lifting to the text's x-height.
const BODY_RADIUS = 6;
const BODY_RAIL = 2;
export const WORK_BODY_INSET = 12; // Symmetric content and copy-glyph inset.
const FRAME_RADIUS = 8;
const HEADER_INSET = 6;
const HEADER_GAP = 6;
const HEADER_CONTROL = 22;
const HEADER_ICON_MAX = 12;
const HEADER_ICON_CAP = 0.7; // Keep action glyphs within the cap height of the inherited text.
const HEADER_CONTROL_RADIUS = 4;
const FRAME_BODY_TOP = 2;
const FRAME_BODY_BOTTOM = 8;

/** Derive one work part's label and timer from its own boundaries, including cuts. */
export function workLinePresentation(work, now) {
  const live = work.state !== "done";
  const elapsed = live && Number.isFinite(work.startedAt) ? Math.max(0, now - work.startedAt) : work.duration;
  const milliseconds = elapsed >= 1000 ? elapsed : undefined;
  const labels = { thinking: "Thinking for", working: "Working for", thought: "Thought for", worked: "Worked for" };
  const label = Number.isFinite(milliseconds) ? labels[work.label] : labels[work.label].replace(/ for$/, "");
  return { live, milliseconds, label };
}

/** A shared, font-specific measurement; create one per chat view and keep it across renders. */
export class WorkDigitMetrics {
  constructor(wake) {
    this.wake = wake;
    this.key = "";
    this.widths = new Map();
  }

  select(role, weight) {
    const key = `${role.family}/${role.sizeDip}/${weight}`;
    if (key !== this.key) { this.key = key; this.widths.clear(); }
    return key;
  }

  record(key, digit, width) {
    if (key !== this.key || this.widths.get(digit) === width || width <= 0) return;
    this.widths.set(digit, width);
    this.wake();
  }

  width() { return this.widths.size === DIGITS.length ? Math.max(...this.widths.values()) : undefined; }
}

function timerInk(element, role, weight) {
  const styled = paintRole(element, role).font_weight(weight);
  if (typeof styled.tabular_numbers === "function") styled.tabular_numbers();
  return styled;
}

function digitProbes(id, metrics, role, weight) {
  const key = metrics.select(role, weight);
  const probes = h_flex().absolute().left_0().top_0().w(8192).opacity(0);
  for (const digit of DIGITS) {
    probes.child(timerInk(div().id(`${id}-digit-probe-${digit}`).flex_none().whitespace_nowrap(), role, weight)
      .on_size_change(({ width }) => metrics.record(key, digit, width)).child(digit));
  }
  return probes;
}

function duration(milliseconds, metrics, role, weight, probeId) {
  const row = h_flex().flex_none().items_baseline();
  const width = metrics.width();
  for (const [index, cell] of workDurationCells(milliseconds).entries()) {
    const ink = timerInk(div().id(`${probeId}-duration-${index}`).flex_none().whitespace_nowrap(), role, weight).child(cell.text);
    row.child(cell.digit && width !== undefined ? h_flex().flex_none().w(width).justify_center().child(ink) : ink);
  }
  return row;
}

function dots(t, frame, hovered, probeId) {
  const baseline = typeof globalThis.window?.text_baselines === "function";
  const row = h_flex().flex_none().items_baseline().gap(DOT_GAP);
  for (const [index, dot] of workDotFrame(frame, hovered).entries()) {
    row.child(div().id(`${probeId}-status-${index}`).relative().top(-(baseline ? 0 : DOT_BASELINE_RISE) - dot.lift).size(DOT_SIZE).rounded_full().bg(t.foreground).opacity(dot.opacity));
  }
  return row;
}

const WORK_VIEWS = [
  { id: "window", label: "Window", icon: "work-window" },
  { id: "whole", label: "Whole", icon: "work-whole" },
  { id: "strip", label: "Strip", icon: "work-strip" },
];

function workControl(id, label, icon, t, role, action, selected = false) {
  const glyphSize = Math.min(HEADER_ICON_MAX, role.sizeDip * HEADER_ICON_CAP);
  return Button.new(id).size(HEADER_CONTROL).flex_none().rounded(HEADER_CONTROL_RADIUS)
    .cursor_pointer().tab_stop(true).accessibility_label(label).tooltip(label)
    .text_color(selected ? t.foreground : t.muted)
    .when(selected, node => node.bg(t.background))
    .hover(node => node.bg(t.hover).text_color(t.foreground))
    .focus_visible(node => node.border_1().border_color(t.accent))
    .on_click((_event, cx) => { cx.stop_propagation(); action(); })
    .child(svg(`mods/stereo-view/icons/${icon}.svg`).size(glyphSize));
}

function workHeaderControls({ id, t, role, view, effectiveView, backToStrip,
  onViewChange, onShowWhole, onBackToStrip, onToggle }) {
  const segmented = h_flex().flex_none().items_center().rounded(HEADER_CONTROL_RADIUS)
    .border_1().border_color(t.border ?? t.muted);
  for (const option of WORK_VIEWS) {
    segmented.child(workControl(`chat-work-${id}-view-${option.id}`, option.label, option.icon,
      t, role, () => onViewChange(option.id), option.id === view));
  }
  const controls = h_flex().flex_none().items_center().gap(HEADER_GAP).child(segmented);
  if (backToStrip) {
    controls.child(workControl(`chat-work-${id}-back-strip`, "Back to strip", "restore",
      t, role, onBackToStrip));
  } else if (effectiveView !== "whole") {
    controls.child(workControl(`chat-work-${id}-show-whole`, "Show this group whole", "maximize",
      t, role, onShowWhole));
  }
  return controls.child(workControl(`chat-work-${id}-collapse`, "Collapse", "ask-up", t, role, onToggle));
}

/**
 * Paint one work group. The caller owns `open`, `hovered`, focus, elapsed time,
 * and the shared animation clock. Render only visible rows; run that clock only
 * while at least one live row is on screen and the window is visible.
 * `body` is the already-painted History/reasoning content; no row view is copied.
 */
export function renderWorkLine({ id, label, milliseconds, live, open, hovered, frame, t, role,
  metrics, focus, onHover, onToggle, body, inBubble, view, effectiveView = view, backToStrip = false,
  onViewChange, onShowWhole, onBackToStrip, headerOnly = false, stuck = false }) {
  const renderId = headerOnly ? `${id}-sticky` : id;
  const probeId = `baseline-chat-work-${renderId}`;
  const weight = role.weight;
  const segments = typeof label === "string" ? [{ text: label }] : label;
  const labelText = segments.map(segment => segment.text).join("");
  const heading = h_flex().id(`chat-work-${renderId}`).relative().flex_none().items_baseline().cursor_pointer()
    .tab_stop(true).role("button").accessibility_label(`${labelText}${Number.isFinite(milliseconds) ? ` ${formatWorkDuration(milliseconds)}` : ""}, ${open ? "expanded" : "collapsed"}`)
    .opacity(hovered ? 0.9 : 0.5).text_color(t.foreground)
    .on_hover(onHover).on_click(onToggle)
    .on_key_down((event, cx) => {
      if (event.key === "enter" || event.key === "space" || event.key === " ") { cx.stop_propagation(); onToggle(); }
    });
  if (segments.some(segment => segment.truncate ?? segment.weight !== undefined)) heading.min_w(0).max_w_full();
  if (focus) heading.track_focus(focus);
  focusRing(heading, t);
  if (Number.isFinite(milliseconds)) heading.child(digitProbes(`chat-work-${renderId}`, metrics, role, weight));
  for (const [index, segment] of segments.entries()) {
    const truncates = segment.truncate ?? segment.weight !== undefined;
    const ink = paintRole(truncates ? div().min_w(0).truncate() : div().flex_none().whitespace_nowrap(), role)
      .id(`${probeId}-label-${index}`);
    if (segment.weight !== undefined) ink.font_weight(segment.weight);
    if (truncates) ink.tooltip(segment.text);
    const trailingSpace = index === segments.length - 1 && Number.isFinite(milliseconds) ? " " : "";
    heading.child(ink.child(segment.text + trailingSpace));
  }
  if (Number.isFinite(milliseconds)) heading.child(duration(milliseconds, metrics, role, weight, probeId));
  const baseline = typeof globalThis.window?.text_baselines === "function";
  if (live) heading.child(h_flex().ml(role.sizeDip * 0.3).when(baseline, el => el.self_center()).child(dots(t, frame, hovered, probeId)));
  if (open && !view) heading.child(h_flex().ml(role.sizeDip * 0.3)
    .when(baseline, el => el.self_center()).when(!baseline, el => el.relative().top(-FOLD_BASELINE_RISE))
    .child(rpcFold({ h_flex, svg: path => svg(path).id(`${probeId}-fold`) }, true, t.foreground, baseline)));

  if (open && view) {
    const surface = inBubble ? t.surface ?? t.background : t.raised ?? t.surface;
    const header = h_flex().id(`chat-work-${renderId}-header`).w_full().min_w(0).flex_none()
      .items_center().gap(HEADER_GAP).pl(WORK_BODY_INSET).pr(HEADER_INSET).py(HEADER_INSET)
      .bg(surface)
      .when(stuck, node => node.border_b_1().border_color(t.border ?? t.muted).shadow_md())
      .child(div().flex_1().min_w(0).overflow_hidden().child(heading))
      .child(workHeaderControls({ id: renderId, t, role, view, effectiveView, backToStrip,
        onViewChange, onShowWhole, onBackToStrip, onToggle }));
    if (headerOnly) return header;
    return v_flex().id(`chat-work-${renderId}-frame`).w_full().min_w(0).rounded(FRAME_RADIUS)
      .border_1().border_color(t.border ?? t.muted).bg(surface).child(header)
      .child(v_flex().id(`chat-work-${renderId}-frame-body`).w_full().min_w(0).px(WORK_BODY_INSET).pt(FRAME_BODY_TOP).pb(FRAME_BODY_BOTTOM).child(body));
  }

  const root = v_flex().id(`chat-work-${renderId}-root`).w_full().min_w(0).items_start().child(heading);
  if (open) {
    const box = v_flex().id(`chat-work-${renderId}-box`).relative().w_full().min_w(0).mt(5).rounded_tr(BODY_RADIUS).rounded_br(BODY_RADIUS)
      .px(WORK_BODY_INSET).pt(6).pb(7);
    // Use the surface token over the bubble; a separate layer leaves the rows opaque.
    box.child(div().absolute().inset_0().rounded_tr(BODY_RADIUS).rounded_br(BODY_RADIUS)
      .bg(inBubble ? t.background : (t.raised ?? t.surface)).opacity(inBubble ? 0.65 : 0.5));
    box.child(div().absolute().left_0().top_0().h_full().w(BODY_RAIL).bg(t.border ?? t.muted));
    box.child(body);
    root.child(box);
  }
  return root;
}
