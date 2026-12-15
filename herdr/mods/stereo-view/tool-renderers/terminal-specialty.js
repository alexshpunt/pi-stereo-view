import { plainAnsi } from "../ansi.js";
import { paintChatToolText } from "./chat-tool-block.js";
import { paintRole, textTypography } from "../rpc-typography.js";
import { stringWidth } from "../wrap.js";
import { fitWorkingDirectory } from "./working-directory.js";
import { boundedViewport } from "./bounded-viewport.js";
import { detailViewportSize } from "./detail-state.js";
import { DETAIL_DISCLOSURE_GAP } from "./detail-group.js";
import { describeToolDetails } from "./model.js";
import { SCROLL_PLATE_PAD } from "./scroll-layout.js";
import { paintDetailSection } from "./section-fold.js";
import { detailColors, terminalColors } from "./presentation.js";
import { LINE_RATIO, MONO_ADVANCE, PANEL_INSET, paintEmptyToolResult, paintResultDetailsSection,
  paintToolArguments, paintToolCopy } from "./render.js";
import { terminalRows } from "./terminal.js";
const ACTION_SIZE = 24;
// Match the first line's ink center, not the action box's taller line box.
const COMMAND_COPY_RISE = 3;
const OUTPUT_COPY_CLEARANCE = 3;
const SECTION_GAP = 16;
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
    .h(Math.max(ACTION_SIZE, (ctx.type ? ctx.codeRole.lineHeightDip : Math.ceil(mono * LINE_RATIO))))
    .child(div().id(id + "/cwd").flex_1().min_w(0).truncate().when(true, el => ctx.type
      ? paintRole(el, ctx.codeRole) : el.font_family(ctx.monoFamily ?? ctx.fontFamily).text_size(mono)).text_color(metadata).accessibility_label(full)
      .when(full !== value, el => el.tooltip(full)).child(value))
    .when(!!copy, el => el.child(copy));
}

function terminalBlock(gpui, name, row, ctx, group, opts, copy, command = false) {
  const { div, v_flex, AnsiRows, TextView } = gpui;
  const { inverseBackground: plate, role, foreground } = opts;
  if (ctx.chatWrap && AnsiRows) {
    const source = group.batches.flat().join("\n");
    const text = group.batches.flat().map(plainAnsi).join("\n");
    const metrics = ctx.chatTerminalMetrics?.(name);
    const available = Math.max(1, (metrics?.width ?? ctx.width) - 2 * PANEL_INSET);
    const cell = metrics?.cell ?? (role?.sizeDip ?? opts.fontSize) * MONO_ADVANCE;
    const rows = terminalRows(group, source, Math.max(1, Math.floor(available / cell)), true);
    const batches = [];
    let batch = [], chars = 0;
    for (const line of rows) {
      if (batch.length && (batch.length >= 512 || chars + line.length > 200_000)) {
        batches.push(batch); batch = []; chars = 0;
      }
      batch.push(line); chars += line.length;
    }
    if (batch.length) batches.push(batch);
    // Measure both the real plate and the configured mono font; re-wrap on resize or font change.
    const probe = div().id(name + "/cell-probe").absolute().left_0().top_0().opacity(0)
      .whitespace_nowrap().on_size_change(({ width }) => ctx.setChatTerminalMetric?.(name, "cell", width / 32));
    if (role) paintRole(probe, role);
    else probe.font_family(opts.fontFamily).text_size(opts.fontSize);
    probe.child("MMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMM");
    const content = div().id(name + "/chat-plate").relative().w_full().min_w(0).overflow_x_hidden()
      .px(PANEL_INSET).py(SCROLL_PLATE_PAD).rounded(RADIUS).bg(plate)
      .on_size_change(({ width }) => ctx.setChatTerminalMetric?.(name, "width", width))
      .child(probe).child(v_flex().w_full().min_w(0).children(batches.map(lines => AnsiRows(lines, opts))));
    return ctx.chatBlock ? ctx.chatBlock({ id: name, title: command ? "Command" : "Terminal output", text,
      copyField: ctx.requestTool?.nested ? undefined : command ? "command" : "result",
      ansi: { batches: group.batches, opts, columns: group.columns, cell }, content }) : content;
  }
  if (ctx.chatWrap) {
    const text = group.batches.flat().map(plainAnsi).join("\n");
    return paintChatToolText(gpui, ctx, { id: name, title: command ? "Command" : "Terminal output", text,
      copyField: ctx.requestTool?.nested ? undefined : command ? "command" : "result", foreground, surface: plate, role });
  }
  const fontSize = role?.sizeDip ?? opts.fontSize;
  const lineHeight = role?.lineHeightDip ?? opts.lineHeight;
  const content = AnsiRows
    ? v_flex().children(group.batches.map(lines => AnsiRows(lines, opts)))
    : TextView.html(name + "/text", ctx.plainHtml(group.plain.join("\n")))
      .selectable(true).scrollable(false).when(true, el => role ? textTypography(el, { body: role })
        : el.font_family(opts.fontFamily).text_size(fontSize).line_height(lineHeight + "px")).text_color(foreground);
  const contentHeight = Math.max(lineHeight, group.plain.length * lineHeight);
  const size = {
    width: Math.max(1, ctx.width - 2 * PANEL_INSET), trailing: copy ? ctx.copyEnd + ACTION_SIZE - PANEL_INSET : 0,
    intrinsic: !!AnsiRows,
    contentWidth: Math.ceil(group.columns * fontSize * MONO_ADVANCE), contentHeight, lineHeight,
  };
  const surface = div().id(name + "/plate").relative().w_full().min_w(0).px(PANEL_INSET).pt(SCROLL_PLATE_PAD)
    .rounded(RADIUS).bg(plate)
    .child(boundedViewport(gpui, name, row.id, ctx, size, plate, content));
  if (copy) {
    const { height, min, max } = ctx.detailState?.viewport(name, contentHeight, lineHeight)
      ?? detailViewportSize(contentHeight, lineHeight);
    const offset = command ? -COMMAND_COPY_RISE : Math.max(-COMMAND_COPY_RISE,
      height - ACTION_SIZE - (ctx.detailState && max > min ? OUTPUT_COPY_CLEARANCE : 0));
    // Keep Copy in its existing column without moving the shared grip corner.
    surface.child(div().absolute().right(ctx.copyEnd).top(SCROLL_PLATE_PAD + offset).child(copy));
  }
  return surface;
}

