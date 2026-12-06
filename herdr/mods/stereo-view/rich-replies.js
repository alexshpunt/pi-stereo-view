// Fetch raw replies only for the existing viewport buffer. Keep the last complete
// result on screen while the next streamed revision is in flight.
const FETCH_LIMIT = 4;
const REPLY_FONT = "Arial";
export const LIVE_PAGE_FONT_STYLE = `<style>@layer { :where(html) { font-family: ${REPLY_FONT}, system-ui, sans-serif; } }</style>`;

export class RichReplies {
  constructor(view, notify, livePages = false) {
    this.livePages = livePages;
    this.view = view;
    this.notify = notify;
    this.entries = new Map();
    this.pending = 0;
  }

  get(id) { return this.entries.get(id)?.reply; }

  reset() {
    let heightsChanged = false;
    for (const id of this.entries.keys()) heightsChanged = this.view.layout.setRichRows(id, null) || heightsChanged;
    this.entries.clear();
    return heightsChanged;
  }

  sync(epoch) {
    let heightsChanged = false;
    if (this.epoch !== epoch) {
      heightsChanged = this.reset();
      this.epoch = epoch;
    }
    const { view } = this;
    for (const id of this.entries.keys()) {
      const item = view.model.items[view.model.indexOf(id)];
      if (view.inBuffer(id) && item?.m?.replyMarkdown) continue;
      heightsChanged = view.layout.setRichRows(id, null) || heightsChanged;
      this.entries.delete(id);
    }
    const { first, last } = view.buffer;
    const visible = view.layout.locate(view.top).index;
    for (const [from, to] of [[visible, last], [first, visible - 1]]) {
      for (let i = from; i <= to && this.pending < FETCH_LIMIT; i++) {
        const item = view.model.items[i];
        if (item?.k !== "md" || !item.m?.replyMarkdown) continue;
        const previous = this.entries.get(item.id);
        if (previous?.item === item || previous?.pending) continue;
        this.fetch(item, previous?.reply);
      }
    }
    return heightsChanged;
  }

  fetch(item, reply) {
    const { view } = this;
    const entry = { item, reply, pending: true };
    this.entries.set(item.id, entry);
    this.pending++;
    view.client.replyMarkdown(item.id, this.livePages).then(result => {
      this.pending--;
      if (this.entries.get(item.id) === entry) {
        entry.pending = false;
        entry.reply = result;
        if (!result) view.layout.setRichRows(item.id, null);
      }
      this.notify();
    });
  }
}

const fits = size => Number.isSafeInteger(size) && size >= 1 && size <= 1600;

/** Interleave diagram slots, verified images and live fences with the original native Markdown. */
export function replyParts({ markdown, imageBlocks, diagramBlocks, livePages, liveSources }) {
  const liveIds = new Set();
  const sources = [
    ...(Array.isArray(imageBlocks) ? imageBlocks.map(block => ({ block })) : []),
    ...(Array.isArray(diagramBlocks) ? diagramBlocks.map(block => ({ block })) : []),
    ...(Array.isArray(livePages) ? livePages.map(block => ({ block, live: true })) : []),
    ...(Array.isArray(liveSources) ? liveSources.map(block => ({ block, sourceOnly: true })) : []),
  ];
  if (!sources.length) return [markdown];
  const source = markdown.replace(/\r\n?/g, "\n");
  const parts = [];
  let at = 0;
  for (const { block, live, sourceOnly } of sources.sort((a, b) => (a.block?.from ?? 0) - (b.block?.from ?? 0))) {
    if (!block || !Number.isSafeInteger(block.from) || !Number.isSafeInteger(block.to) ||
        block.from < at || block.to <= block.from || block.to > source.length) return [markdown];
    const prose = source.slice(at, block.from);
    if (prose.trim()) parts.push(prose);
    at = block.to;
    if (sourceOnly) { parts.push({ liveSource: source.slice(block.from, at) }); continue; }
    if (live) {
      if (typeof block.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(block.id) ||
          liveIds.has(block.id) || !fits(block.height) || (block.width !== undefined && !fits(block.width)) ||
          typeof block.closed !== "boolean" || (block.closed ? !/^[0-9a-f]{64}$/.test(block.hash) : block.hash !== "")) return [markdown];
      liveIds.add(block.id);
      parts.push({ livePage: block, source: source.slice(block.from, at) });
      continue;
    }
    if (block.kind === "mermaid" || block.kind === "vega-lite") {
      if (typeof block.closed !== "boolean" || (block.closed ? !/^[0-9a-f]{64}$/.test(block.hash) : block.hash !== "") ||
          [block.width, block.height].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 1600))) return [markdown];
      parts.push({ diagram: block, source: source.slice(block.from, at) });
      continue;
    }
    if (typeof block.alt !== "string") return [markdown];
    const url = typeof block.url === "string" && /^https?:\/\/[^\s<>\\]+$/i.test(block.url) ? block.url : null;
    if (url) {
      const label = (block.alt || "image").replace(/[\\\[\]`*_]/g, "\\$&");
      parts.push(`[Open image: ${label}](<${url.replaceAll("&", "&amp;")}>)`);
    } else {
      const im = block.bitmap;
      const bitmap = im && typeof im.id === "string" && /^[0-9a-f]{64}$/.test(im.id) &&
        ["image/png", "image/jpeg"].includes(im.mime) && [im.w, im.h].every(n => Number.isSafeInteger(n) && n > 0 && n <= 4096) ? im : null;
      parts.push({ alt: block.alt, bitmap });
    }
  }
  const tail = source.slice(at);
  if (tail.trim()) parts.push(tail);
  return parts;
}

/** Port the stand's selectable, proportional native TextView with static code. */
export function replyMarkdown(TextView, id, source, fontSize, fontFamily, inheritSize = false, opticalCodeSize, codeStyle = "panel") {
  // Retained documents can keep the previous shaping after a font change.
  const key = fontFamily ? `${id}/${fontFamily}/${fontSize}/${opticalCodeSize ?? ""}` : id;
  const view = TextView.markdown(key, source).raw_html(false);
  const unified = opticalCodeSize !== undefined && typeof view.unified_typography === "function";
  const document = unified ? view.unified_typography(true).static_code(codeStyle, opticalCodeSize) : view.static_code(codeStyle);
  const content = document.selectable(true).scrollable(false).font_family(fontFamily ?? REPLY_FONT);
  return (inheritSize ? content : content.text_size(fontSize)).w_full();
}
