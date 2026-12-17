import { MAX_HISTORY_ENTRIES, type HistoryPointer } from "./rpc-history-index.ts";
import { HistorySnapshot, type SessionBoundary } from "./rpc-history-jsonl.ts";
import { readHistoryIdentity } from "./rpc-history-record.ts";

const TAIL_SCAN_BYTES = 2 * 1024 * 1024;
type TailOptions = { limit?: number; maxBytes?: number; signal?: AbortSignal; onProgress?: (bytes: number) => void };

/** Read the reachable suffix around the writer's actual leaf, not a physical suffix of unrelated branches. */
export async function historyTail(file: string, boundary: SessionBoundary, leafId: string | null, {
  limit = MAX_HISTORY_ENTRIES, maxBytes = TAIL_SCAN_BYTES, signal, onProgress,
}: TailOptions = {}) {
  const entries: HistoryPointer[] = [];
  if (!leafId) return { entries, before: null };
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY_ENTRIES) throw new RangeError("Invalid history tail size.");
  let before: string | null = leafId;
  const snapshot = await HistorySnapshot.open(file, { boundary, allowAppend: true });
  try {
    for await (const span of snapshot.scan({ direction: "reverse", maxBytes, signal, onProgress })) {
      const identity = await readHistoryIdentity(snapshot, span, signal);
      if (identity?.id !== before) continue;
      entries.push({ ...identity, ...span });
      before = identity.parentId;
      if (before === null || entries.length === limit) break;
    }
  } finally { await snapshot.close(); }
  return { entries: entries.reverse(), before };
}