export function shellPanel(gpui, row, data, ctx) {
  const { div, v_flex } = gpui;
  const term = data.terminal;
  const id = "rpc-terminal-" + row.id;
  const mono = ctx.monoSize ?? ctx.codeSize ?? ctx.fontSize;
  const lineHeight = (ctx.type ? ctx.codeRole.lineHeightDip : Math.ceil(mono * LINE_RATIO));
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
  const font = { fontFamily: ctx.monoFamily ?? ctx.fontFamily, fontSize: mono, lineHeight,
    ...(ctx.type ? { role: ctx.codeRole, boldWeight: ctx.boldWeight } : {}) };
  const opts = { foreground, inverseBackground: plate, palette, ...font, clipRows: true };
  const theme = { ...ctx.theme, background: plate, surface: plate, foreground, hover, accent, danger };
  const terminalCopy = { theme, surface: plate, pressed };
  const copy = (field, label, appearance) => {
    const button = paintToolCopy(gpui, row, {
      ...ctx, copyField: field, copyLabel: label, copyAppearance: appearance,
    });
    return ctx.copyAction ? button : button?.tab_stop(true).tooltip(label);
  };
  const body = v_flex().w_full().min_w(0).gap(SECTION_GAP);
  const extra = data.args && describeToolDetails(row.name, { args: data.args }).arguments;
  const singleArgument = Number(!!term.cwd) + Number(!!slot.prompt) + (extra?.length ?? 0) === 1;
  const argumentField = ctx.fieldBlock && singleArgument && (term.cwd
    ? { id: `${id}/cwd`, title: "Working directory", text: term.cwd, field: "cwd" }
    : slot.prompt ? { id: `${id}/command`, title: "Command", text: term.command ?? "", field: "command" } : undefined);
  const hasOutput = slot.output && !(slot.output.plain.length === 1 && slot.output.plain[0] === "");
  const resultField = ctx.fieldBlock && hasOutput && { id: `${id}/result`, title: "Terminal output", text: term.output ?? "", field: "result" };
  const field = (name, title, text, content, sectionField) => ctx.fieldBlock && !sectionField
    ? ctx.fieldBlock({ id: `${id}/${name}`, title, text: text ?? "", content, field: name,
      surface: name === "cwd" ? ctx.toolSurface ?? ctx.theme.surface : plate }, ctx, row) : content;
  const fieldCtx = ctx.fieldBlock ? { ...ctx, chatBlock: undefined } : ctx;
  if (term.cwd || slot.prompt || data.args) body.child(paintDetailSection(gpui, row, ctx, "arguments", "Arguments", true, () => {
    const args = v_flex().w_full().min_w(0).gap(DETAIL_DISCLOSURE_GAP);
    if (term.cwd) args.child(field("cwd", "Working directory", term.cwd,
      cwdRow(gpui, id, term, ctx.fieldBlock ? null : copy("cwd", "Copy working directory"), ctx, mono), argumentField));
    if (slot.prompt) args.child(field("command", "Command", term.command,
      terminalBlock(gpui, id + "/command", row, fieldCtx, slot.prompt, opts,
        ctx.fieldBlock ? null : copy("command", "Copy command", terminalCopy), true), argumentField));
    if (extra?.length) args.child(paintToolArguments(gpui, row, extra, ctx, ctx.plainHtml));
    return args;
  }, { field: argumentField }));
  if (slot.output || data.hasResult) body.child(paintDetailSection(gpui, row, ctx, "result", "Result", true, () => {
    if (!hasOutput) return paintEmptyToolResult(gpui, ctx);
    return field("result", "Terminal output", term.output,
      terminalBlock(gpui, id + "/output", row, fieldCtx, slot.output, opts,
        ctx.fieldBlock || term.output === undefined ? null : copy("result", "Copy terminal output", terminalCopy)), resultField);
  }, { field: resultField }));
  if (data.details != null) body.child(paintResultDetailsSection(gpui, row, ctx,
    { kind: "json", text: JSON.stringify(data.details, null, 2) }));
  if (term.truncated) body.child(div().w_full().min_w(0).whitespace_normal().when(true, el => ctx.metaRole
    ? paintRole(el, ctx.metaRole) : el.font_family(ctx.fontFamily).text_size(ctx.fontSize)).text_color(detailColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface).metadata)
    .child("Some output was omitted from the preview."));
  return body;
}
