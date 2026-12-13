type ListedAttachment = { placeholder: string; kind: "image" | "file" | "url"; name?: string; location: string; status: string };

// pi-agent-paste appends this context only for input queued during an active run.
// A list row is deliberately required: a user's ordinary "Attachments:" heading is not enough.
const LIST_ROW = /^- (\[(image|file|url) #\d+(?:: ([^\]\n]*))?\]) (.+) — (.+)$/;
const HEADER = "\n\nAttachments:\n";

function attachmentList(text: string, truncated: boolean): { items: ListedAttachment[]; tail: string } | undefined {
  const end = text.indexOf("\n\n");
  const lines = (end < 0 ? text : text.slice(0, end)).split("\n");
  if (truncated && end < 0) lines.pop(); // The preview may end inside the last row.
  const items: ListedAttachment[] = [];
  for (const line of lines) {
    const match = LIST_ROW.exec(line);
    if (!match) return undefined;
    const [, placeholder, kind, name, location, status] = match;
    if (kind === "file" ? name === undefined : name !== undefined) return undefined;
    items.push({ placeholder: placeholder!, kind: kind as ListedAttachment["kind"], name, location: location!, status: status! });
  }
  if (!items.length) return undefined;
  return { items, tail: end < 0 ? "" : text.slice(end + 2) };
}

function validBodies(tail: string, items: ListedAttachment[], truncated: boolean): boolean {
  if (!tail) return true;
  const remaining = new Set(items);
  while (tail) {
    const headerEnd = tail.indexOf(":\n");
    if (headerEnd < 0) return truncated && items.some(item => `${item.placeholder} `.startsWith(tail));
    const header = tail.slice(0, headerEnd);
    const item = [...remaining].find(candidate => {
      const prefix = `${candidate.placeholder} `;
      if (!header.startsWith(prefix)) return false;
      const where = header.slice(prefix.length);
      return candidate.location === where || candidate.location.startsWith(`${where} (`) && candidate.location.endsWith(")");
    });
    if (!item) return false;
    remaining.delete(item);
    tail = tail.slice(headerEnd + 2);
    const fence = /^(`{3,})\n/.exec(tail);
    if (!fence) return truncated && /^`*$/.test(tail);
    const marker = fence[1]!;
    tail = tail.slice(fence[0].length);
    const close = tail.indexOf(`\n${marker}`);
    if (close < 0) return truncated;
    tail = tail.slice(close + marker.length + 1);
    if (!tail) return true;
    if (!tail.startsWith("\n\n")) return false;
    tail = tail.slice(2);
  }
  return true;
}

/** Separate pi-agent-paste's generated suffix for display; the original message remains untouched. */
export function displayPasteAttachments(text: string, imageCount: number, truncated = false): { text: string; fileAttachments?: string[] } {
  let start = text.lastIndexOf(HEADER);
  while (start >= 0) {
    const list = attachmentList(text.slice(start + HEADER.length), truncated);
    if (list && validBodies(list.tail, list.items, truncated)) {
      let display = text.slice(0, start);
      for (const item of list.items) display = display.replaceAll(item.placeholder, "");
      const sentImages = list.items.filter(item => item.kind === "image" && item.status.startsWith("attached as an image") && !item.status.includes("image not sent"));
      // An absent or uncertain image block must not make an attachment disappear.
      const fileAttachments = list.items.filter(item => item.kind !== "image" || !sentImages.includes(item) || imageCount < sentImages.length).map(item => {
        if (item.name) return item.name;
        const where = item.location.replace(/ \([^\n]*\)$/, "");
        return where.split(/[\\/]/).filter(Boolean).at(-1) || where;
      });
      return { text: display.trim() ? display : "", ...(fileAttachments.length ? { fileAttachments } : {}) };
    }
    start = text.lastIndexOf(HEADER, start - 1);
  }
  return { text };
}
