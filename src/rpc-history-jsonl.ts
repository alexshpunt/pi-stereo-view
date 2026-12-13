import { open, stat, type FileHandle } from "node:fs/promises";

export type SessionBoundary = { dev: number; ino: number; size: number };
export type HistorySpan = { start: number; end: number; archive?: SessionBoundary };

/** pi-compact keeps the archived records beside the live session. */
export function historyArchivePath(file: string) {
  return file.endsWith(".jsonl") ? `${file.slice(0, -6)}.archive.jsonl` : `${file}.archive.jsonl`;
}
type SnapshotOptions = { boundary?: SessionBoundary; allowAppend?: boolean };
type ScanOptions = {
  direction: "forward" | "reverse";
  /** Byte offset immediately after a separator, or the end of the snapshot for a reverse scan. */
  from?: number;
  maxBytes?: number;
  chunkBytes?: number;
  signal?: AbortSignal;
  onProgress?: (bytesRead: number) => void;
};

const LF = 0x0a;
const CHUNK_BYTES = 64 * 1024;

function sameFile(file: SessionBoundary, expected: SessionBoundary) {
  return file.dev === expected.dev && file.ino === expected.ino;
}

export class HistorySourceChanged extends Error {
  constructor() {
    super("The saved session file changed while reading history.");
  }
}

/** An opened inode and a fixed byte range. Only the owning Pi writer may extend an append-only source. */
export class HistorySnapshot {
  private readonly path: string;
  private readonly fd: FileHandle;
  readonly boundary: SessionBoundary;
  private readonly observed: { size: number; mtimeMs: number; ctimeMs: number };
  private readonly allowAppend: boolean;

  private constructor(path: string, fd: FileHandle, boundary: SessionBoundary,
    observed: { size: number; mtimeMs: number; ctimeMs: number }, allowAppend: boolean) {
    this.path = path;
    this.fd = fd;
    this.boundary = boundary;
    this.observed = observed;
    this.allowAppend = allowAppend;
  }

  static async open(path: string, { boundary, allowAppend = false }: SnapshotOptions = {}) {
    const fd = await open(path, "r");
    try {
      const observed = await fd.stat();
      const { dev, ino, size } = observed;
      if (!observed.isFile() || !Number.isSafeInteger(size)) throw new HistorySourceChanged();
      if (boundary && (!sameFile(observed, boundary) || !Number.isSafeInteger(boundary.size) ||
          boundary.size < 0 || size < boundary.size || (!allowAppend && size !== boundary.size))) {
        throw new HistorySourceChanged();
      }
      const snapshot = new HistorySnapshot(path, fd, boundary ? { ...boundary } : { dev, ino, size }, observed, allowAppend);
      await snapshot.verify();
      return snapshot;
    } catch (error) {
      await fd.close();
      throw error;
    }
  }

  async close() {
    await this.fd.close();
  }

  async verify() {
    const [opened, named] = await Promise.all([this.fd.stat(), stat(this.path).catch(() => null)]);
    if (!named || !sameFile(named, this.boundary) || !sameFile(opened, this.boundary) ||
        opened.size < this.observed.size || (!this.allowAppend && opened.size !== this.observed.size) ||
        (opened.size === this.observed.size && (opened.mtimeMs !== this.observed.mtimeMs || opened.ctimeMs !== this.observed.ctimeMs))) {
      throw new HistorySourceChanged();
    }
  }

  private async fill(buffer: Buffer, length: number, position: number, signal?: AbortSignal) {
    for (let offset = 0; offset < length;) {
      signal?.throwIfAborted();
      const { bytesRead } = await this.fd.read(buffer, offset, length - offset, position + offset);
      if (bytesRead === 0) throw new HistorySourceChanged();
      offset += bytesRead;
    }
    signal?.throwIfAborted();
  }

  /** Read one range under the caller's allocation budget, or report its byte extent is too large. */
  async read({ start, end }: HistorySpan, maxBytes: number, signal?: AbortSignal): Promise<Buffer | null> {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > this.boundary.size ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid history byte range.");
    signal?.throwIfAborted();
    if (end - start > maxBytes) return null;
    const buffer = Buffer.allocUnsafe(end - start);
    await this.fill(buffer, buffer.length, start, signal);
    return buffer;
  }

  /** Yield complete record spans without assembling a line. An unterminated last record is included like Pi's reader. */
  async *scan({
    direction,
    from = direction === "reverse" ? this.boundary.size : 0,
    maxBytes = this.boundary.size,
    chunkBytes = CHUNK_BYTES,
    signal,
    onProgress,
  }: ScanOptions): AsyncGenerator<HistorySpan> {
    if (!Number.isSafeInteger(from) || from < 0 || from > this.boundary.size ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
        !Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > CHUNK_BYTES) {
      throw new RangeError("Invalid history scan range.");
    }
    signal?.throwIfAborted();
    await this.verify();
    const reverse = direction === "reverse";
    const available = reverse ? from : this.boundary.size - from;
    const length = Math.min(available, maxBytes);
    const chunk = Buffer.allocUnsafe(Math.min(chunkBytes, length));
    let edge = from;
    let cursor = from;
    try {
      for (let consumed = 0; consumed < length;) {
        const count = Math.min(chunk.length, length - consumed);
        const start = reverse ? cursor - count : cursor;
        await this.fill(chunk, count, start, signal);
        consumed += count;
        onProgress?.(consumed);
        const bytes = chunk.subarray(0, count);
        signal?.throwIfAborted();
        if (reverse) {
          for (let lf = bytes.lastIndexOf(LF); lf >= 0; lf = lf === 0 ? -1 : bytes.lastIndexOf(LF, lf - 1)) {
            signal?.throwIfAborted();
            const offset = start + lf;
            if (offset + 1 !== from) yield { start: offset + 1, end: edge };
            edge = offset;
          }
        } else {
          for (let lf = bytes.indexOf(LF); lf >= 0; lf = bytes.indexOf(LF, lf + 1)) {
            signal?.throwIfAborted();
            const offset = start + lf;
            yield { start: edge, end: offset };
            edge = offset + 1;
          }
        }
        cursor += reverse ? -count : count;
      }
      signal?.throwIfAborted();
      if (length === available) {
        if (reverse && from > 0) yield { start: 0, end: edge };
        if (!reverse && edge < cursor) yield { start: edge, end: cursor };
      }
    } finally {
      if (!signal?.aborted) await this.verify();
    }
  }
}
