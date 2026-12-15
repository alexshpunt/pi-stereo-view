import { stringWidth } from "../wrap.js";
import { markdownTypography, paintRole, textTypography } from "../rpc-typography.js";
import { rpcToolErrorSurface } from "../rpc-turn-colors.js";
import { boundedViewport } from "./bounded-viewport.js";
import { SCROLL_PLATE_PAD } from "./scroll-layout.js";
import { DETAIL_DISCLOSURE_GAP } from "./detail-group.js";
import { DETAIL_FOLD_NARROW_INSET as NARROW_SECTION_STEP, DETAIL_FOLD_OUTSET as FOLD_OUTSET,
  DETAIL_FOLD_TARGET as TARGET, paintDetailDisclosure, paintDetailSection } from "./section-fold.js";
import { shellPanel } from "./terminal-specialty.js";
import { paintAskResult } from "./ask-specialty.js";
import { ToolDetailsCache } from "./cache.js";
import { collectToolCopy } from "./copy.js";
import { describeToolDetails, detectText } from "./model.js";
import { detailColors, toolHoverSurface } from "./presentation.js";
import { FENCE_LINE_RATIO, FENCE_TOP, LINE_RATIO, MONO_ADVANCE, PANEL_INSET as INSET,
  paintEmptyToolResult, paintResultDetailsSection, paintToolArguments, paintToolBlock, paintToolCopy } from "./render.js";

const RADIUS = 6;
const INDENT = 12;
const BODY_GAP = 16;
const SECTION_GAP = 16;
const SOURCE_TAIL_GAP = 4;
const ROW_GAP = 2;
const sessions = new WeakMap();
const childRequests = new WeakMap();
const childRows = new WeakMap();
const resultBlocks = new WeakMap();
let sourceProbeId = 0;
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

function prepareSource(source) {
  const lines = source.split("\n");
  let columns = 1;
  for (const line of lines) columns = Math.max(columns, stringWidth(line.replaceAll("\t", "    ")));
  return { source, fence: sourceFence(source), rows: lines.length, columns };
}

function note(gpui, ctx, value, tint) {
  const colors = detailColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface);
  return gpui.div().w_full().min_w(0).whitespace_normal().when(true, el => ctx.metaRole
    ? paintRole(el, ctx.metaRole) : el.font_family(ctx.fontFamily).text_size(ctx.fontSize)).text_color(tint ?? colors.metadata).child(value);
}

function toggle(folds, key, open, ctx) {
  if (!open) ctx.revealToolSection?.();
  folds.set(key, !open);
  ctx.wake();
}

