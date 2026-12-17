import { SummaryFit } from "./rpc-summary-fit.js";
import { inertMarkdown } from "./tool-renderers/presentation.js";
import { softWrapThoughtHtml } from "./rpc-thought-markdown.js";

// A small fixed rate finishes even a one-character backlog; the proportional
// term catches up smoothly when a large streaming chunk arrives.
const MIN_GRAPHEMES_PER_SECOND = 24;
const BACKLOG_RATE = 4;

/** A frame-driven reveal for one reasoning row. Pass saved text to start fully
 * revealed; for a live row start empty. Call setTarget with the complete latest
 * source and advance with elapsed seconds. While pending, schedule another
 * frame; when hidden, stop advancing instead of accumulating elapsed time.
 */
export class ReasoningGlide {
  /** @param {string} [initial] */
  constructor(initial = "") {
    this.segments = new SummaryFit(initial).segments;
    this.position = this.segments.length;
  }

  /** Replace the complete buffered source, retaining only an unchanged visible prefix.
   * @param {string} target
   */
  setTarget(target) {
    const next = new SummaryFit(target).segments;
    let common = 0;
    const visible = Math.floor(this.position);
    while (common < visible && common < next.length && this.segments[common] === next[common]) common++;
    if (common < visible) this.position = common;
    this.segments = next;
    this.position = Math.min(this.position, next.length);
  }

  /** Advance by elapsed seconds and return the visible text and whether another frame is needed.
   * @param {number} elapsed
   */
  advance(elapsed) {
    const backlog = this.segments.length - this.position;
    if (backlog > 0 && Number.isFinite(elapsed) && elapsed > 0) {
      const shift = (backlog + MIN_GRAPHEMES_PER_SECOND / BACKLOG_RATE) * (1 - Math.exp(-BACKLOG_RATE * elapsed));
      this.position = Math.min(this.segments.length, this.position + shift);
    }
    const count = Math.floor(this.position);
    return { text: this.segments.slice(0, count).join(""), pending: count < this.segments.length };
  }
}

/** Plain inert HTML: one paragraph lets continuation lines start under the clock.
 * @param {string} clock
 * @param {string} text
 */
export function reasoningHtml(clock, text) {
  const escape = value => value.replace(/[&<>\r\n]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\n": "<br>", "\r": "" })[char]);
  const prefix = clock ? `${escape(clock)} · ` : "";
  return `<p>${prefix}<em>${escape(text)}</em></p>`;
}

// Reveal text from the broker's inert Markdown HTML without exposing delimiters.
// Tags are kept balanced so lists and emphasis remain valid at every frame.
function revealThought(html, fraction) {
  const tokens = html.match(/<[^>]*>|&(?:#x[\da-f]+|#\d+|[a-z][\da-z]+);|[^<&]+|[<&]/giu) ?? [];
  const total = tokens.reduce((count, token) => count + (token.startsWith("<") ? 0 : token.startsWith("&") ? 1 : Array.from(token).length), 0);
  let left = Math.ceil(total * Math.min(1, Math.max(0, fraction)));
  const stack = [];
  let result = "";
  for (const token of tokens) {
    if (token.startsWith("<")) {
      const tag = /^<\/?([a-z][\w-]*)\b/i.exec(token)?.[1]?.toLowerCase();
      if (!tag) continue;
      if (token.startsWith("</")) { if (stack.at(-1) === tag) { stack.pop(); result += token; } }
      else if (left > 0) {
        result += token;
        if (!/^(?:br|hr|img|input)$/i.test(tag) && !token.endsWith("/>")) stack.push(tag);
      }
    } else if (left > 0) {
      const chars = token.startsWith("&") ? [token] : Array.from(token);
      const fragment = chars.slice(0, left).join("");
      const leading = /^\s*/u.exec(fragment)?.[0] ?? "";
      const trailing = /\s*$/u.exec(fragment)?.[0] ?? "";
      const content = fragment.slice(leading.length, fragment.length - trailing.length);
      result += leading + (content ? `<em>${content}</em>` : "") + (content ? trailing : "");
      left -= chars.length;
    }
  }
  return result + stack.reverse().map(tag => `</${tag}>`).join("");
}

/** Render the revealed inert Markdown with the containing column's typography.
 * @param {{html: Function, markdown: Function}} TextView
 * @param {{id: string, clock: string, text: string, source: string, html?: string}} row
 * @param {{muted: string, textRole: Function, width: number, size: number, codeSurface: string}} style
 */
export function renderChatReasoning(TextView, row, { muted, textRole, width, size, codeSurface }) {
  const prefix = row.clock ? `${row.clock} · ` : "";
  const id = `chat-reasoning-${row.id}`;
  let view;
  if (row.html) {
    const fraction = row.source.length ? row.text.length / row.source.length : 1;
    const html = revealThought(row.html, fraction);
    const prefixed = /^\s*<p>/.test(html) ? html.replace(/<p>/, `<p>${prefix}`) : `<p>${prefix}</p>${html}`;
    view = TextView.html(id, softWrapThoughtHtml(prefixed, Math.max(5, Math.floor(width / (size * 0.85)))));
  } else {
    view = TextView.markdown(id, prefix + inertMarkdown(row.text)).raw_html(false).italic();
  }
  view = view.static_code(true).inline_code_style(codeSurface, 0.175, muted)
    .selectable(false).scrollable(false).text_color(muted).w_full().min_w(0).flex_none();
  return textRole(view);
}
