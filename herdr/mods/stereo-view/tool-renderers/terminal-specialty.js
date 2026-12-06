import { stringWidth } from "../wrap.js";
import { fitWorkingDirectory } from "./working-directory.js";
import { SCROLL_PLATE_TOP, SCROLL_RAIL_LANE, SCROLL_SIDE_LANE } from "./scroll-layout.js";
import { detailColors, terminalColors } from "./presentation.js";
import { LINE_RATIO, MONO_ADVANCE, PANEL_INSET, paintToolCopy } from "./render.js";
import { terminalRows } from "./terminal.js";

const PANEL_HEIGHT = 248;
const ACTION_SIZE = 24;
// Match the first line's ink center, not the action box's taller line box.
const COMMAND_COPY_RISE = 3;
const PROMPT_GAP = 7;
const RADIUS = 6;
const terminalText = new WeakMap();
const sgr = /\x1b\[[\d;]*m/g;

function terminalContent(term, value, output = false) {
  if (value === undefined) return null;
  const parsed = terminalRows(term, value, Infinity, true);
  // A line terminator ends the last row; only additional newlines are blank rows.
  const rows = output && parsed.length > 1 && parsed.at(-1) === "" ? parsed.slice(0, -1) : parsed;
  const plain = rows.map(line => line.replace(sgr, ""));
  // Each native AnsiRows component has a separate row and byte budget.
  const batches = [];
  let batch = [], chars = 0, columns = 1;
  for (const [index, row] of rows.entries()) {
    if (batch.length && (batch.length >= 512 || chars + row.length > 200_000)) {
      batches.push(batch); batch = []; chars = 0;
    }
    columns = Math.max(columns, stringWidth(plain[index]));
    batch.push(row); chars += row.length;
  }
  if (batch.length) batches.push(batch);
  return { plain, batches, columns };
}

function displayPrompt({ command, prompt }) {
  if (command === undefined) return;
  const indent = " ".repeat(stringWidth(prompt) + 1);
  // Preserve the prompt alignment in the display without changing copied text.
  return "\x1b[36m" + prompt + "\x1b[0m " + command.replace(/\r\n?|\n/g, "\n" + indent);
}

function cwdRow(gpui, id, term, copy, ctx, mono) {
  const { div, h_flex } = gpui;
  const prefix = "cwd: ";
  const path = term.cwd;
  const target = term.target ?? "";
  const full = prefix + (target ? target + " " : "") + path;
  const end = copy ? ctx.copyEnd : PANEL_INSET;
  const room = ctx.width - PANEL_INSET - end - (copy ? ACTION_SIZE + 4 : 0);
  const cells = Math.max(0, Math.floor(room / (mono * MONO_ADVANCE)) - prefix.length);
  const value = prefix + fitWorkingDirectory(path, target, cells);
  const { metadata } = detailColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface);
  return h_flex().w_full().min_w(0).pl(PANEL_INSET).pr(end).gap(4).items_center()
    .h(Math.max(ACTION_SIZE, Math.ceil(mono * LINE_RATIO)))
    .child(div().id(id + "/cwd").flex_1().min_w(0).truncate().text_size(mono)
      .font_family(ctx.monoFamily ?? ctx.fontFamily).text_color(metadata).accessibility_label(full)
      .when(full !== value, el => el.tooltip(full)).child(value))
    .when(!!copy, el => el.child(copy));
}

