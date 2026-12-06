import { replyMarkdown } from "../rich-replies.js";
import { collectToolCopy } from "./copy.js";
import { terminalRows } from "./terminal.js";
import { SCROLL_RAIL_LANE, scrollOverflow, scrollPlateBottom } from "./scroll-layout.js";
import { changeRange, detailColors, fitImage, inertMarkdown, jsonRows, nestedCopyLayers, wrapProseRows } from "./presentation.js";
import { stringWidth } from "../wrap.js";
import { copyMessageText, COPY_FEEDBACK_MS } from "../copy-message.js";

const RADIUS = 6;
const ACTION_HEIGHT = 24;
const ICON = 16;
export const PANEL_INSET = 8;
export const OVERFLOW_FADE = 14;
const DISCLOSURE_PAD = PANEL_INSET - 1; // Match the flat hover plate to the first text glyph.
const DISCLOSURE_ICON = 8;
const PANEL_Y = 6;
const FENCE_PANEL_TOP = 4;
const KEY_GAP = 4;
const ITEM_GAP = 12;
const SECTION_GAP = 22;
const THUMBNAIL_HEIGHT = 144;
const PREVIEW_LINES = 12;
const PREVIEW_CHARS = 1000;
const COPY_RUNNING = Symbol("copy in progress");
const copyStates = new WeakMap();
export const LINE_RATIO = 1.45;
// TextView's static fence retains a 14-DIP top inset and a 1.6-em row box.
export const FENCE_TOP = 14;
export const FENCE_LINE_RATIO = 1.6;
export const MONO_ADVANCE = .62;
const PROSE_ADVANCE = .48; // Average proportional UI glyph, not a code cell.

const fileBitmap = bitmap => bitmap && Number.isFinite(bitmap.w) && Number.isFinite(bitmap.h) && bitmap.w > 0 && bitmap.h > 0;

