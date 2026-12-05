import { cellWidth, stringWidth } from "../wrap.js";
import { ToolDetailsCache } from "./cache.js";
import { collectToolCopy } from "./copy.js";
import { detectText } from "./model.js";
import { detailColors } from "./presentation.js";
import { FENCE_LINE_RATIO, FENCE_TOP, LINE_RATIO, MONO_ADVANCE, OVERFLOW_FADE, PANEL_INSET as INSET,
  paintToolCopy, paintToolDetails } from "./render.js";
import { terminalRows } from "./terminal.js";

const RADIUS = 6;
const TARGET = 24;
const FOLD_ICON = 8;
const FOLD_GAP = 4;
const STATUS_DOT = 6;
const INDENT = FOLD_ICON + FOLD_GAP;
const CALL_LABEL_INSET = INDENT + STATUS_DOT + FOLD_GAP;
const BODY_GAP = 12;
const PANEL_HEIGHT = 248;
const TERMINAL_BG = "#171b20";
const TERMINAL_INK = "#e7ebef";
const ANSI = ["#89949f", "#ff8e88", "#9bd5a7", "#ebca83", "#9ebff5", "#d4ade6", "#92d4dd", "#d8dfe6",
  "#aeb9c4", "#ffa79f", "#b3e8b8", "#f7daa1", "#b2cbff", "#e7c2f5", "#aceaf0", "#f4f6f7"];
const terminalText = new WeakMap();
const sessions = new WeakMap();
const childRequests = new WeakMap();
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

