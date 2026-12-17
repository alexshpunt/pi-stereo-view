import { type HistorySnapshot, type HistorySpan } from "./rpc-history-jsonl.ts";
import { StringDecoder } from "node:string_decoder";
import type { Entry } from "./rpc-preview-history.ts";

export type HistoryIdentity = { type: string; id: string; parentId: string | null };
type Select = { preview?: boolean; keepText?: boolean; span?: boolean; raw?: boolean; fields?: Record<string, Select>; items?: Select; item?: (index: number) => Select | undefined };
const scalar: Select = {};
const preview: Select = { preview: true };
const historyText: Select = { preview: true, keepText: true };
const identityFields = { type: scalar, id: scalar, parentId: scalar };
const content: Select = { preview: true, keepText: true, items: { fields: {
  type: scalar, text: historyText, thinking: historyText, redacted: scalar, id: scalar, name: scalar, mimeType: scalar,
  data: { span: true },
  arguments: { fields: { path: preview, command: preview, cwd: preview, code: preview, query: preview, url: preview } },
} } };
const entryFields: Record<string, Select> = {
  ...identityFields, timestamp: scalar, customType: scalar, display: scalar, content, summary: historyText,
  firstKeptEntryId: scalar, tokensBefore: scalar, data: { fields: { toolCallId: scalar, time: scalar } },
  message: { fields: { role: scalar, stopReason: scalar, errorMessage: historyText, timestamp: scalar, durationMs: scalar,
    toolCallId: scalar, toolName: scalar, isError: scalar, content } },
};
const RECORD_BYTES = 64 * 1024;
const FIELD_BYTES = 4096;
const MAX_JSON_DEPTH = 256;

class MalformedRecord extends Error {}

