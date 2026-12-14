import { SummaryFit } from "./rpc-summary-fit.js";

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

/** Render the revealed text with the containing column's typography and muted ink.
 * TextView is injected by the caller so this module remains usable by either host.
 * @param {{html: Function}} TextView
 * @param {{id: string, clock: string, text: string}} row
 * @param {{muted: string, textRole: Function}} style
 */
export function renderChatReasoning(TextView, row, { muted, textRole }) {
  const view = TextView.html(`chat-reasoning-${row.id}`, reasoningHtml(row.clock, row.text))
    .selectable(false).scrollable(false).text_color(muted).w_full().min_w(0).flex_none();
  return textRole(view);
}
