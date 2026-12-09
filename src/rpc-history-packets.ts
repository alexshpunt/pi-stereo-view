export const MAX_HISTORY_ROWS = 256;
export const MAX_HISTORY_PACKET_BYTES = 384 * 1024;
const MAX_ROW_BYTES = 32 * 1024;

type Row = { id: string; kind: string; text?: string; thoughtHtml?: string; rich?: boolean };
const byteLength = (value: object) => Buffer.byteLength(JSON.stringify(value));

export function historyExcerpt(text: string, limit: number): string {
  const cleaned = text.replace(/data:image\/[a-z+.-]+;base64,[a-z\d+/=]+/gi, "[Image attached]");
  if (cleaned.length <= limit) return cleaned;
  return cleaned.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function squeeze<T extends Row>(row: T, budget: number): T {
  if (byteLength(row) <= budget) return row;
  let length = Math.min(row.text?.length ?? 0, MAX_ROW_BYTES);
  for (; length >= 32; length = Math.floor(length / 2)) {
    const item = { ...row, thoughtHtml: undefined, text: row.text && historyExcerpt(row.text, length) };
    if (byteLength(item) <= budget) return item;
  }
  // An excessive optional field must not evict the entire row from its source position.
  return { id: row.id, kind: row.kind, text: row.text ? historyExcerpt(row.text, 32) : undefined } as T;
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
