import { Marked } from "marked";

const MAX_SOURCE_BYTES = 96 * 1024;
const MAX_HTML_BYTES = 128 * 1024;
const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
const escapeText = (text: string): string => text.replace(/[&<>]/g, character => entities[character]!);

// Thinking is display-only, not a document with privileges to open links,
// load assets, run custom blocks, or enlarge headings beyond the UI type size.
const markdown = new Marked({
  breaks: true,
  renderer: {
    html({ text }) { return escapeText(text); },
    link({ tokens }) { return this.parser.parseInline(tokens); },
    image({ text }) { return escapeText(text); },
    checkbox({ checked }) { return checked ? "[✓] " : "[ ] "; },
    heading({ tokens }) { return `<p><strong>${this.parser.parseInline(tokens)}</strong></p>\n`; },
    code({ text }) { return `<pre><code>${escapeText(text)}</code></pre>\n`; },
  },
});

/** Prepare inert display HTML; callers retain the original thought separately. */
export function inertThoughtHtml(source: string): string | undefined {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return undefined;
  try {
    const html = markdown.parse(source, { async: false });
    return Buffer.byteLength(html) <= MAX_HTML_BYTES ? html : undefined;
  } catch {
    // An unusually deep/malformed document can still be displayed as plain text.
    return undefined;
  }
}