// The outer plate owns the inset. Scroll and fade in the same inner rectangle,
// so glyphs and overlays never reach the rounded edges.
function boundedViewport(gpui, name, row, ctx, size, surface, content) {
  const { div, Scrollbar } = gpui;
  const tracker = ctx.overflowScrolls;
  const state = tracker?.get(row, name);
  const x = size.contentWidth > size.width;
  const y = size.contentHeight > size.height;
  const viewport = div().id(name).w_full().min_w(0).h(size.height)
    .when(!!Scrollbar, el => el.overflow_scroll())
    .when(!Scrollbar, el => el.overflow_scrollbar().mode("hover"))
    .when(!!state, el => el.track_scroll(state.handle))
    .when(!!tracker && !state, el => el.on_size_change(() => {
      if (tracker.get(row, name)) return;
      tracker.attach(row, name);
      ctx.wake();
    }))
    .child(div().w_full().min_w(Math.max(1, size.contentWidth)).flex_none().child(content));
  const box = div().relative().w_full().min_w(0).h(size.height).overflow_hidden().child(viewport);
  if (ctx.paintOverflowFade) {
    const fade = (start, axis) => ctx.paintOverflowFade(surface, start, axis).absolute();
    const flags = state?.measured ? state : { endClipped: x, bottomClipped: y };
    const horizontal = Math.min(OVERFLOW_FADE, size.width / 2);
    const vertical = Math.min(OVERFLOW_FADE, size.height / 2);
    if (flags.startClipped) box.child(fade(true, "x").left_0().top_0().bottom_0().w(horizontal));
    if (flags.endClipped) box.child(fade(false, "x").right_0().top_0().bottom_0().w(horizontal));
    if (flags.topClipped) box.child(fade(true, "y").top_0().left_0().right_0().h(vertical));
    if (flags.bottomClipped) box.child(fade(false, "y").bottom_0().left_0().right_0().h(vertical));
  }
  return box.when(!!Scrollbar, el => el.child(Scrollbar.new(name).absolute().inset_0().viewport_from_layout().mode("hover")));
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

function childStatusColor(t, status) {
  switch (status) {
    case "completed": return t.ansi2 ?? t.done;
    case "generating": case "queued": case "running": return t.working ?? t.accent;
    case "failed": return t.danger ?? t.ansi1;
    default: return t.unknown ?? t.muted;
  }
}

function disclosure(gpui, id, label, open, onClick, ctx, { hint, status } = {}) {
  const { Button, div, h_flex, svg } = gpui;
  const { theme: t, fontFamily } = ctx;
  const colors = detailColors(t, ctx.toolSurface ?? t.surface);
  const caption = `${open ? "Collapse" : "Expand"} ${label}${hint ? " — " + hint : ""}`;
  const name = status ? singleLine(gpui, ctx, ctx.codeSize ?? ctx.fontSize)
    .font_family(ctx.monoFamily ?? fontFamily).font_semibold().text_color(t.foreground)
    : singleLine(gpui, ctx).font_family(fontFamily).text_color(colors.metadata);
  return Button.new(id).flex_1().min_w(0).h(TARGET).justify_start().rounded(RADIUS)
    .cursor_pointer().accessibility_label(caption).tooltip(caption)
    .hover(el => el.bg(t.hover).text_color(t.foreground))
    .active(el => el.bg(t.hover).text_color(colors.iconPressed))
    .focus(el => el.border_2().border_color(t.accent))
    .on_click(onClick).child(h_flex().w_full().min_w(0).items_center().gap(FOLD_GAP)
      .child(svg(`mods/stereo-view/icons/rpc-tool-${open ? "less" : "more"}.svg`)
        .size(FOLD_ICON).flex_none().text_color(colors.metadata))
      .when(!!status, el => el.child(div().size(STATUS_DOT).flex_none().rounded_full().bg(childStatusColor(t, status))))
      .child(name.child(label))
      .when(!!hint, el => el.child(singleLine(gpui, ctx).flex_1()
        .font_family(fontFamily).text_color(colors.metadata).child(hint))));
}

function toggle(folds, key, open, ctx) {
  if (!open) ctx.revealToolSection?.();
  folds.set(key, !open);
  ctx.wake();
}

function millis(value) {
  return value >= 1000 ? (value / 1000).toFixed(1) + " s" : Math.round(value) + " ms";
}

function codeViewport(gpui, id, row, source, ctx) {
  const lineHeight = Math.ceil((ctx.codeSize ?? ctx.fontSize) * LINE_RATIO);
  const mono = lineHeight / FENCE_LINE_RATIO;
  const panel = detailColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface).panel;
  const lines = source.split("\n");
  const contentWidth = Math.ceil(maxColumns(lines.map(line => line.replaceAll("\t", "    "))) * mono * MONO_ADVANCE) + 2;
  const contentHeight = lines.length * lineHeight + 1;
  // A static fence keeps highlighting and selection native. Compensate for
  // its fixed line-height ratio and remove the native header inset and border.
  const text = gpui.TextView.markdown(id + "/code", sourceFence(source)).raw_html(false).static_code(true, mono)
    .font_family(ctx.monoFamily ?? ctx.fontFamily).text_size(mono).text_color(ctx.theme.foreground)
    .selectable(true).scrollable(false).cursor_text().w_full().min_w(0).mt(-FENCE_TOP - 1);
  const size = { width: Math.max(1, ctx.width - 2 * INSET), height: Math.min(PANEL_HEIGHT - 2 * INSET, contentHeight),
    contentWidth, contentHeight };
  // The parser adds a newline before the closing fence. Clip that extra
  // visual line without removing a newline that was actually in the source.
  const sourceRows = gpui.div().w_full().min_w(0).h(contentHeight).overflow_hidden().child(text);
  return gpui.div().w_full().min_w(0).p(INSET).rounded(RADIUS).bg(panel)
    .child(boundedViewport(gpui, id + "/viewport", row, ctx, size, panel, sourceRows));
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

function middleElide(value, cells) {
  if (stringWidth(value) <= cells) return value;
  const chars = Array.from(value);
  const head = Math.max(0, Math.floor((cells - 1) / 3));
  const take = (chars, budget) => {
    let count = 0, end = 0;
    while (end < chars.length) {
      count += cellWidth(chars[end].codePointAt(0));
      if (count > budget) break;
      end++;
    }
    return chars.slice(0, end);
  };
  return take(chars, head).join("") + "…" + take(chars.reverse(), Math.max(0, cells - head - 1)).reverse().join("");
}

function shellMetadata(gpui, ctx, term) {
  const { div, v_flex, h_flex } = gpui;
  const colors = detailColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface);
  const size = ctx.codeSize ?? ctx.fontSize;
  const narrow = ctx.width < 230;
  const line = () => h_flex().min_w(0).items_center().gap(FOLD_GAP);
  const meta = (label, value, mono = false) => singleLine(gpui, ctx, mono ? size : ctx.fontSize)
    .font_family(mono ? ctx.monoFamily ?? ctx.fontFamily : ctx.fontFamily)
    .text_color(colors.metadata).tooltip(label).accessibility_label(label).child(value);
  const dot = () => div().flex_none().text_color(colors.metadata).child("·");
  const place = line();
  const status = line();
  const active = ["running", "stopping", "stopped", "lost", "cancelled"].includes(term.status);
  const elapsed = term.elapsedMs !== undefined ? millis(term.elapsedMs) : undefined;
  const exit = term.exitCode !== undefined;
  const location = term.target || term.cwd;
  if (location) {
    const target = term.target ?? "";
    const path = term.cwd ?? "";
    const budget = narrow || !(active || elapsed || exit) ? ctx.width : ctx.width * .6;
    const cells = Math.max(1, Math.floor((budget - (target && path ? FOLD_GAP : 0)) / (size * MONO_ADVANCE)));
    const machineCells = path ? Math.min(stringWidth(target), Math.max(1, Math.floor(cells * .5))) : cells;
    if (target) place.child(meta("Machine: " + target, middleElide(target, machineCells), true));
    if (path) place.child(meta("Directory: " + path, middleElide(path, Math.max(1, cells - (target ? machineCells : 0))), true));
    place.max_w(budget);
  }
  if (exit) status.child(meta("Exit code: " + term.exitCode, "exit " + term.exitCode)
    .flex_none().when(term.exitCode !== 0, el => el.text_color(colors.dangerText).font_semibold()));
  if (elapsed) {
    if (exit) status.child(dot());
    status.child(meta("Duration: " + elapsed, elapsed));
  }
  if (active) {
    if (exit || elapsed) status.child(dot());
    status.child(meta("Status: " + term.status, term.status));
  }
  if (narrow) return v_flex().w_full().min_w(0).children([place, status]);
  return line().w_full()
    .when(!!location, el => el.child(place))
    .when(!!location && !!(exit || elapsed || active), el => el.child(dot()))
    .when(!!(exit || elapsed || active), el => el.child(status));
}