function codeViewport(gpui, id, row, source, state, ctx) {
  if (ctx.chatWrap) {
    const role = ctx.type && ctx.codeRole;
    const view = gpui.TextView.markdown(id + "/chat-code", sourceFence(source)).raw_html(false).static_code(true)
      .selectable(true).scrollable(false).cursor_text().w_full().min_w(0).text_color(ctx.theme.foreground);
    if (role) textTypography(view, { ...markdownTypography(ctx.type, "activity"), body: role });
    else view.font_family(ctx.monoFamily ?? ctx.fontFamily).text_size(ctx.monoSize ?? ctx.codeSize ?? ctx.fontSize);
    const content = gpui.div().w_full().min_w(0).child(view);
    return ctx.chatBlock ? ctx.chatBlock({ id: id + "/source", title: "Script source", text: source,
      copyField: ctx.requestTool?.nested ? undefined : "source", content }) : content;
  }
  const role = ctx.type && ctx.codeRole;
  const lineHeight = role?.lineHeightDip ?? Math.ceil((ctx.monoSize ?? ctx.codeSize ?? ctx.fontSize) * LINE_RATIO);
  const mono = role?.sizeDip ?? lineHeight / FENCE_LINE_RATIO;
  const revision = ctx.type?.revision;
  const panel = detailColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface).panel;
  const fontFamily = ctx.monoFamily ?? ctx.fontFamily;
  const scale = ctx.scale ?? 1;
  let layout = state.sourceLayout;
  if (layout?.source !== source) state.sourceLayout = layout = prepareSource(source);
  let slot = layout.measurement;
  if (!slot || slot.fontFamily !== fontFamily || slot.lineHeight !== lineHeight || slot.scale !== scale || slot.revision !== revision) {
    // The host deduplicates size events by element ID and bounds. A fresh
    // observer identity ensures unchanged bounds are reported after invalidation.
    slot = layout.measurement = { fontFamily, lineHeight, scale, revision, id: ++sourceProbeId };
  }
  const contentWidth = Math.ceil(layout.columns * mono * MONO_ADVANCE) + 2;
  // Keep selection and highlighting native; the viewport hides the fence header.
  const view = gpui.TextView.markdown(id + "/code", layout.fence).raw_html(false);
  const text = (role ? textTypography(view, { ...markdownTypography(ctx.type, "activity"), body: role }).static_code(true, mono)
    : view.static_code(true, mono).font_family(fontFamily).text_size(mono)).text_color(ctx.theme.foreground)
    .selectable(true).scrollable(false).cursor_text().w_full().min_w(0);
  // Measure the native fence after shaping. Shifting it up hides the fence
  // chrome but a negative margin alone leaves that height in scroll extent.
  const inset = FENCE_TOP + 1;
  // Use a fill-sized sibling probe so a new observer does not change the
  // ancestor ID under which GPUI stores the TextView selection.
  const probe = gpui.div().id(id + "/" + slot.id + "/measure").absolute().inset_0()
    .on_size_change(({ height }) => {
      if (state.sourceLayout?.measurement !== slot) return;
      const visualHeight = Math.max(1, height - inset);
      if (slot.height === visualHeight) return;
      slot.height = visualHeight;
      ctx.wake();
    });
  const measured = gpui.div().id(id + "/source-size").relative().w_full().min_w(0).child(probe).child(text);
  const content = gpui.div().relative().w_full().min_w(0)
    .when(slot.height === undefined, el => el.child(measured.mt(-inset)))
    .when(slot.height !== undefined, el => el.h(slot.height).overflow_hidden()
      .child(measured.absolute().top(-inset).left_0()));
  const contentHeight = slot.height ?? layout.rows * lineHeight + 1;
  const size = { width: Math.max(1, ctx.width - 2 * INSET),
    contentWidth, contentHeight, lineHeight };
  return gpui.div().w_full().min_w(0).px(INSET).pt(SCROLL_PLATE_PAD).rounded(RADIUS).bg(panel)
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
  const hoverInset = depth => headerInset(depth) - (narrow ? NARROW_SECTION_STEP : FOLD_OUTSET);
  const copyWidth = (ctx.copyEnd ?? 0) + TARGET;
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
      .child(paintDetailDisclosure(gpui, foldId, label, open,
        click ?? (() => toggle(state.folds, key, open, ctx)), ctx, state,
        { call, width: ctx.width - inset - (copy ? copyWidth : 0) }));
    // Copy is a sibling in the trailing column, not on top of the fold's hitbox.
    if (copy) line.child(h_flex().w(copyWidth).flex_none()
      .h(call ? ctx.callHeight ?? 26 : TARGET).items_center().child(copy));
    return line;
  };
  const section = line => v_flex().w_full().min_w(0).child(line);
  // List gaps belong between sections, not between a disclosure and its body.
  const panel = (inset, rendered, after = 0) =>
    div().min_w(0).pt(DETAIL_DISCLOSURE_GAP).pb(after)
      .when(inset < 0, el => el.self_stretch().ml(inset))
      .when(inset >= 0, el => el.w_full().pl(inset)).child(rendered);
  const sectionCopy = (field, label, available) => available && !ctx.chatWrap && !ctx.fieldBlock ? paintToolCopy(gpui, row, {
    ...ctx, copyField: field, copyLabel: label,
  }) : null;

  const scriptArgs = data.args && describeToolDetails(row.name, { args: data.args }).arguments;
  const sourceOnSection = !!ctx.fieldBlock && !scriptArgs?.length;
  let sourceField;
  body.child(paintDetailSection(gpui, row, ctx, "arguments", "Script source", true, () => {
    const source = typeof data.source === "string" ? { text: data.source } : data.sourceLength !== undefined && client
      ? requestSource(data, state, ctx) : {};
    const argumentsBody = v_flex().w_full().min_w(0).gap(DETAIL_DISCLOSURE_GAP).pb(SOURCE_TAIL_GAP);
    if (scriptArgs?.length) argumentsBody.child(paintToolArguments(gpui, row, scriptArgs, ctx, ctx.plainHtml));
    return argumentsBody.child(source.pending ? note(gpui, ctx, "Loading source…") : typeof source.text === "string"
      ? (() => {
        const scoped = ctx.fieldBlock ? { ...ctx, chatBlock: undefined } : ctx;
        const content = codeViewport(gpui, id, row.id, source.text, state, scoped);
        const field = { id: id + "/source", title: "Script source", text: source.text, field: "source" };
        if (sourceOnSection) { sourceField = field; return content; }
        return ctx.fieldBlock ? ctx.fieldBlock({ ...field, content }, ctx, row) : content;
      })()
      : note(gpui, ctx, source.error ?? "Script source unavailable."));
  }, { field: sourceOnSection ? () => sourceField : undefined,
    copy: () => sectionCopy("source", "Copy script source", data.sourceLength !== undefined) }));

  const nested = data.nested;
  if (nested?.calls.length) {
    const visible = new Set([""]);
    const column = v_flex().w_full().min_w(0).gap(ROW_GAP);
    for (const child of nested.calls) {
      if (!visible.has(child.parent)) continue;
      const key = "child/" + child.id;
      const open = state.folds.get(key) ?? Boolean(child.count && child.status === "running");
      const childFailed = ctx.hideCallStatus && child.status === "failed";
      const childSurface = childFailed ? rpcToolErrorSurface(ctx.theme, ctx.toolSurface) : ctx.toolSurface;
      const childCtx = { ...scopedControls(ctx, row.id, key), toolSurface: childSurface,
        markdownParent: childSurface, requestTool: { id: ctx.requestTool.id, nested: child.id } };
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
        const line = header(key, child.name, open, child.depth, { call: childRow, click });
        column.child(childFailed ? section(line).rounded(RADIUS).bg(childSurface) : line);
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
      const copy = !ctx.chatWrap && generic && childData.originalCopy ? paintToolCopy(gpui, childRow, {
        ...childCtx, copyAppearance: { hoverSurface: toolHoverSurface(ctx.theme, ctx.toolSurface) },
      }) : null;
      const line = header(key, child.name, open, child.depth, { call: childRow, click, copy });
      const inset = headerInset(child.depth);
      childCtx.width = Math.max(1, ctx.width - inset);
      column.child(section(line).when(childFailed, el => el.rounded(RADIUS).bg(childSurface))
        .child(panel(inset, renderChild(gpui, childRow, childData, childCtx), BODY_GAP)));
    }
    body.child(column);
  }
  // Descendants of a nested script are already shown by the parent tree.
  if (!nested && !ctx.requestTool.nested && row.status !== "running" && row.status !== "queued") {
    body.child(note(gpui, ctx, "Nested calls are unavailable for this entry."));
  }
  else if (nested?.incomplete) body.child(note(gpui, ctx, "Nested call record is incomplete."));
  else if (nested && !nested.calls.length && row.status !== "running") body.child(note(gpui, ctx, "No nested calls."));

  const singlePart = data.parts.length === 1 && data.parts[0].kind !== "image" ? data.parts[0] : undefined;
  const partField = ctx.fieldBlock && singlePart && {
    id: `rpc-tool-details-${row.id}/part/0`,
    title: singlePart.kind === "text" ? "Text 1" : PART_LABELS[singlePart.kind] ?? "Output",
    text: singlePart.text ?? "", field: "part:0",
  };
  body.child(paintDetailSection(gpui, row, ctx, "result", "Script result", true, () => {
    const parts = v_flex().w_full().min_w(0).gap(ROW_GAP);
    if (!data.parts.length) {
      parts.child(data.hasResult ? paintEmptyToolResult(gpui, ctx) : note(gpui, ctx, "No result recorded."));
    }
    const depth = 1;
    let textIndex = 0;
    for (const [index, part] of data.parts.entries()) {
      const key = "part/" + index;
      const initial = index === 0;
      const open = ctx.detailState?.isOpen(row.id, key, initial) ?? (state.folds.get(key) ?? initial);
      const label = part.kind === "text" ? `Text ${++textIndex}` : PART_LABELS[part.kind] ?? "Output";
      const line = header(key, label, open, depth, { click: () => {
        if (!open) ctx.revealToolSection?.();
        if (ctx.detailState) ctx.detailState.setOpen(row.id, key, !open);
        else state.folds.set(key, !open);
        ctx.wake();
      } });
      if (!open) {
        parts.child(line);
        continue;
      }
      // Broker refreshes supply new parts. Keep the block identity so
      // terminal parsing is reused while this response is retained.
      let block = resultBlocks.get(part);
      if (!block) {
        block = part.kind === "image" ? { kind: "image", bitmap: part.bitmap }
          : part.kind === "text" ? { ...detectText(part.text ?? ""), field: `part:${index}`, fieldTitle: label }
          : { kind: "terminal", text: part.text, field: `part:${index}`, fieldTitle: label };
        resultBlocks.set(part, block);
      }
      const inset = hoverInset(depth);
      const after = index + 1 < data.parts.length || data.truncated ? BODY_GAP : 0;
      const partCtx = { ...scopedControls(ctx, row.id, key), width: Math.max(1, ctx.width - inset) };
      parts.child(section(line).child(panel(inset,
        paintToolBlock(gpui, row, block, key, partCtx, ctx.plainHtml, { sectionField: !!partField }), after)));
    }
    if (data.truncated) parts.child(note(gpui, ctx, "Preview shortened. Copy includes the full result."));
    return parts;
  }, { field: partField, copy: () => sectionCopy("result", "Copy script result", data.hasResult) }));
  if (data.details != null) body.child(paintResultDetailsSection(gpui, row, ctx,
    { kind: "json", text: JSON.stringify(data.details, null, 2) }));
  return body;
}

export function paintSpecializedTool(gpui, row, data, ctx, renderChild) {
  if (data.ask === true) return paintAskResult(gpui, row, data, ctx);
  if (data.codemode) return scriptPanel(gpui, row, data, ctx, renderChild);
  if (data.terminal) return shellPanel(gpui, row, data, ctx);
}
