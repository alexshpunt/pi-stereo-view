import { plainAnsi } from "../ansi.js";
import { paintChatToolText } from "./chat-tool-block.js";
import { markdownTypography, paintRole, textTypography } from "../rpc-typography.js";
import { replyMarkdown } from "../rich-replies.js";
import { collectToolCopy } from "./copy.js";
import { terminalRows } from "./terminal.js";
import { boundedViewport } from "./bounded-viewport.js";
import { SCROLL_SIDE_LANE } from "./scroll-layout.js";
import { DETAIL_DISCLOSURE_GAP } from "./detail-group.js";
import { DETAIL_FOLD_TARGET, paintDetailLabel, paintDetailSection } from "./section-fold.js";
import { changeRange, detailColors, fitImage, inertMarkdown, jsonRows, nestedCopyLayers, wrapProseRows } from "./presentation.js";
import { stringWidth } from "../wrap.js";
import { copyMessageText, COPY_FEEDBACK_MS } from "../copy-message.js";

const RADIUS = 6;
const ACTION_HEIGHT = 24;
const ICON = 16;
export const PANEL_INSET = 8;
export const OVERFLOW_FADE = 14;
const PANEL_Y = 6;
const FENCE_PANEL_TOP = 4;
const KEY_GAP = 4;
const ITEM_GAP = 12;
const ARGUMENT_ROW_GAP = 3;
const SECTION_GAP = 16;
const THUMBNAIL_HEIGHT = 144;
const ANSI_BATCH_ROWS = 512;
const ANSI_BATCH_CHARS = 200_000;
const MEASURED_DOCUMENTS = 128;
const COPY_RUNNING = Symbol("copy in progress");
const copyStates = new WeakMap();
export const LINE_RATIO = 1.45;
const NATIVE_PROSE_LINE_RATIO = 1.618; // TextView's regular shaped line box.
// TextView's static fence retains a 14-DIP top inset and a 1.6-em row box.
export const FENCE_TOP = 14;
export const FENCE_LINE_RATIO = 1.6;
export const MONO_ADVANCE = .62;
const PROSE_ADVANCE = .48; // Average proportional UI glyph, not a code cell.
const LABEL_ADVANCE = .64; // Leave room for the label in a mixed-font inline row.
const FENCE_CLIP = FENCE_TOP + 1;
const SGR = /\x1b\[[\d;]*m/g;
const measurements = new WeakMap();
let nextDocumentMeasurement = 0;

const fileBitmap = bitmap => bitmap && Number.isFinite(bitmap.w) && Number.isFinite(bitmap.h) && bitmap.w > 0 && bitmap.h > 0;

function fenced(source, language = "text") {
  let n = 2;
  for (const match of source.matchAll(/`+/g)) n = Math.max(n, match[0].length);
  const fence = "`".repeat(n + 1);
  const header = fence + language + "\n";
  return { source: header + source + "\n" + fence, offset: header.length };
}

function longestLineWidth(rows) {
  let max = 1;
  for (const line of rows) max = Math.max(max, stringWidth(line));
  return max;
}

function fitPath(path, cells) {
  if (stringWidth(path) <= cells) return path;
  // Prefer whole segments; when even the basename is too long, keep its tail.
  let suffix = "", remaining = cells - 1;
  for (const char of [...path].reverse()) {
    remaining -= stringWidth(char);
    if (remaining < 0) break;
    suffix = char + suffix;
  }
  const boundary = suffix.replace(/[\\/]+$/, "").search(/[\\/]/);
  return "…" + (boundary < 0 ? suffix : suffix.slice(boundary));
}

/** A separate button sibling of the disclosure, so it never toggles the row. */
export function paintToolCopy(gpui, row, ctx) {
  const { Button, svg } = gpui;
  const { copyClient: client, copyAppearance } = ctx;
  if (!client || !svg) return null;
  const t = copyAppearance?.theme ?? ctx.theme;
  const colors = detailColors(t, copyAppearance?.surface ?? ctx.toolSurface ?? t.surface);
  const state = copyStates.get(client);
  const copyId = row.id + (ctx.copyField ? "/" + ctx.copyField : "");
  const feedback = state?.id === copyId ? state : undefined;
  const caption = feedback?.caption ?? ctx.copyLabel ?? "Copy original";
  const copying = state?.token === COPY_RUNNING;
  const copied = caption === "Copied";
  const failed = caption === "Copy failed";
  const id = "rpc-tool-copy-" + copyId;
  const onClick = (_event, click) => click.spawn(async next => {
    if (copyStates.get(client)?.token === COPY_RUNNING) return;
    copyStates.set(client, { id: copyId, token: COPY_RUNNING, caption: "Copying…" });
    ctx.wake();
    const update = caption => {
      const token = {};
      copyStates.set(client, { id: copyId, token, caption });
      ctx.wake();
      next.timer.after(COPY_FEEDBACK_MS, () => {
        if (copyStates.get(client)?.token !== token) return;
        copyStates.delete(client);
        ctx.wake();
      });
    };
    try {
      const target = ctx.requestTool ?? { id: row.id };
      const source = await collectToolCopy(offset => client.request("copy-tool", { ...target, field: ctx.copyField, offset }));
      copyMessageText(next, source, () => update("Copied"));
    } catch { update("Copy failed"); }
  });
  const icon = copied ? "check" : "copy";
  const tint = copied ? t.accent : failed ? t.danger ?? t.error : colors.icon;
  if (ctx.copyAction) return ctx.copyAction({
    id, icon, caption, tint, feedbackTint: copied || failed ? tint : undefined, copying, onClick,
    appearance: copyAppearance,
  });
  const layers = copyAppearance?.hoverSurface && nestedCopyLayers(t, copyAppearance.hoverSurface);
  return Button.new(id).size(ACTION_HEIGHT).flex_none().rounded(RADIUS)
    .cursor_pointer().text_color(tint).accessibility_label(caption)
    .hover(el => el.bg(layers?.hover ?? t.hover).text_color(colors.iconHover))
    .active(el => el.bg(layers?.pressed ?? copyAppearance?.pressed ?? t.hover).text_color(colors.iconPressed))
    .focus(el => el.border_2().border_color(t.accent)).disabled(copying)
    .on_click(onClick).child(svg(`mods/stereo-view/icons/${icon}.svg`).text_color(tint).size(ICON));
}

function measuredDocument(gpui, name, ctx, source, kind, width, estimate, view) {
  const box = gpui.div().relative().w_full().min_w(0).flex_none().child(view);
  if (!ctx.detailState) return { box, height: estimate };
  let docs = measurements.get(ctx.detailState);
  if (!docs) measurements.set(ctx.detailState, docs = new Map());
  const previous = docs.get(name);
  // A size listener need not fire again when a new source occupies exactly
  // the same area. Use the previous measurement until the layout says otherwise.
  const metrics = [kind, width, ctx.type?.revision, ctx.scale, ctx.fontSize, ctx.fontFamily, ctx.codeSize, ctx.monoFamily, ctx.monoSize].join("/");
  const slot = previous?.source === source && previous.metrics === metrics
    ? previous : { source, metrics, serial: ++nextDocumentMeasurement,
      height: previous?.metrics === metrics ? previous.height : undefined };
  docs.delete(name);
  docs.set(name, slot);
  if (docs.size > MEASURED_DOCUMENTS) docs.delete(docs.keys().next().value);
  return {
    height: slot.height ?? estimate,
    box: box.child(gpui.div().id(name + "/" + slot.serial + "/measure").absolute().inset_0()
      .on_size_change(({ height }) => {
        const shown = Math.ceil(height / (ctx.scale || 1));
        if (shown <= 0 || !Number.isFinite(shown) || docs.get(name) !== slot || slot.height === shown) return;
        slot.height = shown;
        ctx.wake();
      })),
  };
}

const inlineHtml = text => text.replace(/[&<> ]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", " ": "&nbsp;" })[ch]);

function inlineArgument(gpui, name, ctx, { caption, value, tooltip, color, monoSize, monoFamily }) {
  const { div, h_flex, TextView } = gpui;
  const { theme, fontSize, fontFamily } = ctx;
  const view = TextView.html(name + "/inline", `<p>${inlineHtml(caption)}&nbsp;<code>${inlineHtml(value)}</code></p>`);
  const line = div().w_full().min_w(0).px(PANEL_INSET)
    .when(!!tooltip, el => el.tooltip(tooltip));
  // One native inline flow uses the same alphabetic baseline for both fonts.
  if (ctx.type) {
    return line.child(textTypography(view.w_full().min_w(0).scrollable(false).selectable(false),
      { ...markdownTypography(ctx.type, "activity"), body: ctx.metaRole })
      .text_color(color).inline_code_style("#00000000", 0, theme.foreground));
  }
  if (typeof view.inline_code_style === "function") {
    return line.child(view.w_full().min_w(0).scrollable(false).selectable(false)
      .font_family(fontFamily).text_size(fontSize).text_color(color)
      .inline_code_style("#00000000", 0, theme.foreground, monoSize));
  }
  return line.child(h_flex().w_full().min_w(0).items_center().gap(KEY_GAP)
    .child(div().flex_none().text_size(fontSize).text_color(color).child(caption))
    .child(div().min_w(0).truncate().text_size(monoSize).font_family(monoFamily)
      .text_color(theme.foreground).child(value)));
}

function inlineArgumentLayout(block, ctx) {
  const value = block.text ?? "";
  if (!block.label || !["chip", "code"].includes(block.kind) || /[\t\r\n]/.test(value)) return undefined;
  const caption = block.label + ":";
  const monoSize = ctx.monoSize ?? ctx.codeSize ?? ctx.fontSize;
  const panelWidth = Math.max(1, ctx.width - 2 * PANEL_INSET);
  const free = panelWidth - Math.ceil(stringWidth(caption) * ctx.fontSize * LABEL_ADVANCE) - KEY_GAP;
  const cells = Math.floor(free / Math.max(1, monoSize * MONO_ADVANCE));
  if (cells <= 0 || (!block.path && stringWidth(value || "(empty)") > cells)) return undefined;
  return { caption, value: (block.path ? fitPath(value, cells) : value) || "(empty)" };
}

function sectionBlockField(row, block, key, argument = false) {
  if (!block || block.kind === "image" || !block.field) return undefined;
  return { id: `rpc-tool-details-${row.id}/${key}`, title: block.fieldTitle || block.label || (argument ? "Argument" : "Tool output"),
    text: block.kind === "diff" ? block.rows.map(line => line.text).join("\n") : block.text ?? "", field: block.field };
}

/** Draw a field and overlay its actions without changing the document layout. */
export function paintToolBlock(gpui, row, block, key, ctx, plainHtml, options = {}) {
  const scoped = ctx.fieldBlock ? { ...ctx, chatBlock: undefined } : ctx;
  const text = block.kind === "diff" ? block.rows.map(line => line.text).join("\n") : block.text ?? "";
  const wrapField = (content, surface, header, inline = false) => !ctx.fieldBlock || options.sectionField || block.kind === "image" || !block.field
    ? header ? gpui.v_flex().w_full().min_w(0).child(header).child(content) : content
    : ctx.fieldBlock({ id: `rpc-tool-details-${row.id}/${key}`, title: block.fieldTitle || block.label || (options.argument ? "Argument" : "Tool output"),
      text, content, header, inline, field: block.field,
      ...(surface ? { surface } : {}) }, ctx, row);
  return paintToolBlockContent(gpui, row, block, key, scoped, plainHtml, { ...options, wrapField });
}

/** Draw a single bounded document without imposing a fold on its caller. */
function paintToolBlockContent(gpui, row, block, key, ctx, plainHtml, { argument = false, sectionField = false, wrapField = content => content } = {}) {
  const { div, v_flex, Button, TextView, AnsiRows } = gpui;
  const { theme: t, width, fontFamily, fontSize, monoFamily = fontFamily, monoSize = ctx.codeSize ?? fontSize } = ctx;
  const colors = detailColors(t, ctx.toolSurface ?? t.surface);
  const name = "rpc-tool-details-" + row.id + "/" + key;
  const document = name + "/document";
  const roles = ctx.type ? markdownTypography(ctx.type, "activity") : undefined;
  const codeRole = roles?.blockCode;
  const bodyRole = roles?.body;
  const metaRole = ctx.type && ctx.metaRole;
  const value = block.text ?? "";
  const parts = v_flex().w_full().min_w(0).gap(argument ? DETAIL_DISCLOSURE_GAP : KEY_GAP);
  const panelWidth = Math.max(1, width - 2 * PANEL_INSET);
  const documentWidth = Math.max(1, panelWidth - SCROLL_SIDE_LANE);
  const advance = Math.max(1, monoSize * MONO_ADVANCE);
  const pixelWidth = lines => Math.ceil(longestLineWidth(lines) * advance) + 2;
  const panel = (content, size, fence = false) => div().w_full().min_w(0)
    .px(PANEL_INSET).pt(fence ? FENCE_PANEL_TOP : PANEL_Y)
    .rounded(RADIUS).bg(colors.panel)
    .child(boundedViewport(gpui, name, row.id, ctx, { width: panelWidth, ...size }, colors.panel, content));
  const selected = doc => doc.selectable(true).scrollable(false).cursor_text().w_full().min_w(0);
  const codeView = (id, source) => {
    const view = TextView.markdown(id, source).raw_html(false).static_code(true).text_color(t.foreground);
    return selected(roles ? textTypography(view, { ...roles, body: codeRole }) : view.font_family(monoFamily).text_size(monoSize));
  };
  const label = text => (metaRole ? paintRole(div(), metaRole) : div().text_size(fontSize))
    .px(PANEL_INSET).text_color(colors.metadata).child(text);

  function image(bitmap) {
    if (!fileBitmap(bitmap)) return label("Image unavailable");
    const alt = "Tool result image";
    const { w, h } = fitImage(bitmap, Math.max(1, width - 2), THUMBNAIL_HEIGHT);
    const focus = ctx.imageFocus?.handle(row.id, key);
    return Button.new(name).self_start().justify_start().rounded(RADIUS)
      .cursor_pointer().accessibility_label("Open " + alt.toLowerCase())
      .focus(el => el.border_2().border_color(t.accent)).on_click(() => ctx.openImage(bitmap, key))
      .when(!!focus, el => el.track_focus(focus).tab_stop(true))
      .border_1().border_color(colors.thumbnailEdge).hover(el => el.border_color(colors.thumbnailHover))
      .child(div().rounded(RADIUS).overflow_hidden().child(ctx.replyImage(bitmap, w, h, alt, false)));
  }

  function ansi(rows, foreground, lineHeight, intrinsic = false) {
    const font = { fontFamily: monoFamily, fontSize: monoSize, lineHeight,
      ...(codeRole ? { role: codeRole, boldWeight: ctx.boldWeight } : {}) };
    const options = { foreground, inverseBackground: colors.panel, ...font, clipRows: intrinsic,
      palette: Array.from({ length: 16 }, (_, i) => t["ansi" + i] ?? foreground),
    };
    const col = v_flex().when(!intrinsic, el => el.w_full());
    let batch = [], chars = 0;
    for (const row of rows) {
      // Keep each bridge call below its native row count and UTF-8 byte limit.
      if (batch.length && (batch.length >= ANSI_BATCH_ROWS || chars + row.length > ANSI_BATCH_CHARS)) {
        col.child(AnsiRows(batch, options));
        batch = [];
        chars = 0;
      }
      batch.push(row);
      chars += row.length;
    }
    if (batch.length) col.child(AnsiRows(batch, options));
    return col;
  }

  function fenceClip(view, height) {
    return div().relative().w_full().h(height).overflow_hidden()
      .child(view.absolute().top(-FENCE_CLIP).left_0().right_0());
  }

  function code(lines, language) {
    const lineHeight = codeRole?.lineHeightDip ?? monoSize * FENCE_LINE_RATIO;
    const contentHeight = Math.ceil(lines.length * lineHeight);
    const expandedTabs = lines.map(line => line.replaceAll("\t", "    "));
    const view = codeView(document, fenced(lines.join("\n"), language).source);
    return panel(fenceClip(view, contentHeight), { contentWidth: pixelWidth(expandedTabs), contentHeight, lineHeight }, true);
  }

  function renderedRows(rows, plain) {
    if (!AnsiRows) return code(plain, "");
    const lineHeight = codeRole?.lineHeightDip ?? Math.ceil(monoSize * LINE_RATIO);
    return panel(ansi(rows, t.foreground, lineHeight, true), {
      intrinsic: true, contentWidth: pixelWidth(plain), contentHeight: rows.length * lineHeight, lineHeight,
    });
  }

  function diff(rows, language, hasGutter) {
    // Pi emits numbered display diffs; ordinary unified patches don't carry line numbers.
    const numbered = hasGutter || rows.some(row => row.kind === "context" && /^ {2,}\d+ /.test(row.text)) ||
      rows.some(row => /^[ +~\-] +\d+ │ /.test(row.text));
    const columns = rows.map(row => {
      if (row.kind === "omitted") return { gutter: "", code: row.text };
      const gutter = numbered && /^[ +~\-\s]*\d+ (?:│ )?/.exec(row.text)?.[0]
        || (/^[ +~\-]/.test(row.text) ? row.text[0] : "");
      return { gutter, code: row.text.slice(gutter.length) };
    });
    const text = columns.map(part => part.code);
    const source = fenced(text.join("\n"), language);
    const view = codeView(document, source.source);
    let at = source.offset;
    const bands = [];
    for (let i = 0; i < rows.length; i++) {
      const { kind } = rows[i];
      if (kind === "added" || kind === "removed") {
        const previous = bands.at(-1);
        if (previous?.kind === kind && previous.end === i) previous.end++;
        else bands.push({ kind, start: i, end: i + 1 });
        const other = i + (kind === "added" ? -1 : 1);
        if (rows[other]?.kind === (kind === "added" ? "removed" : "added")) {
          const [start, end] = changeRange(text[i], text[other]);
          if (end > start) view.highlight_range(at + start, at + end, colors[kind + "Strong"]);
        }
      }
      at += text[i].length + 1;
    }
    const lineHeight = codeRole?.lineHeightDip ?? monoSize * FENCE_LINE_RATIO;
    const contentHeight = Math.ceil(rows.length * lineHeight);
    const gutters = columns.map(part => part.gutter);
    const gutterWidth = gutters.some(Boolean)
      ? Math.min(pixelWidth(gutters), Math.max(0, documentWidth - 1)) : 0;
    // Keep the gutter and code backgrounds aligned through both axes of scroll.
    const paintBands = child => div().relative().w_full().h(contentHeight).overflow_hidden()
      .children(bands.map(({ kind, start, end }) => div().absolute().left_0().right_0()
        .top(start * lineHeight).h((end - start) * lineHeight).bg(colors[kind])))
      .child(child);
    const gutterContent = gutterWidth && (AnsiRows ? ansi(gutters, colors.panelMetadata, lineHeight) :
      fenceClip(codeView(document + "/gutter", fenced(gutters.join("\n"), "").source).text_color(colors.panelMetadata), contentHeight));
    const gutter = gutterContent
      ? { width: gutterWidth, element: div().w(gutterWidth).flex_none().child(paintBands(gutterContent)) } : undefined;
    return panel(paintBands(fenceClip(view, contentHeight)), {
      contentWidth: pixelWidth(text.map(line => line.replaceAll("\t", "    "))), contentHeight, lineHeight, gutter,
      sideBands: bands.map(({ kind, start, end }) => ({ top: start * lineHeight, bottom: end * lineHeight, color: colors[kind] })),
    }, true);
  }

  function prose(markdown) {
    const lineHeight = bodyRole?.lineHeightDip ?? Math.ceil(fontSize * LINE_RATIO);
    const cols = Math.max(1, Math.floor(documentWidth / (fontSize * PROSE_ADVANCE)));
    const text = value || "(empty)";
    const estimatedRows = wrapProseRows(text, cols).length;
    let view;
    if (markdown) {
      view = roles
        ? selected(textTypography(TextView.markdown(document, inertMarkdown(value)).raw_html(false), roles).static_code("panel"))
        : replyMarkdown(TextView, document, inertMarkdown(value), fontSize, fontFamily);
      view.cursor_text().on_link_click((_url, click) => click.stop_propagation());
    } else {
      view = selected(TextView.html(document, plainHtml(text))).text_color(t.foreground);
      if (roles) textTypography(view, roles); else view.font_family(fontFamily).text_size(fontSize);
    }
    const { box, height } = measuredDocument(gpui, document, ctx, text, block.kind, documentWidth, estimatedRows * lineHeight, view);
    return panel(box, { contentWidth: documentWidth, contentHeight: height, lineHeight,
      floorLineHeight: bodyRole?.lineHeightDip ?? fontSize * NATIVE_PROSE_LINE_RATIO });
  }

  const caption = block.label && argument ? block.label + ":" : block.label;
  if (ctx.chatWrap && block.kind !== "image") {
    const title = caption || (argument ? "Argument" : "Tool output");
    const text = block.kind === "diff" ? block.rows.map(line => line.text).join("\n")
      : block.kind === "terminal" ? terminalRows(block, value, Infinity).map(plainAnsi).join("\n") : value;
    const header = caption ? label(caption) : undefined;
    if (block.kind === "markdown" || block.kind === "code") {
      const markdown = block.kind === "markdown" && TextView.markdown(document, inertMarkdown(text)).raw_html(false);
      const view = markdown
        ? selected((roles ? textTypography(markdown, roles) : markdown.font_family(fontFamily).text_size(fontSize)).static_code("panel"))
        : codeView(document, fenced(text, block.command ? "" : block.language).source);
      if (block.kind === "markdown") view.on_link_click((_url, click) => click.stop_propagation());
      const content = div().w_full().min_w(0).child(view);
      return parts.child(wrapField(ctx.chatBlock ? ctx.chatBlock({ id: name, title, text, content }) : content,
        ctx.toolSurface ?? t.surface, header));
    }
    return parts.child(wrapField(paintChatToolText(gpui, ctx, {
      id: name, title, text, surface: colors.panel, role: codeRole,
    }), undefined, header));
  }

  const inlineLayout = argument && inlineArgumentLayout(block, ctx);
  if (inlineLayout) {
    const inline = inlineArgument(gpui, name, ctx, {
      ...inlineLayout, tooltip: block.path ? value : undefined, color: colors.metadata, monoSize, monoFamily,
    });
    return ctx.fieldBlock ? wrapField(inline, ctx.toolSurface ?? t.surface, undefined, true) : inline;
  }

  const header = caption ? (argument
    ? div().w_full().h(DETAIL_FOLD_TARGET).flex().items_center().px(PANEL_INSET).child(paintDetailLabel(gpui, ctx, caption))
    : label(caption)) : undefined;
  const append = content => parts.child(wrapField(content, undefined, header));
  switch (block.kind) {
    case "image": return append(image(block.bitmap));
    case "diff": return append(diff(block.rows, block.language, block.numbered));
    case "terminal": {
      const rows = terminalRows(block, value, Infinity);
      return append(renderedRows(rows, rows.map(line => line.replace(SGR, ""))));
    }
    case "json": return append(AnsiRows
      ? renderedRows(jsonRows(value, colors), value.split("\n")) : code(value.split("\n"), "json"));
    case "code": return append(code(value.split(/\r\n?|\n/), block.command ? "" : block.language));
    case "chip": {
      const lines = (value || "(empty)").split(/\r\n?|\n/);
      const lineHeight = codeRole?.lineHeightDip ?? Math.ceil(monoSize * NATIVE_PROSE_LINE_RATIO);
      // Let the unwrapped native text set the extent. Cell counts only
      // predict overflow before the scroll handle reports its real size.
      const view = TextView.html(document, plainHtml(lines.join("\n")))
        .selectable(true).scrollable(false).cursor_text().w_auto().whitespace_nowrap()
        .text_color(t.foreground);
      if (codeRole) textTypography(view, { body: codeRole }); else view.font_family(monoFamily).text_size(monoSize);
      return append(panel(view, {
        intrinsic: true, contentWidth: pixelWidth(lines), contentHeight: lines.length * lineHeight, lineHeight,
      }));
    }
    case "markdown": return append(prose(true));
    default: {
      if (block.verbatim) {
        const lines = value.replaceAll("\t", "    ").split(/\r\n?|\n/);
        return append(renderedRows(lines, lines));
      }
      return append(prose(false));
    }
  }
}

function paintBlocks(gpui, row, items, prefix, ctx, plainHtml, sectionField = false) {
  return gpui.v_flex().w_full().min_w(0).gap(ITEM_GAP)
    .children(items.map((block, i) => paintToolBlock(gpui, row, block, prefix + i, ctx, plainHtml, { sectionField })));
}

export function paintToolArguments(gpui, row, blocks, ctx, plainHtml, sectionField = false) {
  return gpui.v_flex().w_full().min_w(0).gap(ARGUMENT_ROW_GAP)
    .children(blocks.map((block, i) => paintToolBlock(gpui, row, block, "argument-" + i, ctx, plainHtml, { argument: true, sectionField })));
}

export function paintResultDetailsSection(gpui, row, ctx, block, plainHtml = ctx.plainHtml) {
  const detail = { ...block, field: "details", fieldTitle: "Result details" };
  const field = ctx.fieldBlock && sectionBlockField(row, detail, "metadata");
  return paintDetailSection(gpui, row, ctx, "details", "Result details", false,
    () => paintToolBlock(gpui, row, detail, "metadata", ctx, plainHtml, { sectionField: !!field }), {
      field,
      copy: (open, copyAppearance) => {
        if (!open || ctx.chatWrap || ctx.fieldBlock) return null;
        const button = paintToolCopy(gpui, row, { ...ctx, copyAppearance, copyField: "details", copyLabel: "Copy result details" });
        return ctx.copyAction ? button : button?.tab_stop(true);
      },
    });
}

/** A UI note, distinct from a tool that prints the same words. */
export function paintEmptyToolResult(gpui, ctx) {
  return gpui.div().w_full().px(PANEL_INSET).child(paintDetailLabel(gpui, ctx, "No output."));
}

export function paintToolDetails(gpui, row, { model }, ctx, plainHtml) {
  const { div, v_flex } = gpui;
  const colors = detailColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface);
  const body = v_flex().w_full().min_w(0).gap(SECTION_GAP);
  const note = value => (ctx.metaRole ? paintRole(div(), ctx.metaRole) : div().text_size(ctx.fontSize)).px(PANEL_INSET).text_color(colors.metadata).child(value);
  const singleArgument = model.arguments.length === 1 ? model.arguments[0] : undefined;
  const inlineArgumentField = singleArgument && !ctx.chatWrap && inlineArgumentLayout(singleArgument, ctx);
  const argumentField = ctx.fieldBlock && singleArgument && !inlineArgumentField && sectionBlockField(row, singleArgument, "argument-0", true);
  const resultField = ctx.fieldBlock && model.output.length === 1 && sectionBlockField(row, model.output[0], "output-0");
  if (model.arguments.length) body.child(paintDetailSection(gpui, row, ctx, "arguments", "Arguments", true,
    () => paintToolArguments(gpui, row, model.arguments, ctx, plainHtml, !!argumentField), { field: argumentField }));
  if (model.hasResult || model.output.length) body.child(paintDetailSection(gpui, row, ctx, "result", "Result", true,
    () => model.output.length ? paintBlocks(gpui, row, model.output, "output-", ctx, plainHtml, !!resultField)
      : paintEmptyToolResult(gpui, ctx), { field: resultField }));
  if (model.details) body.child(paintResultDetailsSection(gpui, row, ctx, model.details, plainHtml));
  if (model.truncated) body.child(note(ctx.copyClient
    ? "Preview shortened. Copy includes the full call." : "Preview shortened. Pi keeps the full call."));
  return body;
}
