import { createHash } from "node:crypto";
import { imageSize } from "./gui-images.ts";
import { HistorySnapshot, historyArchivePath, type HistorySpan, type SessionBoundary } from "./rpc-history-jsonl.ts";

const MAX_ENCODED = 22_369_624; // Same 16 MiB decoded limit as the RPC image transport.
const MAX_PIXELS = 4_194_304; // Bound one native RGBA decode to 16 MiB.
const HASH_CHUNK = 128 * 1024; // Multiple of four: each read is one complete set of base64 quads.
const DATA_CHUNK = 512 * 1024;
const KNOWN_LIMIT = 128;
export type HistoryBitmap = { id: string; mime: string; w: number; h: number };
type Registered = { bitmap: HistoryBitmap; file: string; boundary: SessionBoundary; span: HistorySpan };
const alphabet = /^[A-Za-z0-9+/]+={0,2}$/;
const mimeOf = (bytes: Buffer) => bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ? "image/png"
  : bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg"
    : bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP" ? "image/webp"
      : bytes.subarray(0, 3).toString("ascii") === "GIF" ? "image/gif" : undefined;

/** Keeps only authenticated file ranges. A visible oversized image never enters the broker as a whole value. */
export class RpcHistoryImages {
  private ids = new Map<string, Registered>();
  private seen = new Map<string, string>();

  clear() { this.ids.clear(); this.seen.clear(); }

  async register(file: string, boundary: SessionBoundary, span: HistorySpan, signal?: AbortSignal): Promise<HistoryBitmap | undefined> {
    if (span.archive) { file = historyArchivePath(file); boundary = span.archive; }
    const length = span.end - span.start;
    if (length <= 0 || length > MAX_ENCODED || length % 4 !== 0) return;
    const key = `${file}:${boundary.dev}:${boundary.ino}:${span.start}:${span.end}`;
    const previous = this.seen.get(key);
    if (previous && this.ids.has(previous)) return this.ids.get(previous)?.bitmap;
    const snapshot = await HistorySnapshot.open(file, { boundary, allowAppend: true });
    try {
      const hash = createHash("sha256");
      let size: { w: number; h: number } | undefined;
      let mime: string | undefined;
      for (let at = span.start; at < span.end;) {
        const end = Math.min(span.end, at + HASH_CHUNK);
        const encoded = (await snapshot.read({ start: at, end }, HASH_CHUNK, signal))!.toString("latin1");
        if (!alphabet.test(encoded) || (end < span.end && encoded.endsWith("="))) return;
        const decoded = Buffer.from(encoded, "base64");
        if (at === span.start) {
          mime = mimeOf(decoded);
          size = mime && imageSize(decoded, mime) || undefined;
          if (!size || !size.w || !size.h || size.w * size.h > MAX_PIXELS) return;
        }
        hash.update(decoded);
        at = end;
      }
      await snapshot.verify();
      if (!mime || !size) return;
      const id = hash.digest("hex");
      const bitmap = { id, mime, ...size };
      this.ids.set(id, { bitmap, file, boundary, span });
      this.seen.set(key, id);
      while (this.ids.size > KNOWN_LIMIT) this.ids.delete(this.ids.keys().next().value!);
      while (this.seen.size > KNOWN_LIMIT) this.seen.delete(this.seen.keys().next().value!);
      return bitmap;
    } finally { await snapshot.close(); }
  }

  async chunk(id: string, offset: unknown, signal?: AbortSignal) {
    const source = this.ids.get(id);
    if (!source || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset >= source.span.end - source.span.start) return;
    const snapshot = await HistorySnapshot.open(source.file, { boundary: source.boundary, allowAppend: true });
    try {
      const start = source.span.start + offset;
      const bytes = await snapshot.read({ start, end: Math.min(start + DATA_CHUNK, source.span.end) }, DATA_CHUNK, signal);
      await snapshot.verify();
      return bytes && { data: bytes.toString("ascii"), total: source.span.end - source.span.start };
    } finally { await snapshot.close(); }
  }
}
