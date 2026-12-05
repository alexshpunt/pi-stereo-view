import { cellWidth, stringWidth } from "../wrap.js";
import { ToolDetailsCache } from "./cache.js";
import { collectToolCopy } from "./copy.js";
import { detectText } from "./model.js";
import { detailColors, mutedToolStatus, terminalColors, toolHoverSurface } from "./presentation.js";
import { FENCE_LINE_RATIO, FENCE_TOP, LINE_RATIO, MONO_ADVANCE, OVERFLOW_FADE, PANEL_INSET as INSET,
  paintToolCopy, paintToolDetails } from "./render.js";
import { terminalCommandAction, terminalRows } from "./terminal.js";

const RADIUS = 6;
const TARGET = 24;
const FOLD_ICON = 6;
const FOLD_GAP = 4;
const FOCUS_STROKE = 2;
const FOLD_PADDING = 6; // Air from the inner edge of the focus ring to the arrow.
const FOLD_OUTSET = FOLD_PADDING + FOCUS_STROKE;
const STATUS_DOT = 6;
const INDENT = 12;
const NARROW_SECTION_STEP = 6; // From the compact card's own fold column.
const LABEL_INSET = FOLD_ICON + FOLD_GAP;
const CALL_LABEL_INSET = LABEL_INSET + STATUS_DOT + FOLD_GAP;
const BODY_GAP = 16;
const SECTION_GAP = 16;
const DISCLOSURE_GAP = 4;
const SOURCE_TAIL_GAP = 4;
const ROW_GAP = 2;
const MIN_HINT_GLYPHS = 5; // Allow three characters, a separator and an ellipsis.
const PANEL_HEIGHT = 248;
const PROMPT_GAP = 7; // Extra space after the last command line, independent of shell.
const ACTION_WELL = 16;
const WELL_INSET = (TARGET - ACTION_WELL) / 2;
const SCROLLBAR_GUTTER = 16; // 8 DIP thumb, 4 DIP clear on each side.
const COPY_TEXT_GUARD = 14; // Fully subdue text before it can touch the hit area.
const COPY_TEXT_FADE = 14; // Taper into the protected strip on the command or output line.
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
      attach: (_row, name, terminal) => overflowScrolls.attach(owner, scoped(name), terminal),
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
function boundedViewport(gpui, name, row, ctx, size, surface, content, actions) {
  const { div, Scrollbar } = gpui;
  const tracker = ctx.overflowScrolls;
  const state = tracker?.get(row, name);
  const x = size.contentWidth > size.width;
  const y = size.contentHeight > size.height;
  const viewport = div().id(name).relative().w_full().min_w(0).h(size.height)
    .when(!!size.intrinsic, el => el.flex().flex_row().items_start())
    .when(!!Scrollbar, el => el.overflow_scroll())
    .when(!Scrollbar, el => el.overflow_scrollbar().mode("hover"))
    .when(!!state, el => el.track_scroll(state.handle))
    .when(!!tracker && !state, el => el.on_size_change(() => {
      if (tracker.get(row, name)) return;
      tracker.attach(row, name, !!actions);
      ctx.wake();
    }))
    .child(div().flex_none()
      .when(!!size.intrinsic, el => el.w_auto().min_w_full())
      .when(!size.intrinsic, el => el.w_full().min_w(Math.max(1, size.contentWidth)))
      .child(content))
    .when(!!actions?.reveal, el => el.child(actions.reveal).child(actions.command));
  const box = div().relative().w_full().min_w(0).h(size.height).overflow_hidden().child(viewport);
  if (ctx.paintOverflowFade) {
    const flags = state?.measured ? state : { endClipped: x, bottomClipped: y };
    const width = state?.terminal?.width || size.width;
    box.children(viewportFades(ctx, surface, flags, width, size.height, actions?.commandRect));
  }
  return box
    .when(!!Scrollbar && !actions, el => el.child(Scrollbar.new(name).absolute().inset_0().viewport_from_layout().mode("hover")))
    .when(!!actions?.output, el => el.child(actions.output));
}

