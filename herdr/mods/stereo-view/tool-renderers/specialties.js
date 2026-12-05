import { stringWidth } from "../wrap.js";
import { ToolDetailsCache } from "./cache.js";
import { collectToolCopy } from "./copy.js";
import { detectText } from "./model.js";
import { detailColors } from "./presentation.js";
import { paintToolCopy, paintToolDetails } from "./render.js";
import { terminalRows } from "./terminal.js";

const RADIUS = 6;
const TARGET = 24;
const INSET = 8;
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
  return marker + "javascript\n" + code + "\n" + marker;
}

function maxColumns(lines) {
  let max = 1;
  for (const text of lines) max = Math.max(max, stringWidth(text));
  return max;
}

function boundedPanel(gpui, name, ctx, width, contentHeight, surface, content) {
  const { div, Scrollbar } = gpui;
  const height = Math.min(PANEL_HEIGHT, contentHeight);
  const x = width > ctx.width;
  const y = contentHeight > height;
  const viewport = div().id(name).w_full().h(height)
    .when(x || y, el => Scrollbar ? el.overflow_scroll() : el.overflow_scrollbar().mode("hover"))
    .child(div().min_w(Math.max(1, width)).min_h(contentHeight).w_full().flex_none().px(INSET).child(content));
  return div().relative().w_full().min_w(0).h(height).rounded(RADIUS).bg(surface).overflow_hidden()
    .child(viewport)
    .when(!!Scrollbar && (x || y), el => el.child(Scrollbar.new(name).absolute().inset_0().viewport_from_layout().mode("hover")));
}

function note(gpui, ctx, value, tint) {
  const colors = detailColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface);
  return gpui.div().w_full().min_w(0).whitespace_normal().font_family(ctx.fontFamily)
    .text_size(ctx.fontSize).text_color(tint ?? colors.metadata).child(value);
}

function disclosure(gpui, id, label, open, onClick, ctx, options = {}) {
  const { Button, div, h_flex, svg } = gpui;
  const { theme: t, fontFamily, fontSize } = ctx;
  const colors = detailColors(t, ctx.toolSurface ?? t.surface);
  const tint = options.tint ?? colors.metadata;
  return Button.new(id).flex_1().min_w(0).min_h(TARGET).justify_start().rounded(RADIUS)
    .cursor_pointer().accessibility_label(`${open ? "Collapse" : "Expand"} ${label}${options.hint ? " — " + options.hint : ""}`)
    .hover(el => el.bg(t.hover).text_color(t.foreground))
    .active(el => el.bg(t.hover).text_color(colors.iconPressed))
    .focus(el => el.border_2().border_color(t.accent))
    .on_click(onClick).child(h_flex().w_full().min_w(0).items_center().gap(6).px(4)
      .child(svg(`mods/stereo-view/icons/rpc-tool-${open ? "less" : "more"}.svg`).size(8).flex_none().text_color(colors.metadata))
      .child(div().min_w(0).flex_none().max_w(Math.max(30, ctx.width - 30)).truncate().font_family(fontFamily).text_size(fontSize).text_color(tint).child(label))
      .when(!!options.hint, el => el.child(div().flex_1().min_w(0).truncate().font_family(fontFamily).text_size(fontSize)
        .text_color(colors.metadata).child(options.hint))));
}

function toggle(folds, key, open, ctx) {
  if (!open) ctx.revealToolSection?.();
  folds.set(key, !open);
  ctx.wake();
}

function millis(value) {
  return value >= 1000 ? (value / 1000).toFixed(1) + " s" : Math.round(value) + " ms";
}

