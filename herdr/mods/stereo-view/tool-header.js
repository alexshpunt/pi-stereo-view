// Width-dependent compact tool header shared by the terminal and the GUI. Adapters keep each renderer's
// text measurement and wrapping primitives separate from the common visibility and placement decisions.
import { stringWidth, wrapRows } from "./wrap.js";

/** Use Pi's premeasured non-ASCII graphemes without requiring Intl in the mod runtime. */
function textTools(glyphs) {
  const known = (glyphs ?? []).slice().sort((a, b) => b[0].length - a[0].length);
  const starts = new Set(known.map(([glyph]) => glyph.charCodeAt(0)));
  const segments = function* (text) {
    for (let i = 0; i < text.length;) {
      let found;
      if (starts.has(text.charCodeAt(i))) found = known.find(([glyph]) => text.startsWith(glyph, i));
      const part = found?.[0] ?? String.fromCodePoint(text.codePointAt(i));
      yield [part, found?.[1] ?? stringWidth(part)];
      i += part.length;
    }
  };
  const measure = text => { let width = 0; for (const [, cells] of segments(text)) width += cells; return width; };
  const clip = (text, width) => {
    if (measure(text) <= width) return text;
    if (width <= 0) return "";
    let value = "", used = 0;
    for (const [part, cells] of segments(text)) { if (used + cells > width - 1) break; value += part; used += cells; }
    return value + "…";
  };
  return { measure, clip };
}

/**
 * @param {{name?: string, description?: string, count?: number, expanded?: boolean, alignControl?: boolean, images?: number, clock?: string, duration?: string, usage?: string}} state
 * @param {number} width
 * @param {(text: string) => number} [measure]
 * @param {(text: string, cols: number) => string[]} [wrap]
 * @param {(text: string, width: number, ellipsis: string) => string} [clip]
 */
export function toolHeaderLayout(state, width, measure, wrap = wrapRows, clip) {
  const tools = textTools(state.glyphs);
  measure ??= tools.measure;
  clip ??= tools.clip;
  width = Math.max(0, Math.floor(width));
  const name = state.name ?? "", count = state.count, duration = state.duration ?? "", usage = state.usage ?? "";
  const control = typeof state.expanded === "boolean" ? (state.expanded ? "▾ " : "▸ ") : state.alignControl ? "  " : "";
  const title = `● ${control}${name}${count ? ` ×${count}` : ""}`;
  const images = state.images ?? 0;
  const attachment = images ? ` (${images} ${images === 1 ? "image" : "images"})` : "";
  const clock = state.clock && width >= measure(state.clock) + 8 ? state.clock : "";
  const available = Math.max(0, width - 1 - (clock ? measure(clock) + 1 : 0));
  const inline = !!duration && measure(title + attachment) + duration.length + 2 <= available;
  const description = count ? "" : state.description ?? "";
  const text = title + (inline ? " " + duration : "") + attachment + (description ? " " + description : "");
  const notes = !inline && duration ? (usage ? duration + " · " + usage : duration) : usage;
  const noteLines = notes && width >= 2 ? wrap(notes, width - 1).map(line => " " + line) : [];
  const first = (width > 0 ? " " : "") + (clock ? clock + " " : "") + clip(text, available, "…");
  return { lines: [first, ...noteLines], noteLines, title, control, attachment, description, clock, available, inline };
}
/** Layout a projected header at the pane's cell width, including the native nesting guides. */
export function projectedToolHeader(item, cols) {
  const m = item.m ?? {};
  const prefix = " │".repeat(Math.max(0, Math.floor(Number(m.depth) || 0))).slice(0, cols);
  const plan = toolHeaderLayout({ ...m, usage: m.toolUsage }, Math.max(0, cols - prefix.length));
  return { ...plan, prefix, lines: plan.lines.map(line => prefix + line) };
}
