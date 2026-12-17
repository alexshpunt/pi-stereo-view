import { Worker } from "node:worker_threads";
import type { HistorySpan, SessionBoundary } from "./rpc-history-jsonl.ts";
import type { HistoryIdentity } from "./rpc-history-record.ts";
import type { TranscriptTurnState } from "./transcript-turn.ts";

export const MAX_HISTORY_ENTRIES = 128;
export type HistoryPointer = HistoryIdentity & HistorySpan & { beforeTurn?: number; beforeWork?: number };
export type ToolLink = { callId: string; entryId: string; resultEntryId?: string; resultTimestamp?: number; isError?: number; ambiguous: boolean };
type IndexedToolLink = ToolLink & { resultPointer?: HistoryPointer };
export type HistoryRange = {
  entries: HistoryPointer[]; start: number; total: number; complete: boolean; initialTurn?: TranscriptTurnState; tools?: IndexedToolLink[];
};
export type IndexState = { count: number; complete: boolean };
export type IndexPage = { kind: "tail" | "oldest"; limit: number }
  | { kind: "before" | "around" | "after"; id: string; limit: number }
  | { kind: "at"; start: number; limit: number };
export type IndexCommand = { type: "ensure"; boundary: SessionBoundary; leafId: string | null } | { type: "page"; page: IndexPage };
export type IndexRequest = IndexCommand & { id: number };
export type IndexReply = { id: number } & ({ progress: number } | { result: IndexState | HistoryRange | null } | { error: string });

type Pending = { client: number; resolve(result: IndexReply & { result: unknown }): void; reject(error: Error): void; progress?: (n: number) => void };

/** A single worker hosts independent, cooperatively scheduled session indexes. */
export class RpcHistoryIndexPool {
  private readonly worker = new Worker(new URL("./rpc-history-index-worker.ts", import.meta.url), {
    execArgv: [], resourceLimits: { maxYoungGenerationSizeMb: 8 },
  });
  private pending = new Map<number, Pending>();
  private nextId = 0;
  private nextClient = 0;
  private fault?: Error;

  constructor() {
    this.worker.on("message", (reply: IndexReply) => {
      const task = this.pending.get(reply.id);
      if (!task) return;
      if ("progress" in reply) { task.progress?.(reply.progress); return; }
      this.pending.delete(reply.id);
      if ("error" in reply) task.reject(new Error(reply.error));
      else task.resolve(reply);
    });
    this.worker.on("error", () => this.fail(new Error("The saved history index could not run.")));
    this.worker.on("exit", () => this.fail(new Error("The saved history index closed.")));
  }

  private fail(error: Error) {
    this.fault ??= error;
    for (const task of this.pending.values()) task.reject(this.fault);
    this.pending.clear();
  }

  open(file: string, root: string): number {
    if (this.fault) throw this.fault;
    const client = ++this.nextClient;
    this.worker.postMessage({ type: "open", client, file, root });
    return client;
  }

  request<T>(client: number, command: IndexCommand | { type: "close" }, progress?: (n: number) => void): Promise<T> {
    if (this.fault) return Promise.reject(this.fault);
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { client, resolve: reply => resolve(reply.result as T), reject, progress });
      try { this.worker.postMessage({ client, request: { ...command, id } }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }

  async closeClient(client: number) {
    for (const [id, task] of this.pending) {
      if (task.client === client) { this.pending.delete(id); task.reject(new Error("The saved history index closed.")); }
    }
    if (!this.fault) await this.request(client, { type: "close" });
  }

  async close() {
    this.fail(new Error("The saved history index closed."));
    await this.worker.terminate();
  }
}

/** Keeps all SQLite work and its bounded page cache off the broker event loop. */
export class RpcHistoryIndex {
  private readonly pool: RpcHistoryIndexPool;
  private readonly ownsPool: boolean;
  private readonly client: number;
  private closed?: Promise<void>;

  constructor(file: string, root: string, pool?: RpcHistoryIndexPool) {
    this.pool = pool ?? new RpcHistoryIndexPool();
    this.ownsPool = !pool;
    this.client = this.pool.open(file, root);
  }

  private request<T>(command: IndexCommand, progress?: (n: number) => void): Promise<T> {
    if (this.closed) return Promise.reject(new Error("The saved history index closed."));
    return this.pool.request<T>(this.client, command, progress);
  }

  ensure(boundary: SessionBoundary, leafId: string | null, onProgress?: (bytes: number) => void) {
    return this.request<IndexState>({ type: "ensure", boundary, leafId }, onProgress);
  }

  page(page: IndexPage) {
    if (!Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > MAX_HISTORY_ENTRIES) {
      throw new RangeError("Invalid history page size.");
    }
    return this.request<HistoryRange | null>({ type: "page", page });
  }

  close() {
    return this.closed ??= (async () => {
      try { await this.pool.closeClient(this.client); }
      finally { if (this.ownsPool) await this.pool.close(); }
    })();
  }
}
