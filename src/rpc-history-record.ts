import { type HistorySnapshot, type HistorySpan } from "./rpc-history-jsonl.ts";

export type HistoryIdentity = { type: string; id: string; parentId: string | null };
const IDENTITY_KEYS = ["type", "id", "parentId"] as const;
const RECORD_BYTES = 64 * 1024;
const FIELD_BYTES = 4096;
const MAX_JSON_DEPTH = 256;

class MalformedRecord extends Error {}

/** Scans oversized Pi records without collecting their bodies. Only selected strings are read back and decoded. */
class IdentityReader {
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

  private async string(read: boolean) {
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
        if (!read) return undefined;
        const bytes = await this.snapshot.read({ start, end: this.offset }, FIELD_BYTES, this.signal);
        return bytes ? decode(bytes) : undefined;
      }
      if (token[0] !== "\\") throw new MalformedRecord();
      const escaped = await this.take();
      if (escaped === "u") {
        for (let i = 0; i < 4; i++) if (!/[0-9a-f]/i.test(await this.take())) throw new MalformedRecord();
      } else if (!'"\\/bfnrt'.includes(escaped)) throw new MalformedRecord();
    }
    throw new MalformedRecord();
  }

  private async object(depth: number, root?: Record<string, unknown>) {
    this.index++;
    if ((await this.token()) === "}") { this.index++; return; }
    for (;;) {
      if ((await this.token()) !== '"') throw new MalformedRecord();
      const key = await this.string(!!root);
      const selected = root && typeof key === "string" && IDENTITY_KEYS.some(field => field === key);
      if ((await this.token()) !== ":") throw new MalformedRecord();
      this.index++;
      const value = await this.value(depth, !!selected);
      if (selected) root[key as string] = value;
      const next = await this.token();
      this.index++;
      if (next === "}") return;
      if (next !== ",") throw new MalformedRecord();
    }
  }

  private async array(depth: number) {
    this.index++;
    if ((await this.token()) === "]") { this.index++; return; }
    for (;;) {
      await this.value(depth, false);
      const next = await this.token();
      this.index++;
      if (next === "]") return;
      if (next !== ",") throw new MalformedRecord();
    }
  }

  private async value(depth: number, read: boolean): Promise<unknown> {
    if (depth >= MAX_JSON_DEPTH) throw new Error("An oversized history record exceeds the supported JSON depth.");
    const token = await this.token();
    if (token === '"') return this.string(read);
    if (token === "{") return this.object(depth + 1);
    if (token === "[") return this.array(depth + 1);
    const literal = token === "n" ? "null" : token === "t" ? "true" : token === "f" ? "false" : "";
    if (literal) {
      for (const char of literal) if (await this.take() !== char) throw new MalformedRecord();
      return literal === "null" ? null : undefined;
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
    return undefined;
  }

  async read() {
    if ((await this.token()) !== "{") return null;
    const result: Record<string, unknown> = {};
    await this.object(1, result);
    if (await this.token()) throw new MalformedRecord();
    return result;
  }
}

function decode(bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString("utf8").trim()); }
  catch { throw new MalformedRecord(); }
}

export async function readHistoryIdentity(snapshot: HistorySnapshot, span: HistorySpan, signal?: AbortSignal): Promise<HistoryIdentity | null> {
  let value: unknown;
  try {
    const bytes = await snapshot.read(span, RECORD_BYTES, signal);
    value = bytes ? decode(bytes) : await new IdentityReader(snapshot, span, signal).read();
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
