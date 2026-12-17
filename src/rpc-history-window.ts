import { MAX_HISTORY_ENTRIES, RpcHistoryIndex, type RpcHistoryIndexPool, type HistoryPointer, type HistoryRange, type IndexPage, type IndexState, type ToolLink } from "./rpc-history-index.ts";
import { HistorySnapshot, HistorySourceChanged, type SessionBoundary } from "./rpc-history-jsonl.ts";
import { readHistoryRecord } from "./rpc-history-record.ts";
import type { HistoryHead } from "./rpc-history-head.ts";
import type { Entry } from "./rpc-preview-history.ts";
import type { TranscriptTurnState } from "./transcript-turn.ts";

export type HistoryWindow = {
  entries: Entry[];
  pointers: HistoryPointer[];
  before: string | null;
  start?: number;
  total?: number;
  complete: boolean;
  initialTurn?: TranscriptTurnState;
  tools?: ToolLink[];
};

type IndexTarget = { boundary: SessionBoundary; leafId: string | null };
const samePosition = (left: IndexTarget, right: IndexTarget) => left.leafId === right.leafId &&
  left.boundary.dev === right.boundary.dev && left.boundary.ino === right.boundary.ino && left.boundary.size === right.boundary.size;

async function waitForIndex(indexing?: Promise<IndexState>, signal?: AbortSignal) {
  if (!indexing || !signal) return indexing;
  signal.throwIfAborted();
  let stop: () => void = () => {};
  try {
    await Promise.race([indexing, new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
    })]);
  } finally { signal.removeEventListener("abort", stop); }
}

/** Snapshot reads are bounded independently of the background index and current viewport. */
export class RpcHistoryWindowSource {
  private readonly file: string;
  private readonly root: string;
  private readonly pool?: RpcHistoryIndexPool;
  private index?: RpcHistoryIndex;
  private desired?: IndexTarget;
  private indexed?: IndexTarget;
  private building?: Promise<IndexState>;
  private state: IndexState = { count: 0, complete: false };
  private progressListeners = new Set<(bytes: number) => void>();
  private closed = false;

  constructor(file: string, root: string, pool?: RpcHistoryIndexPool) {
    this.file = file;
    this.root = root;
    this.pool = pool;
  }

  indexHead(head: HistoryHead, progress?: (n: number) => void): Promise<IndexState> {
    if (!head.boundary) return Promise.resolve({ count: 0, complete: head.leafId === null });
    const target = { leafId: head.leafId, boundary: head.boundary };
    this.desired = this.desired && samePosition(this.desired, target) ? this.desired : target;
    this.building ??= this.build(progress).finally(() => { this.building = undefined; });
    return this.building;
  }

  private async build(progress?: (n: number) => void) {
    while (!this.closed && this.desired && this.indexed !== this.desired) {
      const target = this.desired;
      this.index ??= new RpcHistoryIndex(this.file, this.root, this.pool);
      this.state = await this.index.ensure(target.boundary, target.leafId, bytes => {
        progress?.(bytes);
        for (const listener of this.progressListeners) listener(bytes);
      });
      this.indexed = target;
    }
    return this.state;
  }

  private async read(boundary: SessionBoundary, range: HistoryRange, signal?: AbortSignal) {
    const pointers = range.entries;
    if (pointers.length > MAX_HISTORY_ENTRIES) throw new RangeError("Too many history entries in one window.");
    const entries: Entry[] = [];
    if (!pointers.length) return { entries, tools: range.tools };
    const snapshot = await HistorySnapshot.open(this.file, { boundary, allowAppend: true });
    try {
      const readPointer = async (pointer: HistoryPointer) => {
        const entry = await readHistoryRecord(snapshot, pointer, signal);
        if (!entry || entry.id !== pointer.id || entry.type !== pointer.type || entry.parentId !== pointer.parentId) throw new HistorySourceChanged();
        return entry;
      };
      for (const pointer of pointers) entries.push(await readPointer(pointer));
      const byId = new Map(entries.map(entry => [entry.id, entry]));
      const tools: ToolLink[] = [];
      for (const { resultPointer, ...link } of range.tools ?? []) {
        if (resultPointer) {
          const entry = byId.get(resultPointer.id) ?? await readPointer(resultPointer);
          const time = typeof entry.timestamp === "string" && entry.timestamp ? Date.parse(entry.timestamp) : NaN;
          if (Number.isFinite(time)) link.resultTimestamp = time;
        }
        tools.push(link);
      }
      await snapshot.verify();
      return { entries, tools };
    } finally { await snapshot.close(); }
  }

  async tail(head: HistoryHead, signal?: AbortSignal, progress?: (n: number) => void): Promise<HistoryWindow> {
    if (!head.boundary) return { entries: [], pointers: [], before: head.leafId, complete: head.leafId === null };
    // A raw tail can include messages hidden by the latest compaction; wait for its context-aware index.
    await waitForIndex(this.indexHead(head, progress), signal);
    const page = await this.page(head, { kind: "tail", limit: MAX_HISTORY_ENTRIES }, signal, progress);
    if (!page) throw new HistorySourceChanged();
    return page;
  }

  async page(head: HistoryHead, query: IndexPage, signal?: AbortSignal, progress?: (n: number) => void): Promise<HistoryWindow | null> {
    if (!head.boundary || !this.index || !this.desired || !samePosition(this.desired, { leafId: head.leafId, boundary: head.boundary })) return null;
    signal?.throwIfAborted();
    if (progress) this.progressListeners.add(progress);
    try { await waitForIndex(this.building, signal); }
    finally { if (progress) this.progressListeners.delete(progress); }
    signal?.throwIfAborted();
    if (this.closed || this.indexed !== this.desired || !samePosition(this.indexed, { leafId: head.leafId, boundary: head.boundary })) return null;
    const range = await this.index.page(query);
    progress?.(head.boundary.size + 1);
    if (!range) return null;
    return this.readRange(head.boundary, range, signal);
  }

  private async readRange(boundary: SessionBoundary, range: HistoryRange, signal?: AbortSignal): Promise<HistoryWindow> {
    const { entries, tools } = await this.read(boundary, range, signal);
    return { entries, pointers: range.entries,
      before: range.start > 0 ? range.entries[0]?.id ?? null : null, start: range.start, total: range.total, complete: range.complete,
      initialTurn: range.initialTurn, tools };
  }

  async close() {
    this.closed = true;
    await this.index?.close();
  }
}
