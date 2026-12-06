import { stringWidth } from "../wrap.js";
import { boundedViewport } from "./bounded-viewport.js";
import { SCROLL_PLATE_TOP, SCROLL_RAIL_LANE, SCROLL_SIDE_LANE } from "./scroll-layout.js";
import { CALL_LABEL_GAP, callDisclosureLabel, callLabelHeight, paintCallLabel } from "./call-label.js";
import { DETAIL_DISCLOSURE_GAP } from "./detail-group.js";
import { shellPanel } from "./terminal-specialty.js";
import { ToolDetailsCache } from "./cache.js";
import { collectToolCopy } from "./copy.js";
import { detectText } from "./model.js";
import { detailColors, toolHoverSurface } from "./presentation.js";
import { FENCE_LINE_RATIO, FENCE_TOP, LINE_RATIO, MONO_ADVANCE, PANEL_INSET as INSET,
  paintToolCopy, paintToolDetails } from "./render.js";

const RADIUS = 6;
const TARGET = 24;
const FOLD_ICON = 6;
const FOLD_GAP = 4;
const FOCUS_STROKE = 2;
const FOLD_PADDING = 6; // Air from the inner edge of the focus ring to the arrow.
const FOLD_OUTSET = FOLD_PADDING + FOCUS_STROKE;
const INDENT = 12;
const NARROW_SECTION_STEP = 6; // From the compact card's own fold column.
const LABEL_INSET = FOLD_ICON + FOLD_GAP;
const BODY_GAP = 16;
const SECTION_GAP = 16;
const SOURCE_TAIL_GAP = 4;
const ROW_GAP = 2;
const PANEL_HEIGHT = 248;
const sessions = new WeakMap();
const childRequests = new WeakMap();
const childRows = new WeakMap();
// Leave room under the broker request limit for top-level previews and images.
const CHILD_REQUEST_LIMIT = 4;

function stateFor(client, id) {
  if (!client) return { folds: new Map(), children: new Map() };
  let calls = sessions.get(client);
  if (!calls) sessions.set(client, calls = new ToolDetailsCache());
  let state = calls.get(id);
  if (!state) calls.set(id, state = { folds: new Map(), children: new ToolDetailsCache(32) });
  return state;
}

// The list's scroll and focus registries are keyed by the top-level row. Keep
// nested controls under it, with their own keys, so opening an image restores
// the correct thumbnail and virtualization releases its handles with the card.
function scopedControls(ctx, owner, key) {
  const { imageFocus, overflowScrolls } = ctx;
  const scoped = name => key + "/" + name;
  return {
    ...ctx,
    imageFocus: imageFocus && { handle: (_row, name) => imageFocus.handle(owner, scoped(name)) },
    openImage: ctx.openImage && ((bitmap, name) => ctx.openImage(bitmap, scoped(name))),
    overflowScrolls: overflowScrolls && {
      get: (_row, name) => overflowScrolls.get(owner, scoped(name)),
      attach: (_row, name) => overflowScrolls.attach(owner, scoped(name)),
    },
  };
}

