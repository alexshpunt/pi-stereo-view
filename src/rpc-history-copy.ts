import { randomUUID } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { HistorySnapshot, historyArchivePath, type HistorySpan, type SessionBoundary } from "./rpc-history-jsonl.ts";
import { savedToolCopyFields } from "./rpc-history-record.ts";

const CHUNK = 64 * 1024;
const MAX_COPY = 128 * 1024 * 1024;

/** An explicit large copy may stage its bytes on disk; transport still asks for UTF-16 offsets. */
export class HistoryCopySpool {
  readonly total: number;
  private readonly path: string;
  private readonly handle: FileHandle;
  private readonly decoder = new StringDecoder("utf8");
  private position = 0;
  private next = 0;

  constructor(path: string, handle: FileHandle, total: number) {
    this.path = path;
    this.handle = handle;
    this.total = total;
  }

  async chunk(offset: unknown) {
    if (offset !== this.next || this.next >= this.total) throw new Error("The copy expired. Try copying the call again.");
    const bytes = Buffer.allocUnsafe(CHUNK);
    let text = "";
    while (!text) {
      const { bytesRead } = await this.handle.read(bytes, 0, bytes.length, this.position);
      if (!bytesRead) throw new Error("The saved copy is incomplete.");
      this.position += bytesRead;
      text = this.decoder.write(bytes.subarray(0, bytesRead));
    }
    this.next += text.length;
    return { text, total: this.total };
  }

  async close() {
    await this.handle.close().finally(() => unlink(this.path).catch(() => undefined));
  }
}

export async function spoolToolCopy(directory: string, file: string, boundary: SessionBoundary,
  call: { span: HistorySpan; part: number } | undefined, result: HistorySpan | undefined, field: unknown, signal?: AbortSignal) {
  const snapshot = await HistorySnapshot.open(file, { boundary, allowAppend: true });
  const path = join(directory, `${randomUUID()}.copy`);
  let handle: FileHandle | undefined;
  let archive: HistorySnapshot | undefined;
  try {
    const archiveBoundary = call?.span.archive ?? result?.archive;
    if (archiveBoundary) archive = await HistorySnapshot.open(historyArchivePath(file), { boundary: archiveBoundary, allowAppend: true });
    const inputs = call && await savedToolCopyFields(call.span.archive ? archive! : snapshot, call.span, call.part, signal);
    const outputs = result && await savedToolCopyFields(result.archive ? archive! : snapshot, result, undefined, signal);
    if (inputs?.args && call?.span.archive) inputs.args.archive = call.span.archive;
    if (outputs && result?.archive) {
      if (outputs.content) outputs.content.archive = result.archive;
      if (outputs.details) outputs.details.archive = result.archive;
    }
    const segments: (string | HistorySpan)[] = [];
    if (field === undefined) {
      segments.push('{"args":', inputs?.args ?? "{}");
      if (outputs?.content) segments.push(',"content":', outputs.content);
      if (outputs?.details) segments.push(',"details":', outputs.details);
      segments.push("}");
    } else if (field === "result" && outputs?.content) segments.push(outputs.content);
    else if (field === "details" && outputs?.details) segments.push(outputs.details);
    else throw new Error("This large field cannot be copied from its saved record. Copy the full call instead.");
    const bytes = segments.reduce((n, item) => n + (typeof item === "string" ? Buffer.byteLength(item) : item.end - item.start), 0);
    if (bytes > MAX_COPY) throw new Error("This call is too large to copy from the preview.");
    handle = await open(path, "wx+", 0o600);
    const decoder = new StringDecoder("utf8");
    let length = 0;
    let position = 0;
    const write = async (buffer: Buffer) => {
      length += decoder.write(buffer).length;
      for (let offset = 0; offset < buffer.length;) {
        signal?.throwIfAborted();
        const { bytesWritten } = await handle!.write(buffer, offset, buffer.length - offset, position);
        if (!bytesWritten) throw new Error("Could not stage the saved copy.");
        offset += bytesWritten;
        position += bytesWritten;
      }
    };
    for (const segment of segments) {
      if (typeof segment === "string") await write(Buffer.from(segment));
      else for (let start = segment.start; start < segment.end;) {
        const end = Math.min(segment.end, start + CHUNK);
        await write((await (segment.archive ? archive! : snapshot).read({ start, end }, CHUNK, signal))!);
        start = end;
      }
    }
    await snapshot.verify();
    await archive?.verify();
    return new HistoryCopySpool(path, handle, length + decoder.end().length);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (handle) await unlink(path).catch(() => undefined);
    throw error;
  } finally { await archive?.close(); await snapshot.close(); }
}