/** Scans oversized Pi records without collecting their bodies. Only selected strings are read back and decoded. */
class SelectiveRecordReader {
  private end: number;
  private source = "";
  private index = 0;
  private readonly special = /["\\\x00-\x1f]/g;

  private readonly snapshot: HistorySnapshot;
  private readonly span: HistorySpan;
  private readonly signal?: AbortSignal;

  constructor(snapshot: HistorySnapshot, span: HistorySpan, signal?: AbortSignal) {
    this.snapshot = snapshot;
    this.span = span;
    this.signal = signal;
    this.end = span.start;
  }

  private async fill() {
    if (this.index < this.source.length) return true;
    if (this.end >= this.span.end) return false;
    const end = Math.min(this.end + RECORD_BYTES, this.span.end);
    this.source = (await this.snapshot.read({ start: this.end, end }, RECORD_BYTES, this.signal))!.toString("latin1");
    this.index = 0;
    this.end = end;
    return true;
  }

  private get offset() { return this.end - this.source.length + this.index; }

  private async token() {
    while (await this.fill()) {
      while (this.index < this.source.length) {
        const char = this.source[this.index]!;
        if (char !== " " && char !== "\t" && char !== "\r" && char !== "\n") return char;
        this.index++;
      }
    }
    return "";
  }

  private async take() {
    if (!await this.fill()) throw new MalformedRecord();
    return this.source[this.index++]!;
  }

  private async string(read: boolean, preview = false, span = false, keepText = false) {
    const start = this.offset;
    this.index++; // opening quote
    while (await this.fill()) {
      this.special.lastIndex = this.index;
      const token = this.special.exec(this.source);
      if (!token) {
        this.index = this.source.length;
        continue;
      }
      this.index = token.index + 1;
      if (token[0] === '"') {
        if (span) return { start: start + 1, end: this.offset - 1 };
        if (!read) return undefined;
        const bytes = await this.snapshot.read({ start, end: this.offset }, FIELD_BYTES, this.signal);
        if (bytes) return decode(bytes);
        if (!preview) return undefined;
        const prefix = await this.snapshot.read({ start: start + 1, end: start + FIELD_BYTES }, FIELD_BYTES, this.signal);
        const text = clippedString(prefix!);
        return keepText ? { text, span: { start: start + 1, end: this.offset - 1 } } : text;
      }
      if (token[0] !== "\\") throw new MalformedRecord();
      const escaped = await this.take();
      if (escaped === "u") {
        for (let i = 0; i < 4; i++) if (!/[0-9a-f]/i.test(await this.take())) throw new MalformedRecord();
      } else if (!'"\\/bfnrt'.includes(escaped)) throw new MalformedRecord();
    }
    throw new MalformedRecord();
  }

  private async object(depth: number, fields?: Record<string, Select>) {
    const result: Record<string, unknown> | undefined = fields ? Object.create(null) : undefined;
    this.index++;
    if ((await this.token()) === "}") { this.index++; return result; }
    for (;;) {
      if ((await this.token()) !== '"') throw new MalformedRecord();
      const key = await this.string(!!fields);
      const selected = fields && typeof key === "string" && Object.hasOwn(fields, key) ? fields[key] : undefined;
      if ((await this.token()) !== ":") throw new MalformedRecord();
      this.index++;
      const value = await this.value(depth, selected);
      if (selected) result![key as string] = value;
      const next = await this.token();
      this.index++;
      if (next === "}") return result;
      if (next !== ",") throw new MalformedRecord();
    }
  }

  private async array(depth: number, select?: Select) {
    const result: unknown[] | undefined = select?.items || select?.item ? [] : undefined;
    let index = 0;
    this.index++;
    if ((await this.token()) === "]") { this.index++; return result; }
    for (;;) {
      const selected = select?.item ? select.item(index) : select?.items;
      const value = await this.value(depth, selected);
      index++;
      if (selected) result!.push(value);
      const next = await this.token();
      this.index++;
      if (next === "]") return result;
      if (next !== ",") throw new MalformedRecord();
    }
  }

  private async value(depth: number, selected?: Select): Promise<unknown> {
    if (depth >= MAX_JSON_DEPTH) throw new Error("An oversized history record exceeds the supported JSON depth.");
    const token = await this.token();
    if (selected?.raw) {
      const start = this.offset;
      await this.value(depth);
      return { start, end: this.offset };
    }
    if (token === '"') return this.string(!!selected, selected?.preview, selected?.span, selected?.keepText);
    if (token === "{") return this.object(depth + 1, selected?.fields);
    if (token === "[") return this.array(depth + 1, selected);
    const literal = token === "n" ? "null" : token === "t" ? "true" : token === "f" ? "false" : "";
    if (literal) {
      for (const char of literal) if (await this.take() !== char) throw new MalformedRecord();
      return selected ? JSON.parse(literal) : undefined;
    }
    let number = "";
    while (await this.fill()) {
      const char = this.source[this.index]!;
      if (!/[0-9.eE+\-]/.test(char)) break;
      if (number.length >= 128) throw new Error("An oversized history record exceeds the supported number length.");
      number += char;
      this.index++;
    }
    if (!/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(number)) throw new MalformedRecord();
    return selected ? Number(number) : undefined;
  }

  async read(fields: Record<string, Select>) {
    if ((await this.token()) !== "{") return null;
    const result = await this.object(1, fields);
    if (await this.token()) throw new MalformedRecord();
    return result;
  }
}

function escapeBoundary(value: string) {
  for (let i = value.indexOf("\\"); i >= 0;) {
    const escape = value[i + 1] === "u" ? 6 : 2;
    if (i + escape > value.length) return i;
    i = value.indexOf("\\", i + escape);
  }
  return value.length;
}

/** Decode a bounded JSON string prefix without splitting a UTF-8 character or escape. */
function clippedString(bytes: Buffer): string {
  const prefix = new StringDecoder("utf8").write(bytes);
  return (JSON.parse(`"${prefix.slice(0, escapeBoundary(prefix))}"`) as string).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

/** The range is between the known quotes of a validated JSON string. */
export async function* historyStringFragments(snapshot: HistorySnapshot, span: HistorySpan, signal?: AbortSignal) {
  const decoder = new StringDecoder("utf8");
  let remainder = "";
  for (let start = span.start; start < span.end;) {
    const end = Math.min(start + RECORD_BYTES, span.end);
    const bytes = await snapshot.read({ start, end }, RECORD_BYTES, signal);
    const source = remainder + decoder.write(bytes!);
    const boundary = escapeBoundary(source);
    remainder = source.slice(boundary);
    if (boundary) yield JSON.parse(`"${source.slice(0, boundary)}"`) as string;
    start = end;
  }
  if (remainder || decoder.end()) throw new MalformedRecord();
}
function decode(bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString("utf8").trim()); }
  catch { throw new MalformedRecord(); }
}

