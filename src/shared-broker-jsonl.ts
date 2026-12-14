import type { Socket } from "node:net";
import { TextDecoder } from "node:util";

export type SharedBrokerEnvelope = Record<string, unknown> & { type: string };
export type SharedBrokerFrame = { envelope: SharedBrokerEnvelope; raw?: string };
export type SharedBrokerJsonlLimits = { envelopeBytes: number; rawBytes: number; pendingBytes: number };

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonObject(text: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch (error) { throw new Error("Invalid broker JSON", { cause: error }); }
  if (!object(value)) throw new Error("Broker JSON must be an object");
  return value;
}

function rawLength(envelope: SharedBrokerEnvelope, limit: number): number | undefined {
  if (!("byteLength" in envelope)) return undefined;
  const length = envelope.byteLength;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 1 || length > limit) {
    throw new Error("Invalid broker raw length");
  }
  return length;
}

function parseEnvelope(text: string, rawLimit: number): SharedBrokerEnvelope {
  const value = jsonObject(text);
  if (typeof value.type !== "string" || !value.type) throw new Error("Invalid broker message type");
  const envelope = value as SharedBrokerEnvelope;
  rawLength(envelope, rawLimit);
  return envelope;
}

function utf8(bytes: Buffer): string {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch (error) { throw new Error("Invalid broker UTF-8", { cause: error }); }
}

/**
 * Ordered, bounded JSONL framing over an already-connected socket. Iterate once to
 * consume messages; await send() to respect backpressure. Any envelope with
 * byteLength is followed by one verbatim Pi JSON object line. The protocol decoder
 * must validate whether each message type requires or forbids that field before
 * dispatch; this framing layer does not. Invalid input destroys the socket. Limits
 * count UTF-8 bytes, excluding LF.
 */
export class SharedBrokerJsonl implements AsyncIterable<SharedBrokerFrame> {
  private readonly socket: Socket;
  private readonly limits: SharedBrokerJsonlLimits;
  private fault?: Error;
  private reading = false;
  private queuedBytes = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(socket: Socket, limits: SharedBrokerJsonlLimits) {
    if (![limits.envelopeBytes, limits.rawBytes, limits.pendingBytes].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new Error("Invalid broker framing limits");
    }
    this.socket = socket;
    this.limits = { ...limits };
    socket.on("error", error => { this.fault ??= error; });
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SharedBrokerFrame> {
    if (this.reading) throw new Error("Broker socket already has a reader");
    this.reading = true;
    let buffer = Buffer.alloc(0);
    let size = 0;
    let pending: SharedBrokerEnvelope | undefined;
    let expected = 0;
    try {
      for await (const chunk of this.socket) {
        if (!Buffer.isBuffer(chunk)) throw new Error("Broker socket must provide bytes");
        let start = 0;
        while (start < chunk.length) {
          const newline = chunk.indexOf(10, start);
          const end = newline < 0 ? chunk.length : newline;
          const part = chunk.subarray(start, end);
          const limit = pending ? expected : this.limits.envelopeBytes;
          const required = size + part.length;
          if (required > limit) throw new Error("Broker frame exceeds its limit");
          if (required > buffer.length) {
            // Geometric growth avoids unbounded fragment metadata and quadratic copying.
            const grown = Buffer.allocUnsafe(Math.min(limit, Math.max(256, buffer.length * 2, required)));
            buffer.copy(grown, 0, 0, size);
            buffer = grown;
          }
          part.copy(buffer, size);
          size = required;
          if (newline < 0) break;
          const line = utf8(buffer.subarray(0, size));
          buffer = Buffer.alloc(0);
          size = 0;
          start = newline + 1;
          if (pending) {
            if (Buffer.byteLength(line) !== expected) throw new Error("Broker raw length mismatch");
            jsonObject(line);
            const envelope = pending;
            pending = undefined;
            yield { envelope, raw: line };
          } else {
            const envelope = parseEnvelope(line, this.limits.rawBytes);
            const length = rawLength(envelope, this.limits.rawBytes);
            if (length === undefined) yield { envelope };
            else { pending = envelope; expected = length; }
          }
        }
      }
      if (pending || size) throw new Error("Truncated broker frame");
    } catch (error) {
      this.socket.destroy();
      throw error;
    }
  }

  /** Rejects rather than retaining data beyond pendingBytes; accepted sends remain ordered. */
  async send(envelope: SharedBrokerEnvelope, raw?: string): Promise<void> {
    if (this.fault || this.socket.destroyed || !this.socket.writable) throw this.fault ?? new Error("Broker socket is closed");
    const header = JSON.stringify(envelope);
    if (typeof header !== "string" || Buffer.byteLength(header) > this.limits.envelopeBytes) throw new Error("Broker envelope exceeds its limit");
    const checked = parseEnvelope(header, this.limits.rawBytes);
    const expected = rawLength(checked, this.limits.rawBytes);
    if (expected === undefined ? raw !== undefined : typeof raw !== "string" || raw.includes("\n") || Buffer.byteLength(raw) !== expected) {
      throw new Error("Invalid broker raw frame");
    }
    if (raw !== undefined) jsonObject(raw);
    const bytes = Buffer.byteLength(header) + 1 + (raw === undefined ? 0 : expected! + 1);
    if (this.queuedBytes + bytes > this.limits.pendingBytes) throw new Error("Broker output queue is full");
    this.queuedBytes += bytes;
    const task = this.queue.then(async () => {
      try {
        await this.write(header + "\n");
        if (raw !== undefined) await this.write(raw + "\n");
      } catch (error) {
        this.socket.destroy();
        throw error;
      }
    });
    this.queue = task.catch(() => {});
    try { await task; }
    finally { this.queuedBytes -= bytes; }
  }

  private async write(data: string): Promise<void> {
    if (this.fault || this.socket.destroyed || !this.socket.writable) throw this.fault ?? new Error("Broker socket is closed");
    await new Promise<void>((resolve, reject) => {
      const closed = () => done(new Error("Broker socket closed during write"));
      const failed = (error: Error) => done(error);
      let settled = false;
      const done = (error?: Error | null) => {
        if (settled) return;
        settled = true;
        this.socket.off("close", closed);
        this.socket.off("error", failed);
        if (error) reject(error); else resolve();
      };
      this.socket.once("close", closed);
      this.socket.once("error", failed);
      this.socket.write(data, done);
    });
  }
}