function sourceFence(code) {
  let n = 2;
  for (const match of code.matchAll(/`+/g)) n = Math.max(n, match[0].length);
  const marker = "`".repeat(n + 1);
  return marker + "javascript\n" + code + (code.endsWith("\n") ? "" : "\n") + marker;
}

function maxColumns(lines) {
  let max = 1;
  for (const text of lines) max = Math.max(max, stringWidth(text));
  return max;
}

function note(gpui, ctx, value, tint) {
  const colors = detailColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface);
  return gpui.div().w_full().min_w(0).whitespace_normal().font_family(ctx.fontFamily)
    .text_size(ctx.fontSize).text_color(tint ?? colors.metadata).child(value);
}

function singleLine(gpui, ctx, size = ctx.fontSize) {
  const height = Math.ceil(size * LINE_RATIO);
  return gpui.div().min_w(0).h(height).line_height(`${height}px`).truncate().text_size(size);
}

function disclosure(gpui, id, label, open, onClick, ctx, state, { call, width, firstLineEndInset }) {
  const { Button, h_flex, svg } = gpui;
  const { theme: t, fontFamily } = ctx;
  const colors = detailColors(t, ctx.toolSurface ?? t.surface);
  const caption = call ? callDisclosureLabel(call, open, ctx.showDuration) : `${open ? "Collapse" : "Expand"} ${label}`;
  const hot = state.hotFold === id;
  const fold = ctx.paintSpecialtyFold?.(open, hot, ctx.toolSurface) ?? h_flex().size(FOLD_ICON).flex_none()
    .items_center().justify_center()
    .child(svg(`mods/stereo-view/icons/rpc-fold-${open ? "open" : "closed"}.svg`)
      .w(open ? FOLD_ICON : FOLD_ICON - 1).h(open ? FOLD_ICON - 1 : FOLD_ICON)
      .text_color(hot ? colors.foldHover : colors.foldRest));
  const callCtx = { ...ctx, width: width - FOLD_OUTSET - FOLD_ICON - CALL_LABEL_GAP, firstLineEndInset };
  const height = call ? callLabelHeight(call, callCtx) : TARGET;
  const content = call ? paintCallLabel(gpui, call, callCtx) : singleLine(gpui, ctx).font_family(fontFamily).text_color(colors.metadata).child(label);
  return Button.new(id).flex_1().min_w(0).h(height).ml(-FOLD_OUTSET).justify_start().rounded(RADIUS)
    .border_2().border_color("#00000000").px(FOLD_PADDING)
    .cursor_pointer().accessibility_label(caption)
    .focus_visible(el => el.border_color(t.accent))
    .on_click(onClick).child(h_flex().w_full().min_w(0).gap(call ? CALL_LABEL_GAP : FOLD_GAP)
      .when(!!call, el => el.items_start()).when(!call, el => el.items_center())
      .child(call ? h_flex().flex_none().h(ctx.callHeight ?? 26).items_center().child(fold) : fold).child(content));
}

function toggle(folds, key, open, ctx) {
  if (!open) ctx.revealToolSection?.();
  folds.set(key, !open);
  ctx.wake();
}

function codeViewport(gpui, id, row, source, state, ctx) {
  const lineHeight = Math.ceil((ctx.monoSize ?? ctx.codeSize ?? ctx.fontSize) * LINE_RATIO);
  const mono = lineHeight / FENCE_LINE_RATIO;
  const panel = detailColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface).panel;
  const lines = source.split("\n");
  const contentWidth = Math.ceil(maxColumns(lines.map(line => line.replaceAll("\t", "    "))) * mono * MONO_ADVANCE) + 2;
  // A static fence keeps highlighting and selection native. Compensate for
  // its fixed line-height ratio and remove the native header inset and border.
  const text = gpui.TextView.markdown(id + "/code", sourceFence(source)).raw_html(false).static_code(true, mono)
    .font_family(ctx.monoFamily ?? ctx.fontFamily).text_size(mono).text_color(ctx.theme.foreground)
    .selectable(true).scrollable(false).cursor_text().w_full().min_w(0);
  // Measure the native fence after shaping. Shifting it up hides the fence
  // chrome but a negative margin alone leaves that height in scroll extent.
  const inset = FENCE_TOP + 1;
  const slot = state.sourceLayout?.source === source ? state.sourceLayout : (state.sourceLayout = { source });
  const measured = gpui.div().id(id + "/source-size").w_full().min_w(0).child(text)
    .on_size_change(({ height }) => {
      const visualHeight = Math.max(1, height - inset);
      if (slot.height === visualHeight) return;
      slot.height = visualHeight;
      ctx.wake();
    });
  const content = gpui.div().relative().w_full().min_w(0)
    .when(slot.height === undefined, el => el.child(measured.mt(-inset)))
    .when(slot.height !== undefined, el => el.h(slot.height).overflow_hidden()
      .child(measured.absolute().top(-inset).left_0()));
  const contentHeight = slot.height ?? lines.length * lineHeight + 1;
  const size = { width: Math.max(1, ctx.width - 2 * INSET - SCROLL_SIDE_LANE),
    height: Math.min(PANEL_HEIGHT - SCROLL_PLATE_TOP - SCROLL_RAIL_LANE, contentHeight),
    contentWidth, contentHeight };
  return gpui.div().w_full().min_w(0).px(INSET).pt(SCROLL_PLATE_TOP).rounded(RADIUS).bg(panel)
    .child(boundedViewport(gpui, id + "/viewport", row, ctx, size, panel, content));
}

function requestSource(data, state, ctx) {
  if (state.source?.version === data.sourceVersion) return state.source;
  const slot = state.source = { version: data.sourceVersion, pending: true };
  const fields = { ...ctx.requestTool, version: data.sourceVersion };
  collectToolCopy(offset => ctx.copyClient.request("tool-source", { ...fields, offset })).then(
    text => { slot.text = text; },
    error => { slot.error = error.message; },
  ).finally(() => { slot.pending = false; ctx.wake(); });
  return slot;
}

