import type { ToolRow } from "./rpc-preview-history.ts";
import { resultContentForGui } from "./rpc-tool-specialties.ts";

const MAX_COPY = 128 * 1024 * 1024; // Pi's RPC line limit.
const COPY_CHUNK = 64 * 1024; // Even fully JSON-escaped, comfortably below one wire record.
const MAX_VALUE = 32 * 1024;
export const MAX_TOOL_BLOCKS = 64;

/** Full call payload with IDE result references omitted, without preview limits. */
export function originalToolPayload(row: ToolRow): string {
  const text = JSON.stringify({ args: row.originalArgs ?? row.args, content: resultContentForGui(row), details: row.result?.details });
  if (text.length > MAX_COPY) throw new Error("This call is too large to copy from the preview.");
  return text;
}

export function toolCopyChunk(text: string, offset: unknown): { text: string; total: number } {
  if (text.length > MAX_COPY) throw new Error("This call is too large to copy from the preview.");
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || (text.length ? offset >= text.length : offset !== 0)) {
    throw new Error("Invalid tool copy offset.");
  }
  return { text: text.slice(offset, offset + COPY_CHUNK), total: text.length };
}

type Budget = { left: number; truncated: boolean };
const charge = (cap: Budget, cost: number) => {
  if (cost > cap.left) { cap.truncated = true; return false; }
  cap.left -= cost;
  return true;
};

function cutOutput(text: string, count: number): string {
  // Leave room for the omission mark. Prefer whole lines so an incomplete
  // record doesn't look like ordinary output or a corrupt row.
  const newline = count > 1 ? text.lastIndexOf("\n", count - 2) : -1;
  if (newline > 0) return text.slice(0, newline).trimEnd() + "\n…";
  let end = Math.max(0, count - 1);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xD800 && last <= 0xDBFF) end--;
  return text.slice(0, end).trimEnd() + "…";
}

function projectString(value: string, cap: Budget, markOmission = false): string | undefined {
  for (let count = Math.min(value.length, MAX_VALUE, cap.left - 2); count >= 0; count = Math.floor(count / 2)) {
    const cut = count < value.length;
    const candidate = cut && markOmission ? cutOutput(value, count) : value.slice(0, count);
    if (charge(cap, Buffer.byteLength(JSON.stringify(candidate)))) {
      if (cut) cap.truncated = true;
      return candidate;
    }
    if (count === 0) break;
  }
  cap.truncated = true;
  return undefined;
}

function project(value: unknown, cap: Budget, depth = 0): unknown {
  if (value === undefined) return undefined;
  if (depth > 20 || cap.left < 2) { cap.truncated = true; return undefined; }
  if (typeof value === "string") return projectString(value, cap);
  if (typeof value !== "object" || value === null) {
    return charge(cap, String(value).length) ? value : undefined;
  }
  if (!charge(cap, 2)) return undefined;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (!charge(cap, 1)) break;
      const child = project(item, cap, depth + 1);
      if (child === undefined) break;
      out.push(child);
    }
    return out;
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    if (!charge(cap, Buffer.byteLength(JSON.stringify(key)) + 2)) break;
    const child = project((value as Record<string, unknown>)[key], cap, depth + 1);
    if (child !== undefined) out[key] = child;
    else if (cap.truncated) break;
  }
  return out;
}

type Preview = { args: unknown; content?: { type: string; text?: string; bitmap?: unknown }[]; details?: unknown; truncated?: boolean };

/** Bound the pending native render without replacing typed blocks by a raw JSON excerpt. */
export function compactToolPreview({ args, content, details, truncated }: Preview) {
  const argBudget = { left: 48 * 1024, truncated: false };
  const detailBudget = { left: 70 * 1024, truncated: false };
  const textBudget = { left: 128 * 1024, truncated: false };
  const out = content?.slice(0, MAX_TOOL_BLOCKS).map(block => block.type === "image" ? block : {
    type: block.type,
    text: block.text === undefined ? undefined : projectString(block.text, textBudget, true),
  });
  const a = project(args, argBudget);
  const d = project(details, detailBudget);
  return { args: a, content: out, details: d,
    truncated: truncated || argBudget.truncated || detailBudget.truncated || textBudget.truncated || (content?.length ?? 0) > MAX_TOOL_BLOCKS || undefined };
}
