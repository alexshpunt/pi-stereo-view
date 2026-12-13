export const MAX_HISTORY_ROWS = 256;
export const MAX_HISTORY_PACKET_BYTES = 384 * 1024;
const MAX_ROW_BYTES = 32 * 1024;

type Row = { id: string; kind: string; text?: string; thoughtHtml?: string; rich?: boolean; truncated?: boolean;
  saved?: boolean; streaming?: boolean; textVersion?: number; turn?: number; timestamp?: number; clock?: string; usage?: string };
const byteLength = (value: object) => Buffer.byteLength(JSON.stringify(value));

export function historyExcerpt(text: string, limit: number): string {
  const cleaned = text.replace(/data:image\/[a-z+.-]+;base64,[a-z\d+/=]+/gi, "[Image attached]");
  if (cleaned.length <= limit) return cleaned;
  return cleaned.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function squeeze<T extends Row>(row: T, budget: number): T {
  if (byteLength(row) <= budget) return row;
  const original = row.text === undefined ? undefined : historyExcerpt(row.text, Number.MAX_SAFE_INTEGER);
  let length = Math.min(original?.length ?? 0, MAX_ROW_BYTES);
  for (; length >= 32; length = Math.floor(length / 2)) {
    const text = original === undefined ? undefined : historyExcerpt(original, length);
    const truncated = row.truncated === undefined && text === undefined ? undefined : !!row.truncated || text !== original;
    const item = { ...row, thoughtHtml: undefined, text, truncated };
    if (byteLength(item) <= budget) return item;
  }
  // Retain the identity needed to expand a saved excerpt even if other fields are excessive.
  const text = original === undefined ? undefined : historyExcerpt(original, 32);
  return { id: row.id, kind: row.kind, text, saved: row.saved, streaming: row.streaming, textVersion: row.textVersion, turn: row.turn,
    timestamp: row.timestamp, clock: row.clock, usage: row.usage,
    truncated: row.truncated === undefined && text === undefined ? undefined : !!row.truncated || text !== original } as T;
}

/** Budget both the envelope and rows; sent on first attach as well as requested windows. */
export function packHistory<T extends Row, M extends object>(metadata: M, rows: readonly T[], bias: "start" | "end" = "end", reserve = 32) {
  const visible = bias === "end" ? rows.slice(-MAX_HISTORY_ROWS) : rows.slice(0, MAX_HISTORY_ROWS);
  const envelope = { ...metadata, omitted: rows.length - visible.length };
  let remaining = MAX_HISTORY_PACKET_BYTES - byteLength({ ...envelope, rows: [] }) - reserve;
  if (remaining < 0) throw new RangeError("History metadata exceeds its wire limit.");
  const output: T[] = [];
  for (const [i, row] of visible.entries()) {
    const fairBudget = Math.min(MAX_ROW_BYTES, Math.floor(remaining / (visible.length - i)) - 1);
    const safe = squeeze(row, fairBudget);
    const cost = byteLength(safe) + Number(i > 0);
    if (cost > remaining) throw new RangeError("History row identity exceeds its wire limit.");
    output.push(safe);
    remaining -= cost;
  }
  return { ...envelope, rows: output };
}