const PART_LABELS = { text: "Text", console: "Console output", error: "Script error", image: "Image" };

function scriptPanel(gpui, row, data, ctx, renderChild) {
  const { div, h_flex, v_flex } = gpui;
  const id = "rpc-codemode-" + row.id;
  const client = ctx.copyClient;
  const state = stateFor(client, row.id);
  const body = v_flex().w_full().min_w(0).gap(SECTION_GAP);
  const narrow = ctx.narrowSpecialty ?? ctx.width < 160;
  const headerInset = depth => (narrow ? NARROW_SECTION_STEP : FOLD_OUTSET) +
    Math.min(depth, narrow ? 2 : 5) * INDENT;
  const bodyInset = depth => narrow ? 0 : headerInset(depth) + LABEL_INSET;
  const hoverInset = depth => headerInset(depth) - (narrow ? NARROW_SECTION_STEP : FOLD_OUTSET);
  const copyInset = ctx.copyEnd;
  const header = (key, label, open, depth, { copy, call, click } = {}) => {
    const inset = headerInset(depth);
    const foldId = id + "/" + key;
    const line = h_flex().id(foldId + "/row").relative().w_full().min_w(0).pl(inset).items_start()
      .on_hover(hovered => {
        if (hovered === (state.hotFold === foldId)) return;
        state.hotFold = hovered ? foldId : undefined;
        ctx.wake();
      })
      .when(state.hotFold === foldId, el => el.child(div().absolute()
        .left(hoverInset(depth)).right_0().top_0().bottom_0().rounded(RADIUS).bg(ctx.theme.hover)))
      .child(disclosure(gpui, foldId, label, open,
        click ?? (() => toggle(state.folds, key, open, ctx)), ctx, state,
        { call, width: ctx.width - inset, firstLineEndInset: copy ? copyInset + TARGET : 0 }));
    if (copy) line.child(h_flex().absolute().top_0().right(copyInset)
      .h(call ? ctx.callHeight ?? 26 : TARGET).items_center().child(copy));
    return line;
  };
  const section = line => v_flex().w_full().min_w(0).child(line);
  // List gaps belong between sections, not between a disclosure and its body.
  const panel = (inset, rendered, after = 0) =>
    div().min_w(0).pt(DETAIL_DISCLOSURE_GAP).pb(after)
      .when(inset < 0, el => el.self_stretch().ml(inset))
      .when(inset >= 0, el => el.w_full().pl(inset)).child(rendered);
  const sectionCopy = (field, label, available) => available ? paintToolCopy(gpui, row, {
    ...ctx, copyField: field, copyLabel: label,
  }) : null;

  const sourceOpen = state.folds.get("source") ?? true;
  const sourceCopy = sectionCopy("source", "Copy script source", data.sourceLength !== undefined);
  const sourceSection = section(header("source", "Script source", sourceOpen, 0, { copy: sourceCopy }));
  if (sourceOpen) {
    const source = typeof data.source === "string" ? { text: data.source } : data.sourceLength !== undefined && client
      ? requestSource(data, state, ctx) : {};
    const inset = typeof source.text === "string" ? hoverInset(0) : bodyInset(0);
    const sourceCtx = { ...ctx, width: Math.max(1, ctx.width - inset) };
    sourceSection.child(panel(inset, source.pending ? note(gpui, sourceCtx, "Loading source…") : typeof source.text === "string"
      ? codeViewport(gpui, id, row.id, source.text, state, sourceCtx) : note(gpui, sourceCtx, source.error ?? "Script source unavailable."), SOURCE_TAIL_GAP));
  }
  body.child(sourceSection);

  const nested = data.nested;
  if (nested?.calls.length) {
    const visible = new Set([""]);
    const column = v_flex().w_full().min_w(0).gap(ROW_GAP);
    for (const child of nested.calls) {
      if (!visible.has(child.parent)) continue;
      const key = "child/" + child.id;
      const open = state.folds.get(key) ?? Boolean(child.count && child.status === "running");
      const childCtx = { ...scopedControls(ctx, row.id, key),
        requestTool: { id: ctx.requestTool.id, nested: child.id } };
      let childRow = childRows.get(child);
      if (!childRow) {
        childRow = { ...child, id: row.id + "/child/" + child.id };
        childRows.set(child, childRow);
      }
      const click = () => {
        if (!open && !child.count && client && !state.children.has(child.id) && state.children.size >= state.children.limit) {
          const oldest = state.children.keys().next().value;
          state.children.delete(oldest);
          state.folds.delete("child/" + oldest);
        }
        toggle(state.folds, key, open, ctx);
      };
      if (open) visible.add(child.id);
      if (!open || child.count) {
        column.child(header(key, child.name, open, child.depth, { call: childRow, click }));
        continue;
      }
      let slot = state.children.get(child.id);
      const inFlight = client ? childRequests.get(client) ?? 0 : 0;
      if (client && inFlight < CHILD_REQUEST_LIMIT && (!slot || (!slot.pending && slot.version !== data.sourceVersion))) {
        childRequests.set(client, inFlight + 1);
        const previous = slot?.data;
        slot = { version: data.sourceVersion, data: previous, pending: true };
        state.children.set(child.id, slot);
        const pending = slot;
        client.request("tool", childCtx.requestTool).then(value => {
          pending.data = value ?? { error: "This nested call is no longer available." };
        }, error => { pending.data = { error: error.message }; }).finally(() => {
          pending.pending = false;
          childRequests.set(client, childRequests.get(client) - 1);
          ctx.wake();
        });
      }
      const childData = slot?.data;
      const generic = childData && !childData.terminal && !childData.codemode;
      const copy = generic && childData.originalCopy ? paintToolCopy(gpui, childRow, {
        ...childCtx, copyAppearance: { hoverSurface: toolHoverSurface(ctx.theme, ctx.toolSurface) },
      }) : null;
      const line = header(key, child.name, open, child.depth, { call: childRow, click, copy });
      const inset = headerInset(child.depth);
      childCtx.width = Math.max(1, ctx.width - inset);
      column.child(section(line).child(panel(inset, renderChild(gpui, childRow, childData, childCtx), BODY_GAP)));
    }
    body.child(column);
  }
  // Descendants of a nested script are already shown by the parent tree.
  if (!nested && !ctx.requestTool.nested && row.status !== "running" && row.status !== "queued") {
    body.child(note(gpui, ctx, "Nested calls are unavailable for this entry."));
  }
  else if (nested?.incomplete) body.child(note(gpui, ctx, "Nested call record is incomplete."));
  else if (nested && !nested.calls.length && row.status !== "running") body.child(note(gpui, ctx, "No nested calls."));

  const outputOpen = state.folds.get("result") ?? false;
  const resultCopy = sectionCopy("result", "Copy script result", data.hasResult);
  const resultSection = section(header("result", "Script result", outputOpen, 0, { copy: resultCopy }));
  if (outputOpen) {
    const parts = v_flex().w_full().min_w(0).gap(ROW_GAP).pt(DETAIL_DISCLOSURE_GAP);
    if (!data.parts.length) parts.child(note(gpui, ctx, data.hasResult ? "No output." : "No result recorded."));
    const depth = 1;
    let textIndex = 0;
    for (const [index, part] of data.parts.entries()) {
      const key = "part/" + index;
      const open = state.folds.get(key) ?? false;
      const label = part.kind === "text" ? `Text ${++textIndex}` : PART_LABELS[part.kind] ?? "Output";
      const line = header(key, label, open, depth);
      if (!open) {
        parts.child(line);
        continue;
      }
      const block = part.kind === "image" ? { kind: "image", bitmap: part.bitmap }
        : part.kind === "text" ? detectText(part.text ?? "")
        : { kind: "terminal", text: part.text };
      const usesPlate = ["terminal", "code", "json", "diff", "chip"].includes(block.kind);
      const inset = usesPlate ? hoverInset(depth) : narrow ? headerInset(depth) : bodyInset(depth);
      const after = index + 1 < data.parts.length || data.truncated ? BODY_GAP : 0;
      parts.child(section(line).child(panel(inset, paintToolDetails(gpui, { ...row, id: id + "/" + key },
        { unfolded: part.unfolded ??= new Set(), model: { arguments: [block], output: [] } },
        { ...scopedControls(ctx, row.id, key), width: Math.max(1, ctx.width - inset) }, ctx.plainHtml), after)));
    }
    if (data.truncated) parts.child(note(gpui, ctx, "Preview shortened. Copy includes the full result."));
    resultSection.child(parts);
  }
  body.child(resultSection);
  return body;
}

export function paintSpecializedTool(gpui, row, data, ctx, renderChild) {
  if (data.codemode) return scriptPanel(gpui, row, data, ctx, renderChild);
  if (data.terminal) return shellPanel(gpui, row, data, ctx, boundedViewport);
}