function viewportFades(ctx, surface, flags, width, height, command) {
  const horizontal = Math.min(OVERFLOW_FADE, width / 2);
  const vertical = Math.min(OVERFLOW_FADE, height / 2);
  const layers = [];
  const draw = (start, axis, from, to, render) => {
    if (to > from) layers.push(render(ctx.paintOverflowFade(surface, start, axis).absolute(), from, to - from));
  };
  // Split a fade perpendicular to its gradient so both pieces retain the same
  // falloff. Keep the whole moving command action clear, including its ring.
  const band = (start, axis, cross, extent, length, render) => {
    const begin = cross + (start ? 0 : -extent);
    const end = begin + extent;
    const clipped = command && (axis === "x" ? command.x : command.y) < end &&
      (axis === "x" ? command.x : command.y) + TARGET > begin;
    if (!clipped) {
      draw(start, axis, 0, length, render);
      return;
    }
    const edge = axis === "x" ? command.y : command.x;
    draw(start, axis, 0, Math.min(length, edge), render);
    draw(start, axis, Math.max(0, edge + TARGET), length, render);
  };
  if (flags.startClipped) band(true, "x", 0, horizontal, height, (el, pos, len) => el.left_0().w(horizontal).top(pos).h(len));
  if (flags.endClipped) band(false, "x", width, horizontal, height, (el, pos, len) => el.right_0().w(horizontal).top(pos).h(len));
  if (flags.topClipped) band(true, "y", 0, vertical, width, (el, pos, len) => el.top_0().h(vertical).left(pos).w(len));
  if (flags.bottomClipped) band(false, "y", height, vertical, width, (el, pos, len) => el.bottom_0().h(vertical).left(pos).w(len));
  return layers;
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

function disclosure(gpui, id, label, open, onClick, ctx, state, { hint, status, width }) {
  const { Button, div, h_flex, svg } = gpui;
  const { theme: t, fontFamily } = ctx;
  const colors = detailColors(t, ctx.toolSurface ?? t.surface);
  const caption = `${open ? "Collapse" : "Expand"} ${label}${hint ? " — " + hint : ""}`;
  const nameSize = status ? ctx.codeSize ?? ctx.fontSize : ctx.fontSize;
  const hot = state.hotFold === id;
  const nameWidth = stringWidth(label) * nameSize * (status ? MONO_ADVANCE : .55);
  const room = width - FOLD_OUTSET - (status ? CALL_LABEL_INSET : LABEL_INSET);
  const showHint = hint && room - nameWidth - FOLD_GAP >= ctx.fontSize * MONO_ADVANCE * MIN_HINT_GLYPHS;
  const name = singleLine(gpui, ctx, nameSize).font_family(status ? ctx.monoFamily ?? fontFamily : fontFamily)
    .text_color(status ? t.foreground : colors.metadata).when(!!status, el => el.font_semibold());
  const fold = ctx.paintSpecialtyFold?.(open, hot) ?? h_flex().size(FOLD_ICON).flex_none()
    .items_center().justify_center()
    .child(svg(`mods/stereo-view/icons/rpc-fold-${open ? "open" : "closed"}.svg`)
      .w(open ? FOLD_ICON : FOLD_ICON - 1).h(open ? FOLD_ICON - 1 : FOLD_ICON)
      .text_color(hot ? colors.foldHover : colors.foldRest));
  const color = status && childStatusColor(t, status);
  const dot = status && (ctx.paintSpecialtyStatus?.(status, color) ?? div().size(STATUS_DOT).flex_none()
    .rounded_full().bg(mutedToolStatus(t, color)));
  return Button.new(id).flex_1().min_w(0).h(TARGET).ml(-FOLD_OUTSET).justify_start().rounded(RADIUS)
    .border_2().border_color("#00000000").px(FOLD_PADDING)
    .cursor_pointer().accessibility_label(caption)
    .focus_visible(el => el.border_color(t.accent))
    .on_click(onClick).child(h_flex().w_full().min_w(0).items_center().gap(FOLD_GAP)
      .child(fold).when(!!status, el => el.child(dot))
      .child(name.child(label))
      .when(!!showHint, el => el.child(singleLine(gpui, ctx).flex_1()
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

function pathTail(path, cells) {
  if (stringWidth(path) <= cells) return path;
  const folder = path.split(/[/\\\\]/).filter(Boolean).at(-1) ?? path;
  if (stringWidth(folder) + 2 <= cells) return "…/" + folder;
  let tail = "", count = 1;
  for (const char of Array.from(folder).reverse()) {
    count += cellWidth(char.codePointAt(0));
    if (count > cells) break;
    tail = char + tail;
  }
  return "…" + tail;
}

function shellMetadata(gpui, ctx, term) {
  const { div, v_flex, h_flex } = gpui;
  const colors = detailColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface);
  const size = ctx.codeSize ?? ctx.fontSize;
  const narrow = ctx.width < 230;
  const line = () => h_flex().min_w(0).items_center().gap(FOLD_GAP);
  const meta = (label, value, mono = false) => singleLine(gpui, ctx, mono ? size : ctx.fontSize)
    .font_family(mono ? ctx.monoFamily ?? ctx.fontFamily : ctx.fontFamily)
    .text_color(colors.metadata).accessibility_label(label).child(value);
  const dot = () => div().flex_none().text_color(colors.metadata).child("·");
  const place = line();
  const status = line();
  const active = ["running", "stopping", "stopped", "lost", "cancelled"].includes(term.status);
  const elapsed = term.elapsedMs !== undefined ? millis(term.elapsedMs) : undefined;
  const exit = term.exitCode !== undefined;
  const location = term.target || term.cwd;
  let separatePath;
  if (location) {
    const target = term.target ?? "";
    const path = term.cwd ?? "";
    const budget = narrow || !(active || elapsed || exit) ? ctx.width : ctx.width * .6;
    const advance = size * MONO_ADVANCE;
    const cells = Math.max(1, Math.floor(budget / advance));
    const withMachine = cells - stringWidth(target) - (target && path ? Math.ceil(FOLD_GAP / advance) : 0);
    const folder = path.split(/[/\\\\]/).filter(Boolean).at(-1) ?? path;
    const separate = narrow && target && path && withMachine < Math.min(stringWidth(path), stringWidth(folder) + 2);
    if (target) place.child(meta("Machine: " + target, target, true).when(!separate && !!path, el => el.flex_none()));
    if (path) {
      const field = meta("Directory: " + path, pathTail(path, Math.max(1, separate ? cells : withMachine)), true);
      if (separate) separatePath = field; else place.child(field);
    }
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
  if (narrow) return v_flex().w_full().min_w(0).child(place)
    .when(!!separatePath, el => el.child(separatePath)).child(status);
  return line().w_full()
    .when(!!location, el => el.child(place))
    .when(!!location && !!(exit || elapsed || active), el => el.child(dot()))
    .when(!!(exit || elapsed || active), el => el.child(status));
}

function terminalContent(term, value, splitTail = false) {
  if (value === undefined) return null;
  const rows = terminalRows(term, value, Infinity, true);
  const plain = rows.map(line => line.replace(/\x1b\[[\d;]*m/g, ""));
  const tail = splitTail ? rows.at(-1) : undefined;
  // Each native AnsiRows component has a separate row and byte budget.
  const batches = [];
  let batch = [], chars = 0;
  for (let i = 0; i < rows.length - Number(splitTail); i++) {
    const row = rows[i];
    if (batch.length && (batch.length >= 512 || chars + row.length > 200_000)) {
      batches.push(batch); batch = []; chars = 0;
    }
    batch.push(row); chars += row.length;
  }
  if (batch.length) batches.push(batch);
  return { plain, batches, tail, columns: maxColumns(plain) };
}

function displayPrompt({ command, prompt }) {
  if (command === undefined) return;
  const indent = " ".repeat(stringWidth(prompt) + 1);
  // Only the display is indented. Copy still asks the broker for the raw command.
  const text = command.replace(/\r\n?|\n/g, "\n" + indent);
  return "\x1b[36m" + prompt + "\x1b[0m " + text;
}

function terminalCopyWell(gpui, ctx, button, plate, coverText) {
  const box = gpui.div().relative().size(TARGET);
  if (coverText) {
    // Protect the hit area without masking adjacent terminal lines on focus.
    const extend = el => el.absolute().top_0().bottom_0();
    box.child(extend(gpui.div()).left_0().right_0().bg(plate));
    const guard = plate + "f5";
    if (ctx.paintOverflowFade) {
      box.child(extend(ctx.paintOverflowFade(plate, false, "x", guard))
        .right(TARGET).w(COPY_TEXT_GUARD));
      box.child(extend(ctx.paintOverflowFade(plate, false, "x", plate + "00", guard))
        .right(TARGET + COPY_TEXT_GUARD).w(COPY_TEXT_FADE));
    } else {
      box.child(extend(gpui.div()).right(TARGET).w(COPY_TEXT_GUARD).bg(guard));
    }
  } else {
    box.child(gpui.div().absolute().top(WELL_INSET).left(WELL_INSET).size(ACTION_WELL).rounded(RADIUS).bg(plate));
  }
  return box.child(button);
}

function shellPanel(gpui, row, data, ctx) {
  const { div, v_flex, AnsiRows, Scrollbar, TextView } = gpui;
  const term = data.terminal;
  const id = "rpc-terminal-" + row.id;
  const name = id + "/viewport";
  const state = ctx.overflowScrolls?.get(row.id, name)?.terminal;
  const mono = ctx.codeSize ?? ctx.fontSize;
  const lineHeight = Math.ceil(mono * LINE_RATIO);
  let slot = terminalText.get(term);
  if (!slot) {
    const output = term.error && term.error !== term.output
      ? [term.output, term.error].filter(Boolean).join("\n") : term.output;
    terminalText.set(term, slot = {
      prompt: terminalContent(term, displayPrompt(term), true), output: terminalContent(term, output),
    });
  }
  const { surface: plate, foreground, palette, hover, pressed, accent, danger } =
    terminalColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface);
  const opts = { foreground, inverseBackground: plate, palette,
    fontFamily: ctx.monoFamily ?? ctx.fontFamily, fontSize: mono, lineHeight };
  const copyTheme = { ...ctx.theme, background: plate, surface: plate, foreground, hover, accent, danger };
  const copy = (field, label, available, focus) => {
    if (!available) return null;
    const button = paintToolCopy(gpui, row, {
      ...ctx, copyField: field, copyLabel: label,
      copyAppearance: { theme: copyTheme, surface: plate, pressed },
    });
    return focus ? button?.track_focus(focus).tab_stop(true) : button;
  };
  const commandCopy = copy("command", "Copy command", term.command !== undefined, state?.command);
  const outputCopy = copy("result", "Copy terminal output", term.output !== undefined, state?.output);
  const between = slot.prompt && slot.output ? PROMPT_GAP : 0;
  const groups = [slot.prompt, slot.output].filter(Boolean);
  const content = v_flex().min_w(0).gap(between);
  // Reserve only the inline action's actual extent, not a column on every row.
  const measuredAt = JSON.stringify([opts.fontFamily, mono, ctx.scale]);
  const commandWidth = slot.measuredAt === measuredAt ? slot.commandWidth :
    stringWidth(slot.prompt?.plain.at(-1) ?? "") * mono * MONO_ADVANCE;
  const narrow = ctx.narrowSpecialty ?? ctx.width < 160;
  const endInset = Scrollbar || narrow ? SCROLLBAR_GUTTER : INSET;
  const extension = narrow ? 0 : endInset - INSET;
  const viewportWidth = state?.width || Math.max(1, ctx.width + extension - INSET - endInset);
  const offsetX = state?.offsetX ?? 0;
  const { position: commandEnd, revealAt, masksText } = terminalCommandAction(commandWidth, viewportWidth, offsetX, TARGET);
  for (const [i, group] of groups.entries()) {
    if (!AnsiRows) {
      content.child(TextView.html(id + "/" + i + "/text", ctx.plainHtml(group.plain.join("\n"))).selectable(true).scrollable(false)
        .font_family(opts.fontFamily).text_size(mono).line_height(lineHeight + "px").text_color(foreground));
      continue;
    }
    const lines = v_flex().children(group.batches.map(lines => AnsiRows(lines, opts)));
    if (group.tail !== undefined) {
      lines.child(AnsiRows([group.tail], opts).id(id + "/command-tail").w_auto().self_start()
        .on_size_change(size => {
          const width = size.width / (ctx.scale ?? 1);
          if (slot.measuredAt === measuredAt && Math.abs(slot.commandWidth - width) < .5) return;
          Object.assign(slot, { measuredAt, commandWidth: width });
          ctx.wake();
        }));
    }
    content.child(lines);
  }
  const commandTop = Math.max(0, ((slot.prompt?.plain.length ?? 0) - 1) * lineHeight);
  const firstOutputTop = (slot.prompt?.plain.length ?? 0) * lineHeight + between;
  const contentHeight = groups.reduce((height, group) => height + group.plain.length * lineHeight, between);
  const contentWidth = Math.ceil(Math.max(1, ...groups.map(group => group.columns)) * mono * MONO_ADVANCE);
  // Reveal the tab stop clear of the viewport's edge fades and scrollbar.
  const commandRevealTop = Math.max(0, commandTop - OVERFLOW_FADE);
  const actionEnd = commandCopy ? revealAt + TARGET + OVERFLOW_FADE : 0;
  if (commandCopy) content.min_w(actionEnd).min_h(commandTop + TARGET);
  const cap = PANEL_HEIGHT - INSET - endInset;
  const height = Math.min(cap, Math.max(lineHeight, contentHeight,
    outputCopy ? firstOutputTop + TARGET : commandCopy ? commandTop + TARGET : 0));
  const size = { width: viewportWidth, height, intrinsic: !!AnsiRows,
    contentWidth: Math.max(contentWidth, actionEnd), contentHeight: Math.max(contentHeight, commandCopy ? commandTop + TARGET : 0) };
  const reveal = commandCopy && div().absolute().top(commandRevealTop).left(revealAt)
    .w(TARGET + OVERFLOW_FADE).h(commandTop - commandRevealTop + TARGET);
  const command = commandCopy && div().absolute().top(commandTop).left(commandEnd)
    .when(!!state, el => el.on_mouse_down("left", () => { state.commandPointerDown = true; }))
    .child(terminalCopyWell(gpui, ctx, commandCopy, plate, masksText));
  // Start beside the output, then stay at the top after the prompt scrolls out.
  const outputTop = Math.max(0, Math.min(height - TARGET, firstOutputTop - (state?.offsetY ?? 0)));
  const output = outputCopy && div().absolute().right_0().top(outputTop).size(TARGET)
    .child(terminalCopyWell(gpui, ctx, outputCopy, plate, true));
  const commandRect = command ? { x: commandEnd - offsetX, y: commandTop - (state?.offsetY ?? 0) } : undefined;
  const surface = div().id(id + "/plate").relative().self_stretch().min_w(0)
    // At wide widths the track gutter extends into the card's margin. At
    // minimum width the plate keeps equal side insets and Copy moves inward.
    .mr(-extension).pt(INSET).pl(INSET).pb(endInset).pr(endInset).rounded(RADIUS).bg(plate)
    .child(boundedViewport(gpui, name, row.id, ctx, size, plate, content, { reveal, command, commandRect, output }))
    // Keep each track's measuring axis the same length as the text viewport.
    // The other axis extends to the plate edge; base insets each thumb by 4 DIP.
    .when(!!Scrollbar, el => el
      .child(Scrollbar.vertical(name).absolute().top(INSET).bottom(endInset).left(INSET)
        .right_0().viewport_from_layout().mode("hover"))
      .child(Scrollbar.horizontal(name).absolute().left(INSET).right(endInset).top(INSET)
        .bottom_0().viewport_from_layout().mode("hover")));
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
  const body = v_flex().w_full().min_w(0).gap(SECTION_GAP);
  const narrow = ctx.narrowSpecialty ?? ctx.width < 160;
  const headerInset = depth => (narrow ? NARROW_SECTION_STEP : 0) +
    Math.min(depth, narrow ? 2 : 5) * INDENT;
  const bodyInset = (depth, status = false) => narrow ? 0
    : headerInset(depth) + (status ? CALL_LABEL_INSET : LABEL_INSET);
  const hoverInset = depth => headerInset(depth) - (narrow ? NARROW_SECTION_STEP : FOLD_OUTSET);
  // Typed detail plates paint one inset left of their contents.
  const typedPlateInset = depth => hoverInset(depth) + INSET;
  const copyInset = narrow ? 2 * INSET : INSET;
  const header = (key, label, open, depth, { copy, hint, status, click } = {}) => {
    const inset = headerInset(depth);
    const foldId = id + "/" + key;
    const line = h_flex().id(foldId + "/row").relative().w_full().min_w(0).pl(inset).items_center()
      .on_hover(hovered => {
        if (hovered === (state.hotFold === foldId)) return;
        state.hotFold = hovered ? foldId : undefined;
        ctx.wake();
      })
      .when(state.hotFold === foldId, el => el.child(div().absolute()
        .left(hoverInset(depth)).right_0().top_0().bottom_0().rounded(RADIUS).bg(ctx.theme.hover)))
      .child(disclosure(gpui, foldId, label, open,
        click ?? (() => toggle(state.folds, key, open, ctx)), ctx, state,
        { hint, status, width: ctx.width - inset - (copy ? copyInset + TARGET : 0) }));
    if (copy) line.pr(copyInset).child(copy);
    return line;
  };
  const section = line => v_flex().w_full().min_w(0).child(line);
  // List gaps belong between sections, not between a disclosure and its body.
  const panel = (inset, rendered, after = 0) =>
    div().min_w(0).pt(DISCLOSURE_GAP).pb(after)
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
      ? codeViewport(gpui, id, row.id, source.text, sourceCtx) : note(gpui, sourceCtx, source.error ?? "Script source unavailable."), SOURCE_TAIL_GAP));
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
      const childRow = { ...child, id: row.id + "/child/" + child.id };
      const label = child.name + (child.count ? ` ×${child.count}` : "");
      const status = CHILD_STATUS[child.status];
      const hint = [status, child.durationMs !== undefined ? millis(child.durationMs) : undefined, child.hint].filter(Boolean).join(" · ");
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
        column.child(header(key, label, open, child.depth, { hint, status: child.status, click }));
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
      const line = header(key, label, open, child.depth, { hint, status: child.status, click, copy });
      const inset = generic
        ? typedPlateInset(narrow ? 0 : child.depth)
        : bodyInset(child.depth, true);
      childCtx.width = Math.max(1, ctx.width - inset);
      column.child(section(line).child(panel(inset, childData ? renderChild(gpui, childRow, childData, childCtx)
        : note(gpui, childCtx, "Loading call…"), BODY_GAP)));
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
    const parts = v_flex().w_full().min_w(0).gap(ROW_GAP).pt(DISCLOSURE_GAP);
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
      const inset = usesPlate ? typedPlateInset(depth) : narrow ? headerInset(depth) : bodyInset(depth);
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
  if (data.terminal) return shellPanel(gpui, row, data, ctx);
}
