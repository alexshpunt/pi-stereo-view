import { plainHtml } from "./rpc-preview-tools.js";

const glyph = /(?:&(?:#x[\da-f]+|#\d+|[a-z][\da-z]+);|\p{Regional_Indicator}{1,2}|[^\p{M}\u200D])(?:[\p{M}\p{Emoji_Modifier}]*)(?:\u200D[^\p{M}\u200D][\p{M}\p{Emoji_Modifier}]*)*|./giu;
const blockTag = /^<\/?(?:p|br|div|li|ul|ol|pre|table|thead|tbody|tr|th|td|hr|blockquote)\b/i;
const space = /^[\t\n\f\r \u200b]/u;

/** @param {string} html @param {number} columns */
export function softWrapThoughtHtml(html, columns) {
  const parts = html.split(/(<[^>]*>|[\t\n\f\r \u200b]+)/u);
  /** @type {number[]} */
  const word = [];
  let preformatted = false;
  let priorWord = false;
  function flush() {
    if (!word.length) return;
    // Style tags neither delimit words nor make it safe to split a grapheme.
    const clusters = word.map(index => parts[index]).join("").match(glyph) ?? [];
    if (clusters.length > columns) {
      // TextView otherwise takes the first intra-word break that fits, even
      // if that leaves only a single letter after the preceding word.
      let cluster = 0;
      let split = 0;
      let start = 0;
      for (const index of word) {
        const part = parts[index];
        const end = start + part.length;
        let wrapped = start === 0 && priorWord ? "<br>" : "";
        let from = 0;
        while (cluster < clusters.length && split < end) {
          const to = split - start;
          if (split > 0) wrapped += part.slice(from, to) + "\u200b";
          from = to;
          split += clusters[cluster++].length;
        }
        parts[index] = wrapped + part.slice(from);
        start = end;
      }
    }
    word.length = 0;
    priorWord = true;
  }
  for (const [index, part] of parts.entries()) {
    if (!part) continue;
    if (part.startsWith("<")) {
      if (blockTag.test(part)) {
        flush();
        priorWord = false;
        if (/^<\/?pre\b/i.test(part)) preformatted = !part.startsWith("</");
      }
    } else if (!preformatted) {
      if (space.test(part)) flush();
      else word.push(index);
    }
  }
  flush();
  return parts.join("");
}

// Use a single native ellipsized line when three wrapped preview lines would
// only fit fragments of words. The disclosure still opens the full document.
const compactEntities = new Map([
  ["&amp;", "&"], ["&lt;", "<"], ["&gt;", ">"], ["&quot;", '"'], ["&apos;", "'"], ["&nbsp;", " "],
]);

/** @param {string} source @param {string | undefined} html */
export function compactThoughtText(source, html) {
  const text = html?.replace(/<\/?(?:p|br|div|li|pre|tr|hr|blockquote)(?:\s[^>]*)?\s*\/?>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, entity => {
      const lower = entity.toLowerCase();
      if (!lower.startsWith("&#")) return compactEntities.get(lower) ?? entity;
      const hex = lower.startsWith("&#x");
      const codePoint = Number.parseInt(lower.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
      return codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? String.fromCodePoint(codePoint) : entity;
    }) ?? source;
  return text.trim().replace(/\s+/g, " ");
}

/** Split the native single-line preview at a leading Markdown title.
 * Expanded thoughts keep the original inert Markdown, not this plain preview.
 * @param {string} source
 * @param {string | undefined} html
 */
export function thoughtPreviewParts(source, html) {
  const title = html?.match(/^\s*<p>\s*<strong>([\s\S]*?)<\/strong>/i);
  if (!title) return { title: "", tail: compactThoughtText(source, html) };
  const suffix = html.slice(title[0].length);
  const tail = compactThoughtText("", suffix);
  const spaceBeforeTail = tail && /^(?:\s|&nbsp;|<\/(?:p|div)>|<br\s*\/?>)/i.test(suffix);
  return { title: compactThoughtText("", title[1]), tail: spaceBeforeTail ? " " + tail : tail };
}

/** @typedef {ReturnType<typeof import("gpui-base").TextView.html>} ThoughtView */
/**
 * @typedef {Omit<ThoughtView, "unified_typography" | "static_code" | "inline_code_style"> & {
 *   unified_typography?(enabled: boolean): OpticalThoughtView,
 *   static_code(enabled: boolean, fontSize?: number): OpticalThoughtView,
 *   inline_code_style?(background: string, paddingEm: number, foreground: string, fontSize?: number): OpticalThoughtView,
 * }} OpticalThoughtView
 */

/**
 * @param {typeof import("gpui-base").TextView} TextView
 * @param {string} id
 * @param {string} source
 * @param {{ui: string, uiSize: number, monoSize: number, line: number, width: number, color: `#${string}`, html?: string, codeSurface?: string, codeColor?: `#${string}`}} options
 */
export function thoughtMarkdown(TextView, id, source, { ui, uiSize, monoSize, line, width, color, html, codeSurface, codeColor }) {
  // The broker removed links, images and raw HTML. An old broker, or a
  // document too large to send twice, gets the escaped literal text instead.
  const columns = Math.max(5, Math.floor(width / (uiSize * 0.85)));
  const key = `${id}/${ui}/${uiSize}/${monoSize}/${line}/${columns}`;
  const native = TextView.html(key, softWrapThoughtHtml(html ?? plainHtml(source.trim()), columns));
  const optical = /** @type {OpticalThoughtView} */ (native);
  const modern = typeof optical.unified_typography === "function"
    ? optical.unified_typography(true).static_code(true, monoSize)
    : undefined;
  const document = modern
    ? modern.inline_code_style?.(codeSurface ?? "#00000000", codeSurface ? 0.175 : 0, codeColor ?? color, monoSize) ?? modern
    : native.static_code(true);

  return document.selectable(false).scrollable(false)
    .font_family(ui).text_size(uiSize).line_height(`${line}px`).italic().text_color(color)
    .w_full().min_w(0).flex_none();
}