function codeViewport(gpui, id, source, ctx) {
  const mono = ctx.codeSize ?? ctx.fontSize;
  const panel = detailColors(ctx.theme, ctx.toolSurface ?? ctx.theme.surface).panel;
  const lines = source.split("\n");
  const width = Math.ceil(maxColumns(lines) * mono * .62 + INSET * 2);
  // A static fence keeps highlighting and selection native; the parent owns both axes.
  const text = gpui.TextView.markdown(id + "/code", sourceFence(source)).raw_html(false).static_code(true, mono)
    .font_family(ctx.monoFamily ?? ctx.fontFamily).text_size(mono).text_color(ctx.theme.foreground)
    .selectable(true).scrollable(false).cursor_text().w_full().min_w(0).mt(-14);
  const contentHeight = Math.max(32, Math.ceil(lines.length * mono * 1.6) + INSET * 2);
  return boundedPanel(gpui, id + "/viewport", ctx, width, contentHeight, panel, gpui.div().py(INSET).child(text));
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

function shellPanel(gpui, row, data, ctx) {
  const { div, h_flex, v_flex, AnsiRows, TextView } = gpui;
  const term = data.terminal;
  const id = "rpc-terminal-" + row.id;
  const mono = ctx.codeSize ?? ctx.fontSize;
  const lineHeight = Math.ceil(mono * 1.45);
  let slot = terminalText.get(term);
  if (!slot) {
    const prompt = term.command === undefined ? "" : `\x1b[36m${term.prompt}\x1b[0m ${term.command}`;
    const input = [prompt, term.output, term.error && term.error !== term.output ? term.error : undefined].filter(Boolean).join("\n");
    const rows = terminalRows(term, input, Infinity, true);
    const plain = rows.map(line => line.replace(/\x1b\[[\d;]*m/g, ""));
    // Each native AnsiRows component has a separate row and byte budget.
    const batches = [];
    let batch = [], chars = 0;
    for (const value of rows) {
      if (batch.length && (batch.length >= 512 || chars + value.length > 200_000)) {
        batches.push(batch); batch = []; chars = 0;
      }
      batch.push(value); chars += value.length;
    }
    if (batch.length) batches.push(batch);
    terminalText.set(term, slot = { plain, batches, columns: maxColumns(plain) });
  }
  const opts = { foreground: TERMINAL_INK, inverseBackground: TERMINAL_BG, palette: ANSI,
    fontFamily: ctx.monoFamily ?? ctx.fontFamily, fontSize: mono, lineHeight };
  const copy = (field, label, available) => available ? paintToolCopy(gpui, row, {
    ...ctx, copyField: field, copyLabel: label,
  }) : null;
  const meta = [term.target && ["Machine", term.target], term.cwd && ["Directory", term.cwd],
    term.exitCode !== undefined && ["Exit", String(term.exitCode)],
    term.elapsedMs !== undefined && ["Duration", millis(term.elapsedMs)]].filter(Boolean);
  if (["running", "stopping", "stopped", "lost", "cancelled"].includes(term.status)) meta.push(["Status", term.status]);
  const surface = boundedPanel(gpui, id, ctx, Math.ceil(slot.columns * mono * .62) + INSET * 2,
    Math.max(34, slot.plain.length * lineHeight + INSET * 2), TERMINAL_BG,
    div().py(INSET).children(AnsiRows ? slot.batches.map(lines => AnsiRows(lines, opts)) :
      [TextView.html(id + "/text", ctx.plainHtml(slot.plain.join("\n"))).selectable(true).scrollable(false)
        .font_family(opts.fontFamily).text_size(mono).text_color(TERMINAL_INK)]));
  const title = h_flex().w_full().min_w(0).items_center()
    .child(div().flex_1().min_w(0).truncate().font_family(ctx.fontFamily).text_size(ctx.fontSize).child(term.shell));
  const commandCopy = copy("command", "Copy command", term.command !== undefined);
  const outputCopy = copy("result", "Copy terminal output", term.output !== undefined);
  if (commandCopy) title.child(commandCopy);
  if (outputCopy) title.child(outputCopy);
  const body = v_flex().w_full().min_w(0).gap(4).child(title);
  if (meta.length) {
    const label = ([name, value]) => name + " " + value;
    if (ctx.width < 230) body.children(meta.map(item => note(gpui, ctx, label(item))));
    else body.child(note(gpui, ctx, meta.map(label).join("  ·  ")));
  }
  body.child(surface);
  if (term.truncated) body.child(note(gpui, ctx, "Some output was omitted from the preview."));
  return body;
}

const PART_LABELS = { text: "Text", console: "Console output", error: "Script error", image: "Image" };
const CHILD_STATUS = { running: "Running", failed: "Failed", "no-result": "No result" };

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
      ? codeViewport(gpui, id, source.text, ctx) : note(gpui, ctx, source.error ?? "Script source unavailable."));
  }

  const nested = data.nested;
  if (nested?.calls.length) {
    const visible = new Set([""]);
    const column = v_flex().w_full().min_w(0).gap(2);
    for (const child of nested.calls) {
      if (!visible.has(child.parent)) continue;
      const key = "child/" + child.id;
      const open = state.folds.get(key) ?? Boolean(child.count && child.status === "running");
      const inset = Math.min(child.depth, ctx.width >= 240 ? 5 : 2) * 8;
      const childCtx = { ...scopedControls(ctx, row.id, key), width: Math.max(1, ctx.width - inset),
        requestTool: { id: ctx.requestTool.id, nested: child.id } };
      const label = child.name + (child.count ? ` ×${child.count}` : "");
      const status = CHILD_STATUS[child.status];
      const hint = [status, child.durationMs !== undefined ? millis(child.durationMs) : undefined, child.hint].filter(Boolean).join(" · ");
      const tint = child.status === "failed" ? ctx.theme.danger ?? ctx.theme.error : undefined;
      column.child(div().w_full().min_w(0).pl(inset).child(disclosure(gpui, id + "/" + key, label, open,
        () => {
          if (!open && !child.count && client && !state.children.has(child.id)) {
            const oldest = state.children.keys().next().value;
            if (state.children.size >= state.children.limit) {
              state.children.delete(oldest);
              state.folds.delete("child/" + oldest);
            }
          }
          toggle(state.folds, key, open, ctx);
        }, childCtx, { hint, tint })));
      if (!open) continue;
      visible.add(child.id);
      if (child.count) continue;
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
      if (!slot?.data) {
        column.child(div().pl(inset + 8).child(note(gpui, ctx, "Loading call…")));
        continue;
      }
      const childRow = { ...child, id: row.id + "/child/" + child.id };
      const content = v_flex().w_full().min_w(0).pl(inset + 8).gap(4);
      const childData = slot.data;
      if (childData.originalCopy && !childData.terminal && !childData.codemode) {
        const button = paintToolCopy(gpui, childRow, childCtx);
        if (button) content.child(h_flex().w_full().justify_end().child(button));
      }
      content.child(renderChild(gpui, childRow, childData, { ...childCtx, width: Math.max(1, childCtx.width - 8) }));
      column.child(content);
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
    if (!data.parts.length) body.child(note(gpui, ctx, data.hasResult ? "No output." : "No result recorded."));
    for (const [index, part] of data.parts.entries()) {
      const key = "part/" + index;
      const open = state.folds.get(key) ?? false;
      const label = PART_LABELS[part.kind] ?? "Output";
      body.child(header(key, label, open));
      if (!open) continue;
      const block = part.kind === "image" ? { kind: "image", bitmap: part.bitmap }
        : part.kind === "text" ? detectText(part.text ?? "") : { kind: "plain", text: part.text };
      body.child(paintToolDetails(gpui, { ...row, id: id + "/" + key },
        { unfolded: part.unfolded ??= new Set(), model: { arguments: [block], output: [] } },
        scopedControls(ctx, row.id, key), ctx.plainHtml));
    }
    if (data.truncated) body.child(note(gpui, ctx, "Preview shortened. Copy includes the full result."));
  }
  return body;
}

export function paintSpecializedTool(gpui, row, data, ctx, renderChild) {
  if (data.codemode) return scriptPanel(gpui, row, data, ctx, renderChild);
  if (data.terminal) return shellPanel(gpui, row, data, ctx);
}