export function shellPanel(gpui, row, data, ctx, boundedViewport) {
  const { div, h_flex, v_flex, AnsiRows, TextView } = gpui;
  const term = data.terminal;
  const id = "rpc-terminal-" + row.id;
  const mono = ctx.monoSize ?? ctx.codeSize ?? ctx.fontSize;
  const lineHeight = Math.ceil(mono * LINE_RATIO);
  let slot = terminalText.get(term);
  if (!slot) {
    const output = term.error && term.error !== term.output
      ? [term.output, term.error].filter(Boolean).join("\n") : term.output;
    terminalText.set(term, slot = {
      prompt: terminalContent(term, displayPrompt(term)), output: terminalContent(term, output, true),
    });
  }
  const { surface: plate, foreground, palette, hover, pressed, accent, danger } =
    terminalColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface);
  const opts = { foreground, inverseBackground: plate, palette,
    fontFamily: ctx.monoFamily ?? ctx.fontFamily, fontSize: mono, lineHeight };
  const theme = { ...ctx.theme, background: plate, surface: plate, foreground, hover, accent, danger };
  const terminalCopy = { theme, surface: plate, pressed };
  const copy = (field, label, available, appearance) => {
    if (!available) return null;
    const button = paintToolCopy(gpui, row, {
      ...ctx, copyField: field, copyLabel: label, copyAppearance: appearance,
    });
    return ctx.copyAction ? button : button?.tab_stop(true).tooltip(label);
  };
  const commandCopy = copy("command", "Copy command", term.command !== undefined, terminalCopy);
  const outputCopy = copy("result", "Copy terminal output", term.output !== undefined, terminalCopy);
  const cwdCopy = copy("cwd", "Copy working directory", !!term.cwd);
  const hasLane = !!(commandCopy || outputCopy);
  const end = hasLane ? ctx.copyEnd : PANEL_INSET;
  const between = slot.prompt && slot.output ? PROMPT_GAP : 0;
  const groups = [slot.prompt, slot.output].filter(Boolean);
  const content = v_flex().min_w(0).gap(between);
  for (const [index, group] of groups.entries()) {
    if (AnsiRows) {
      content.child(v_flex().children(group.batches.map(lines => AnsiRows(lines, opts))));
    } else {
      content.child(TextView.html(id + "/" + index + "/text", ctx.plainHtml(group.plain.join("\n")))
        .selectable(true).scrollable(false).font_family(opts.fontFamily).text_size(mono)
        .line_height(lineHeight + "px").text_color(foreground));
    }
  }
  const contentHeight = groups.reduce((height, group) => height + group.plain.length * lineHeight, between);
  const contentWidth = Math.ceil(Math.max(1, ...groups.map(group => group.columns)) * mono * MONO_ADVANCE);
  const height = Math.min(PANEL_HEIGHT - SCROLL_PLATE_TOP - SCROLL_RAIL_LANE,
    Math.max(lineHeight, contentHeight, (Number(!!commandCopy) + Number(!!outputCopy)) * ACTION_SIZE));
  const size = { width: Math.max(1, ctx.width - PANEL_INSET - end - SCROLL_SIDE_LANE - (hasLane ? ACTION_SIZE : 0)),
    height, intrinsic: !!AnsiRows, contentWidth, contentHeight };
  const viewport = boundedViewport(gpui, id + "/viewport", row.id, ctx, size, plate, content);
  const surface = h_flex().id(id + "/plate").w_full().min_w(0).items_start().pl(PANEL_INSET).pr(end).pt(SCROLL_PLATE_TOP).rounded(RADIUS).bg(plate)
    .child(div().flex_1().min_w(0).child(viewport));
  // The text box, scrollbar rails and hit targets occupy disjoint rectangles.
  if (hasLane) surface.child(div().relative().flex_none().w(ACTION_SIZE).h(height)
    .when(!!commandCopy, el => el.child(div().absolute().top(-COMMAND_COPY_RISE).right_0().child(commandCopy)))
    .when(!!outputCopy, el => el.child(div().absolute().bottom_0().right_0().child(outputCopy))));
  return v_flex().w_full().min_w(0).gap(4)
    .when(!!term.cwd, el => el.child(cwdRow(gpui, id, term, cwdCopy, ctx, mono))).child(surface)
    .when(!!term.truncated, el => el.child(div().w_full().min_w(0).whitespace_normal().font_family(ctx.fontFamily)
      .text_size(ctx.fontSize).text_color(detailColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface).metadata)
      .child("Some output was omitted from the preview.")));
}