export async function readHistoryIdentity(snapshot: HistorySnapshot, span: HistorySpan, signal?: AbortSignal): Promise<HistoryIdentity | null> {
  let value: unknown;
  try {
    const bytes = await snapshot.read(span, RECORD_BYTES, signal);
    value = bytes ? decode(bytes) : await new SelectiveRecordReader(snapshot, span, signal).read(identityFields);
  } catch (error) {
    if (error instanceof MalformedRecord) return null;
    throw error;
  }
  if (!value || typeof value !== "object") return null;
  const { type, id, parentId } = value as Record<string, unknown>;
  if (typeof type !== "string" || type === "session" || typeof id !== "string" || !id ||
      (parentId !== null && typeof parentId !== "string")) return null;
  return { type, id, parentId };
}

/** Raw field references for an explicit full tool copy; skip unrelated nested records and bodies. */
export async function savedToolCopyFields(snapshot: HistorySnapshot, span: HistorySpan, part?: number, signal?: AbortSignal) {
  const raw: Select = { raw: true };
  const fields: Select = part === undefined
    ? { fields: { content: raw, details: raw } }
    : { fields: { content: { item: index => index === part ? { fields: { arguments: raw } } : undefined } } };
  const read = await new SelectiveRecordReader(snapshot, span, signal).read({ message: fields });
  const result = read?.message as { content?: HistorySpan | { arguments?: HistorySpan }[]; details?: HistorySpan } | undefined;
  return { args: Array.isArray(result?.content) ? result.content[0]?.arguments : undefined,
    content: !Array.isArray(result?.content) ? result?.content : undefined, details: result?.details };
}

/** Exact data is read only for an explicit copy, under its separate response budget. */
export async function readExactHistoryRecord(snapshot: HistorySnapshot, span: HistorySpan, maxBytes: number, signal?: AbortSignal): Promise<Entry | null> {
  const bytes = await snapshot.read(span, maxBytes, signal);
  if (!bytes) return null;
  try {
    const record = decode(bytes);
    return record && typeof record === "object" ? record as Entry : null;
  } catch (error) {
    if (error instanceof MalformedRecord) return null;
    throw error;
  }
}

/** Large record previews preserve structural fields and capped excerpts, but never read image data or tool details. */
export async function readHistoryRecord(snapshot: HistorySnapshot, span: HistorySpan, signal?: AbortSignal): Promise<Entry | null> {
  try {
    const bytes = await snapshot.read(span, RECORD_BYTES, signal);
    const record = bytes ? decode(bytes) : await new SelectiveRecordReader(snapshot, span, signal).read(entryFields);
    if (!record || typeof record !== "object") return null;
    const entry = record as Entry;
    if (!bytes) {
      const excerpt = (value: unknown) => value && typeof value === "object" && "text" in value && "span" in value
        ? value as { text: string; span: HistorySpan } : undefined;
      const body = excerpt(entry.message?.content);
      if (body && entry.message) {
        entry.message.content = body.text;
        entry.message.contentSpan = body.span;
      }
      const error = excerpt(entry.message?.errorMessage);
      if (error && entry.message) { entry.message.errorMessage = error.text; entry.message.errorMessageSpan = error.span; }
      const summary = excerpt(entry.summary);
      if (summary) { entry.summary = summary.text; entry.summarySpan = summary.span; }
      const custom = excerpt(entry.content);
      if (custom) { entry.content = custom.text; entry.contentSpan = custom.span; }
      for (const blocks of [entry.message?.content, entry.content]) {
        if (!Array.isArray(blocks)) continue;
        for (const block of blocks) {
          if (!block) continue;
          const text = excerpt(block.text);
          const thinking = excerpt(block.thinking);
          if (text) { block.text = text.text; block.textSpan = text.span; }
          if (thinking) { block.thinking = thinking.text; block.textSpan = thinking.span; }
          if (block.type !== "image" || !block.data || typeof block.data !== "object") continue;
          block.imageSpan = block.data as HistorySpan;
          delete block.data;
        }
      }
    }
    return entry;
  } catch (error) {
    if (error instanceof MalformedRecord) return null;
    throw error;
  }
}
