import { Worker } from "node:worker_threads";
import type { HistorySpan, SessionBoundary } from "./rpc-history-jsonl.ts";
import type { HistoryIdentity } from "./rpc-history-record.ts";
import type { TranscriptTurnState } from "./transcript-turn.ts";

export const MAX_HISTORY_ENTRIES = 128;
export type HistoryPointer = HistoryIdentity & HistorySpan & { originalId?: string; beforeTurn?: number; beforeWork?: number };
export type ToolLink = { callId: string; entryId: string; resultEntryId?: string; isError?: number; ambiguous: boolean };
export type HistoryRange = {
  entries: HistoryPointer[]; start: number; total: number; complete: boolean; initialTurn?: TranscriptTurnState; tools?: ToolLink[];
};
export type IndexState = { count: number; complete: boolean };
export type IndexPage = { kind: "tail" | "oldest"; limit: number }
  | { kind: "before" | "around" | "after"; id: string; limit: number }
  | { kind: "at"; start: number; limit: number };
export type IndexCommand = { type: "ensure"; boundary: SessionBoundary; leafId: string | null } | { type: "page"; page: IndexPage };
export type IndexRequest = IndexCommand & { id: number };
export type IndexReply = { id: number } & ({ progress: number } | { result: IndexState | HistoryRange | null } | { error: string });

type Pending = { resolve(result: IndexReply & { result: unknown }): void; reject(error: Error): void; progress?: (n: number) => void };

/** Keeps all SQLite work and its bounded page cache off the broker event loop. */
export class RpcHistoryIndex {
  private readonly worker: Worker;
  private pending = new Map<number, Pending>();
  private id = 0;
  private fault?: Error;

  constructor(file: string, root: string) {
    this.worker = new Worker(new URL("./rpc-history-index-worker.ts", import.meta.url), {
      workerData: { file, root }, execArgv: [],
      // Scanning produces many short-lived strings. Keep the nursery small
      // rather than allowing a larger replay to grow this isolate's heap.
      resourceLimits: { maxYoungGenerationSizeMb: 8 },
    });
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

  private async request<T>(command: IndexCommand, progress?: (n: number) => void): Promise<T> {
    if (this.fault) throw this.fault;
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: reply => resolve(reply.result as T), reject, progress });
      try { this.worker.postMessage({ ...command, id } satisfies IndexRequest); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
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

  async close() {
    this.fail(new Error("The saved history index closed."));
    await this.worker.terminate();
  }
}