function terminalContent(term, value) {
  if (value === undefined) return null;
  const rows = terminalRows(term, value, Infinity, true);
  const plain = rows.map(line => line.replace(/\x1b\[[\d;]*m/g, ""));
  // Each native AnsiRows component has a separate row and byte budget.
  const batches = [];
  let batch = [], chars = 0;
  for (const row of rows) {
    if (batch.length && (batch.length >= 512 || chars + row.length > 200_000)) {
      batches.push(batch); batch = []; chars = 0;
    }
    batch.push(row); chars += row.length;
  }
  if (batch.length) batches.push(batch);
  return { plain, batches, columns: maxColumns(plain) };
}

function shellPanel(gpui, row, data, ctx) {
  const { div, h_flex, v_flex, AnsiRows, TextView } = gpui;
  const term = data.terminal;
  const id = "rpc-terminal-" + row.id;
  const mono = ctx.codeSize ?? ctx.fontSize;
  const lineHeight = Math.ceil(mono * LINE_RATIO);
  let slot = terminalText.get(term);
  if (!slot) {
    const prompt = term.command === undefined ? undefined : `\x1b[36m${term.prompt}\x1b[0m ${term.command}`;
    const output = term.error && term.error !== term.output
      ? [term.output, term.error].filter(Boolean).join("\n") : term.output;
    terminalText.set(term, slot = { prompt: terminalContent(term, prompt), output: terminalContent(term, output) });
  }
  const opts = { foreground: TERMINAL_INK, inverseBackground: TERMINAL_BG, palette: ANSI,
    fontFamily: ctx.monoFamily ?? ctx.fontFamily, fontSize: mono, lineHeight };
  const stackCopy = key => ctx.width < 2 * INSET + TARGET + FOLD_GAP +
    (key === "output" ? 8 : 5) * mono * MONO_ADVANCE;
  const copySpace = (key, copy) => copy && !stackCopy(key) ? TARGET + FOLD_GAP : 0;
  const paint = (key, text, copy, height) => {
    const content = AnsiRows ? div().children(text.batches.map(lines => AnsiRows(lines, opts)))
      : TextView.html(id + "/" + key + "/text", ctx.plainHtml(text.plain.join("\n"))).selectable(true).scrollable(false)
        .font_family(opts.fontFamily).text_size(mono).line_height(`${lineHeight}px`).text_color(TERMINAL_INK);
    const size = { width: Math.max(1, ctx.width - 2 * INSET - copySpace(key, copy)), height: Math.max(1, height),
      contentWidth: Math.ceil(text.columns * mono * MONO_ADVANCE), contentHeight: text.plain.length * lineHeight };
    const viewport = boundedViewport(gpui, id + "/" + key, row.id, ctx, size, TERMINAL_BG, content);
    if (copy && stackCopy(key)) return v_flex().w_full().min_w(0)
      .child(h_flex().w_full().justify_end().child(copy)).child(viewport);
    return h_flex().w_full().min_w(0).gap(FOLD_GAP).items_start()
      .child(div().flex_1().min_w(0).child(viewport)).when(!!copy, el => el.child(copy));
  };
  const copyTheme = { ...ctx.theme, foreground: TERMINAL_INK, hover: "#303840", accent: ANSI[12], danger: ANSI[9] };
  const copy = (field, label, available) => available ? paintToolCopy(gpui, row, {
    ...ctx, copyField: field, copyLabel: label, copyTooltip: true,
    copyAppearance: { theme: copyTheme, surface: TERMINAL_BG },
  }) : null;
  const commandCopy = copy("command", "Copy command", term.command !== undefined);
  const outputCopy = copy("result", "Copy terminal output", term.output !== undefined);
  const copyRows = TARGET * (Number(!!commandCopy && stackCopy("command")) + Number(!!outputCopy && stackCopy("output")));
  const height = PANEL_HEIGHT - 2 * INSET - copyRows;
  const promptHeight = slot.prompt ? Math.max(copySpace("command", commandCopy) ? TARGET : 0,
    Math.min(Math.floor(height / 2), 3 * lineHeight, slot.prompt.plain.length * lineHeight)) : 0;
  const outputHeight = slot.output ? Math.max(copySpace("output", outputCopy) ? TARGET : 0,
    Math.min(height - promptHeight, slot.output.plain.length * lineHeight)) : 0;
  const surface = v_flex().w_full().min_w(0).p(INSET).rounded(RADIUS).bg(TERMINAL_BG)
    .when(!!slot.prompt, el => el.child(paint("command", slot.prompt, commandCopy, promptHeight)))
    .when(!!slot.output, el => el.child(paint("output", slot.output, outputCopy, outputHeight)));
  return v_flex().w_full().min_w(0).gap(FOLD_GAP)
    .child(shellMetadata(gpui, ctx, term)).child(surface)
    .when(term.truncated, el => el.child(note(gpui, ctx, "Some output was omitted from the preview.")));
}

const PART_LABELS = { text: "Text", console: "Console output", error: "Script error", image: "Image" };
const CHILD_STATUS = { generating: "Writing", queued: "Queued", running: "Running", failed: "Failed", "no-result": "No result" };

function scriptPanel(gpui, row, data, ctx, renderChild) {
  const { div, h_flex, v_flex } = gpui;
  const id = "rpc-codemode-" + row.id;
  const client = ctx.copyClient;
  const state = stateFor(client, row.id);
  const body = v_flex().w_full().min_w(0).gap(8);
  const header = (key, label, open, copyField) => {
    const line = h_flex().w_full().min_w(0).items_center()
      .child(disclosure(gpui, id + "/" + key, label, open, () => toggle(state.folds, key, open, ctx), ctx));
    if (copyField && client) {
      const button = paintToolCopy(gpui, row, { ...ctx, copyField, copyLabel: "Copy " + label.toLowerCase() });
      if (button) line.child(button);
    }
    return line;
  };
  const sourceOpen = state.folds.get("source") ?? true;
  body.child(header("source", "Script source", sourceOpen, data.sourceLength !== undefined ? "source" : undefined));
  if (sourceOpen) {
    const source = typeof data.source === "string" ? { text: data.source } : data.sourceLength !== undefined && client
      ? requestSource(data, state, ctx) : {};
    body.child(source.pending ? note(gpui, ctx, "Loading source…") : typeof source.text === "string"
      ? codeViewport(gpui, id, row.id, source.text, ctx) : note(gpui, ctx, source.error ?? "Script source unavailable."));
  }

  const nested = data.nested;
  if (nested?.calls.length) {
    const visible = new Set([""]);
    const column = v_flex().w_full().min_w(0).gap(2);
    for (const child of nested.calls) {
      if (!visible.has(child.parent)) continue;
      const key = "child/" + child.id;
      const open = state.folds.get(key) ?? Boolean(child.count && child.status === "running");
      const inset = (1 + Math.min(child.depth, ctx.width >= 240 ? 5 : 1)) * INDENT;
      const childCtx = { ...scopedControls(ctx, row.id, key), width: Math.max(1, ctx.width - inset),
        requestTool: { id: ctx.requestTool.id, nested: child.id } };
      const childRow = { ...child, id: row.id + "/child/" + child.id };
      const label = child.name + (child.count ? ` ×${child.count}` : "");
      const status = CHILD_STATUS[child.status];
      const hint = [status, child.durationMs !== undefined ? millis(child.durationMs) : undefined, child.hint].filter(Boolean).join(" · ");
      const line = h_flex().w_full().min_w(0).pl(inset).items_center()
        .child(disclosure(gpui, id + "/" + key, label, open,
          () => {
            if (!open && !child.count && client && !state.children.has(child.id)) {
              const oldest = state.children.keys().next().value;
              if (state.children.size >= state.children.limit) {
                state.children.delete(oldest);
                state.folds.delete("child/" + oldest);
              }
            }
            toggle(state.folds, key, open, ctx);
          }, childCtx, { hint, status: child.status }));
      if (open) visible.add(child.id);
      if (!open || child.count) {
        column.child(line);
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
      const bodyInset = inset + CALL_LABEL_INSET;
      const childData = slot?.data;
      if (!childData) {
        column.child(line);
        column.child(div().pl(bodyInset).pb(BODY_GAP).child(note(gpui, childCtx, "Loading call…")));
        continue;
      }
      if (childData.originalCopy && !childData.terminal && !childData.codemode) {
        const button = paintToolCopy(gpui, childRow, childCtx);
        if (button) line.child(button);
      }
      column.child(line);
      // Typed plates bleed one inset to the left of their contents.
      const contentInset = bodyInset + (!childData.terminal && !childData.codemode ? INSET : 0);
      column.child(v_flex().w_full().min_w(0).pl(contentInset).pb(BODY_GAP)
        .child(renderChild(gpui, childRow, childData, { ...childCtx, width: Math.max(1, ctx.width - contentInset) })));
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
  body.child(header("result", "Script result", outputOpen, data.hasResult ? "result" : undefined));
  if (outputOpen) {
    const parts = v_flex().w_full().min_w(0).pl(INDENT).gap(2);
    if (!data.parts.length) parts.child(note(gpui, ctx, data.hasResult ? "No output." : "No result recorded."));
    let textIndex = 0;
    for (const [index, part] of data.parts.entries()) {
      const key = "part/" + index;
      const open = state.folds.get(key) ?? false;
      const label = part.kind === "text" ? `Text ${++textIndex}` : PART_LABELS[part.kind] ?? "Output";
      parts.child(header(key, label, open));
      if (!open) continue;
      const block = part.kind === "image" ? { kind: "image", bitmap: part.bitmap }
        : part.kind === "text" ? detectText(part.text ?? "") : { kind: "plain", text: part.text };
      const inset = INDENT + (part.kind === "image" ? 0 : INSET);
      parts.child(div().pl(inset).pb(BODY_GAP).child(paintToolDetails(gpui, { ...row, id: id + "/" + key },
        { unfolded: part.unfolded ??= new Set(), model: { arguments: [block], output: [] } },
        { ...scopedControls(ctx, row.id, key), width: Math.max(1, ctx.width - INDENT - inset) }, ctx.plainHtml)));
    }
    if (data.truncated) parts.child(note(gpui, ctx, "Preview shortened. Copy includes the full result."));
    body.child(parts);
  }
  return body;
}

export function paintSpecializedTool(gpui, row, data, ctx, renderChild) {
  if (data.codemode) return scriptPanel(gpui, row, data, ctx, renderChild);
  if (data.terminal) return shellPanel(gpui, row, data, ctx);
}