function fenced(source, language = "text") {
  let n = 2;
  for (const match of source.matchAll(/`+/g)) n = Math.max(n, match[0].length);
  const fence = "`".repeat(n + 1);
  const header = fence + language + "\n";
  return { source: header + source + "\n" + fence, offset: header.length };
}

function sourcePreview(text) {
  let cut = text.length;
  for (let lines = 0, pos = -1; lines < PREVIEW_LINES; lines++) {
    pos = text.indexOf("\n", pos + 1);
    if (pos < 0) break;
    if (lines === PREVIEW_LINES - 1) cut = pos;
  }
  cut = Math.min(cut, PREVIEW_CHARS);
  if (/[\ud800-\udbff]/.test(text[cut - 1] ?? "") && cut < text.length) cut--;
  return text.slice(0, cut);
}

function longestLineWidth(rows) {
  let max = 1;
  for (const line of rows) max = Math.max(max, stringWidth(line));
  return max;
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

export function paintToolDetails(gpui, row, slot, ctx, plainHtml) {
  const { div, h_flex, v_flex, Button, TextView, AnsiRows, Scrollbar, svg } = gpui;
  const { theme: t, width, fontFamily, fontSize, monoFamily = fontFamily, monoSize = ctx.codeSize ?? fontSize } = ctx;
  const { model, unfolded } = slot;
  const colors = detailColors(t, ctx.toolSurface ?? t.surface);
  const id = "rpc-tool-details-" + row.id;
  const column = gap => v_flex().w_full().min_w(0).gap(gap);
  const note = value => div().px(PANEL_INSET).text_size(fontSize).text_color(colors.metadata).child(value);
  const heading = value => note(value).font_medium();
  const body = column(SECTION_GAP);
  const advance = Math.max(1, monoSize * MONO_ADVANCE);
  const panelWidth = Math.max(1, width - 2 * PANEL_INSET);
  const proseColumns = Math.max(1, Math.floor(panelWidth / (fontSize * PROSE_ADVANCE)));
  const panel = (content, bands, fence) => div().relative().w_full().min_w(0).py(PANEL_Y).px(PANEL_INSET)
    .rounded(RADIUS).bg(colors.panel)
    .when(fence, el => el.pt(FENCE_PANEL_TOP))
    .when(!!bands, el => el.children(bands.map(({ top, height, tint }) =>
      div().absolute().left_0().right_0().top(top).h(height).bg(tint))))
    .child(content);
  const scroll = (name, chars, content, { nativeFence = false, bands, gutter } = {}) => {
    const gutterWidth = gutter?.width ?? 0;
    const viewportWidth = Math.max(1, panelWidth - gutterWidth);
    // Unwrapped rows can expose their actual shaped width. Keep the estimate
    // only for fenced documents, which require an explicit width for layout.
    const intrinsic = chars === null;
    const minWidth = intrinsic ? 0 : Math.ceil(chars * advance);
    const scrollable = intrinsic || minWidth > viewportWidth;
    const separateRail = scrollable && !!Scrollbar?.horizontal;
    const scrollId = name + "/scroll";
    const tracker = scrollable ? ctx.overflowScrolls : undefined;
    const state = tracker?.get(row.id, scrollId);
    const viewport = div().id(scrollId).min_w(0)
      .when(!gutter, el => el.w_full())
      .when(!!gutter, el => el.flex_1())
      .when(intrinsic, el => el.flex().flex_row())
      .when(scrollable, el => separateRail ? el.overflow_x_scroll() : el.overflow_x_scrollbar().mode("hover"))
      .when(scrollable, el => typeof el.restrict_scroll_to_axis === "function" ? el.restrict_scroll_to_axis() : el)
      .when(!!state, el => el.track_scroll(state.handle))
      .when(!!tracker && !state, el => el.on_size_change(() => {
        if (tracker.get(row.id, scrollId)) return;
        tracker.attach(row.id, scrollId);
        ctx.wake();
      }))
      .child(div().flex_none()
        .when(intrinsic, el => el.w_auto().min_w_full())
        .when(!intrinsic, el => el.w_full().min_w(minWidth))
        .when(scrollable && !separateRail, el => el.pb(SCROLL_RAIL_LANE))
        .child(content.when(nativeFence, el => el.mt(-FENCE_TOP))));
    const top = nativeFence || bands ? FENCE_PANEL_TOP : PANEL_Y;
    const flags = scrollOverflow(state, { width: viewportWidth, contentWidth: minWidth });
    const railVisible = separateRail && (flags.startClipped || flags.endClipped);
    const bottom = scrollPlateBottom(railVisible);
    const rowContent = gutter ? h_flex().w_full().min_w(0).items_start().child(gutter.element).child(viewport) : viewport;
    const box = panel(rowContent, bands, nativeFence || !!bands).pb(bottom);
    const fadeEdge = start => {
      const fade = (tint, top) => ctx.paintOverflowFade(tint, start).absolute()
        .when(start, el => el.left(PANEL_INSET + gutterWidth)).when(!start, el => el.right(PANEL_INSET)).w(OVERFLOW_FADE).top(top);
      let y = top;
      // Preserve the diff bands and use their own colour at the clipped edge.
      for (const band of bands ?? []) {
        if (band.top > y) box.child(fade(colors.panel, y).h(band.top - y));
        box.child(fade(band.tint, band.top).h(band.height));
        y = band.top + band.height;
      }
      box.child(fade(colors.panel, y).bottom(bottom));
    };
    if (tracker && ctx.paintOverflowFade) {
      if (flags.startClipped) fadeEdge(true);
      if (flags.endClipped) fadeEdge(false);
    }
    return box.when(railVisible, el => el.child(Scrollbar.horizontal(scrollId)
      .absolute().left(PANEL_INSET + gutterWidth).right(PANEL_INSET).bottom_0().h(bottom)
      .viewport_from_layout().mode("hover")));
  };
  const selected = doc => doc.selectable(true).scrollable(false).cursor_text().w_full().min_w(0);
  const codeView = (name, p) => selected(TextView.markdown(name, p.source).raw_html(false).static_code(true, monoSize)
    .font_family(monoFamily).text_size(monoSize).text_color(t.foreground));
  const action = (key, caption, click) => Button.new(id + "/" + key).self_start().min_h(ACTION_HEIGHT)
    .min_w(ACTION_HEIGHT).max_w(width).justify_start().rounded(RADIUS)
    .cursor_pointer().text_color(colors.metadata).hover(el => el.bg(t.hover).text_color(t.foreground))
    .focus(el => el.border_2().border_color(t.accent)).accessibility_label(caption).on_click(click);
  const actionText = (key, caption, open, click) => action(key, caption, click)
    .px(DISCLOSURE_PAD).max_w(width)
    .font_family(fontFamily).text_size(fontSize)
    .child(h_flex().items_center().gap(KEY_GAP)
      .child(svg(`mods/stereo-view/icons/rpc-tool-${open ? "less" : "more"}.svg`)
        .size(DISCLOSURE_ICON).flex_none().text_color(colors.metadata))
      .child(caption));
  const ansi = (rows, foreground = t.foreground, lineHeight = Math.ceil(monoSize * LINE_RATIO)) => div()
    .child(AnsiRows(rows, { foreground, inverseBackground: colors.panel, fontFamily: monoFamily,
      fontSize: monoSize, lineHeight, palette: Array.from({ length: 16 }, (_, i) => t["ansi" + i] ?? foreground),
    }));

  function image(key, bitmap) {
    if (!fileBitmap(bitmap)) return note("Image unavailable");
    const alt = "Tool result image";
    const { w, h } = fitImage(bitmap, Math.max(1, width - 2), THUMBNAIL_HEIGHT);
    const focus = ctx.imageFocus?.handle(row.id, key);
    return action(key, "Open " + alt.toLowerCase(), () => ctx.openImage(bitmap, key))
      .when(!!focus, el => el.track_focus(focus).tab_stop(true))
      .border_1().border_color(colors.thumbnailEdge).hover(el => el.border_color(colors.thumbnailHover))
      .child(div().rounded(RADIUS).overflow_hidden().child(ctx.replyImage(bitmap, w, h, alt, false)));
  }

  function terminal(name, block, value) {
    const rows = terminalRows(block, value, Infinity);
    if (AnsiRows) return scroll(name, null, ansi(rows));
    const plain = rows.map(line => line.replace(/\x1b\[[\d;]*m/g, ""));
    return scroll(name, longestLineWidth(plain), codeView(name, fenced(plain.join("\n"), "")), { nativeFence: true });
  }

  function diff(name, rows, language, hasGutter) {
    // Pi emits numbered display diffs; ordinary unified patches don't carry the gutter.
    const numbered = hasGutter || rows.some(row => row.kind === "context" && /^ {2,}\d+ /.test(row.text)) ||
      rows.some(row => /^[ +~\-] +\d+ │ /.test(row.text));
    const parts = rows.map(row => {
      if (row.kind === "omitted") return { gutter: "", code: row.text };
      const gutter = numbered && /^[ +~\-\s]*\d+ (?:│ )?/.exec(row.text)?.[0]
        || (/^[ +~\-]/.test(row.text) ? row.text[0] : "");
      return { gutter, code: row.text.slice(gutter.length) };
    });
    const text = parts.map(part => part.code);
    const source = fenced(text.join("\n"), language);
    const view = codeView(name, source);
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
    const lineHeight = monoSize * FENCE_LINE_RATIO;
    const gutters = parts.map(part => part.gutter);
    const gutterWidth = gutters.some(Boolean)
      ? Math.min(Math.ceil(longestLineWidth(gutters) * advance), Math.max(0, panelWidth - 1)) : 0;
    const strip = AnsiRows ? ansi(gutters, colors.panelMetadata, lineHeight) :
      div().child(codeView(name + "/gutter", fenced(gutters.join("\n"), "")).text_color(colors.panelMetadata).mt(-FENCE_TOP));
    // The gutter is not part of the scroll extent. Keep it painted while the
    // clipped code, fades and horizontal scrollbar stay in the code column.
    return scroll(name, longestLineWidth(text), view, {
      nativeFence: true,
      gutter: gutterWidth ? { width: gutterWidth, element: strip.w(gutterWidth).flex_none().overflow_hidden() } : undefined,
      bands: bands.map(({ kind, start, end }) => ({
        top: FENCE_PANEL_TOP + start * lineHeight, height: (end - start) * lineHeight, tint: colors[kind],
      })),
    });
  }

  function draw(block, key) {
    const name = id + "/" + key;
    const parts = column(KEY_GAP);
    if (block.label) parts.child(note(block.label));
    if (block.kind === "image") return parts.child(image(key, block.bitmap));
    const open = unfolded.has(key);
    const isDiff = block.kind === "diff";
    const source = block.text ?? "";
    const preview = isDiff ? block.rows.slice(0, PREVIEW_LINES) : sourcePreview(source);
    const isLong = isDiff ? preview.length < block.rows.length : preview.length < source.length;
    const value = open ? (isDiff ? block.rows : source) : preview;
    const document = name + "/" + (open ? "full" : "excerpt");
    let element;
    switch (block.kind) {
      case "diff": element = diff(document, value, block.language, block.numbered); break;
      case "terminal": element = terminal(document, block, value); break;
      case "markdown":
        element = replyMarkdown(TextView, document, inertMarkdown(value), fontSize, fontFamily, false, monoSize, true)
          .cursor_text().on_link_click((_url, click) => click.stop_propagation());
        element = div().w_full().px(PANEL_INSET).child(element);
        break;
      case "json":
      case "code": {
        const chars = longestLineWidth(value.split("\n"));
        if (AnsiRows && block.kind === "json") element = scroll(document, chars, ansi(jsonRows(value, colors)));
        else {
          const language = block.command ? "" : block.kind === "json" ? "json" : block.language;
          element = scroll(document, chars, codeView(document, fenced(value, language)), { nativeFence: true });
        }
        break;
      }
      default: {
        const chip = block.kind === "chip";
        const lines = chip ? value.split("\n") : wrapProseRows(value, proseColumns);
        const text = selected(TextView.html(document, plainHtml(lines.join("\n") || "(empty)")))
          .font_family(chip ? monoFamily : fontFamily).text_size(chip ? monoSize : fontSize).text_color(t.foreground);
        element = chip ? scroll(document, null, text.w_auto().whitespace_nowrap()) : div().w_full().px(PANEL_INSET).child(text);
      }
    }
    parts.child(element);
    if (isLong) {
      const caption = open ? "Show less" : "Show more";
      parts.child(actionText(key + "/toggle", caption, open, () => {
        if (open) unfolded.delete(key);
        else {
          ctx.revealToolSection?.();
          unfolded.add(key);
        }
        ctx.wake();
      }).accessibility_label(caption + (block.label ? " — " + block.label : " — " + model.title)));
    }
    return parts;
  }

  if (model.arguments.length) body.child(column(ITEM_GAP)
    .children(model.arguments.map((block, i) => draw(block, "argument-" + i))));
  if (model.hasResult || model.output.length) body.child(column(KEY_GAP)
    .child(model.title === "Result" ? note(model.title) : heading(model.title))
    .child(column(ITEM_GAP).children(model.output.length ? model.output.map((block, i) => draw(block, "output-" + i)) : [note("No output")])));
  if (model.details) body.child(column(KEY_GAP).child(heading("Result details")).child(draw(model.details, "metadata")));
  if (model.truncated) body.child(note(ctx.copyClient
    ? "Preview shortened. Copy includes the full call." : "Preview shortened. Pi keeps the full call."));
  return body;
}
