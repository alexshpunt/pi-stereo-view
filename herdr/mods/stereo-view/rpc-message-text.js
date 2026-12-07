// pi-chrono stores the marker as plain content, with no provenance flag.
const CHRONO_PREFIX = /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\]\n/;

// Older Core deliveries arrive as ordinary prompt text. A match is display-only, never a route.
const HERDR_ENVELOPE = /^<hc from="((?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}\/)?(t[1-9][0-9bcdfghjkmnpqrstvwxyz]{0,7}))(?: ([^\x00-\x1f\x7f"<>]{1,160}))?"(?: reach="hc send (t[1-9][0-9bcdfghjkmnpqrstvwxyz]{0,7}) when done or stuck")?>/;
const HERDR_END = "</hc>";

/** @param {string | undefined} text */
export function herdrDelivery(text) {
  if (typeof text !== "string") return null;
  const opening = HERDR_ENVELOPE.exec(text);
  if (!opening || !text.endsWith(HERDR_END)) return null;
  const [header, address, terminal, name, reach] = opening;
  if (reach && (address !== terminal || terminal !== reach)) return null;
  const body = text.slice(header.length, -HERDR_END.length);
  if (!body.trim() || body.includes(HERDR_END)) return null;
  return { address, name, body };
}

/** @param {{kind: string, text?: string, timestamp?: number}} row */
export function displayedText(row) {
  if (row.kind !== "user" || typeof row.text !== "string") return row.text;
  const prefix = CHRONO_PREFIX.exec(row.text);
  if (!prefix) return row.text;
  const time = new Date(prefix[1]);
  if (!Number.isFinite(time.getTime()) || time.toISOString() !== prefix[1]) return row.text;
  if (row.timestamp !== undefined && time.getTime() !== row.timestamp) return row.text;
  return row.text.slice(prefix[0].length);
}

/** @param {string} source */
export function deliveryPreviewText(source) {
  const runs = [...source.matchAll(/`+/g)];
  // Index the next equal-length run once. Unmatched runs and ticks inside a
  // longer span stay literal; only matched inline delimiters are removed.
  const next = new Map();
  const closeAt = runs.map(() => -1);
  for (let i = runs.length - 1; i >= 0; i--) {
    const length = runs[i][0].length;
    closeAt[i] = next.get(length) ?? -1;
    next.set(length, i);
  }

  let from = 0;
  const parts = [];
  for (let i = 0; i < runs.length; i++) {
    const opening = runs[i];
    const end = closeAt[i];
    if (end < 0) continue;
    let before = opening.index;
    while (source[before - 1] === "\\") before--;
    if ((opening.index - before) % 2 !== 0) continue;

    const closing = runs[end];
    let code = source.slice(opening.index + opening[0].length, closing.index).replace(/\r\n?|\n/g, " ");
    if (code.startsWith(" ") && code.endsWith(" ") && /\S/.test(code)) code = code.slice(1, -1);
    parts.push(source.slice(from, opening.index), code);
    from = closing.index + closing[0].length;
    i = end;
  }
  parts.push(source.slice(from));
  return parts.join("").trim().replace(/\s+/g, " ");
}

/** @param {unknown} timestamp */
export function messageClock(timestamp) {
  if (typeof timestamp !== "number") return "";
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "";
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map(part => String(part).padStart(2, "0")).join(":");
}
