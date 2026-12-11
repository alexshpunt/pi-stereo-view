import { createHash } from "node:crypto";
import { HistorySnapshot, type SessionBoundary } from "./rpc-history-jsonl.ts";

export const HISTORY_STATUS = "stereo-history-head";
export const HISTORY_COMMAND = "herdr-stereo-history-checkpoint";
const HEAD_BYTES = 16 * 1024;
const STARTUP_RECORD_BYTES = 64 * 1024;
/** What Pi may append to a saved session while it starts, without changing its history: Herdr extensions' plain custom entries. */
const STARTUP_ENTRY_TYPES: readonly string[] = ["custom"];
const EMPTY_SESSION_ENTRY_TYPES: readonly string[] = [...STARTUP_ENTRY_TYPES, "model_change", "thinking_level_change", "session_info"];

/**
 * The entry types a startup suffix may hold above `baseLeaf`. A session without entries (a headless pane's new
 * session, LPT-2655) also gets the model, reasoning level and name Pi saves at once, because its file already exists;
 * a session with history keeps refusing them, as they would mean another model was selected than the one staged.
 */
export function startupEntryTypes(baseLeaf: string | null): readonly string[] {
  return baseLeaf === null ? EMPTY_SESSION_ENTRY_TYPES : STARTUP_ENTRY_TYPES;
}
const PHASES = ["startup", "requested", "turn", "settled", "compaction", "tree"] as const;

type StartupProof = { baseLeaf: string | null; count: number; digest: string };
export type HistoryHead = {
  version: 1;
  phase: typeof PHASES[number];
  sequence: number;
  sessionId: string;
  leafId: string | null;
  boundary: SessionBoundary | null;
  proof?: StartupProof | null;
  request?: string;
};

type LinkedEntry = { id: string; type: string; parentId: string | null };
const isInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const isEntryId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512;
const isLeaf = (value: unknown): value is string | null => value === null || isEntryId(value);

export function parseHistoryHead(text: string): HistoryHead | null {
  if (Buffer.byteLength(text) > HEAD_BYTES) return null;
  let value: HistoryHead;
  try { value = JSON.parse(text); } catch { return null; }
  if (value?.version !== 1 || !PHASES.includes(value.phase) || !isInteger(value.sequence) || value.sequence === 0 ||
      !isEntryId(value.sessionId) || !isLeaf(value.leafId)) return null;
  const { boundary, request, proof } = value;
  if (boundary !== null && (!boundary || !isInteger(boundary.dev) || !isInteger(boundary.ino) || !isInteger(boundary.size))) return null;
  if (request !== undefined && !isEntryId(request)) return null;
  if (proof != null && (!isLeaf(proof.baseLeaf) || !isInteger(proof.count) ||
      typeof proof.digest !== "string" || !/^[0-9a-f]{64}$/.test(proof.digest))) return null;
  return value;
}

/** Digest the bytes Pi would persist, newest first. Startup-only custom data never enters the wire packet. */
export function startupHistoryProof(baseLeaf: string | null, leafId: string | null, lookup: (id: string) => LinkedEntry | undefined): StartupProof | null {
  const hash = createHash("sha256");
  let count = 0;
  let id = leafId;
  // Brent's cycle detection avoids allocating an ID set even with an invalid, long suffix.
  let checkpoint = id;
  let interval = 1;
  let steps = 0;
  while (id !== baseLeaf) {
    // Without a base leaf the suffix runs down to the first entry, whose parent is null.
    if (!id) return null;
    const entry = lookup(id);
    if (!entry || entry.id !== id || !startupEntryTypes(baseLeaf).includes(entry.type)) return null;
    try {
      let budget = STARTUP_RECORD_BYTES;
      const line = JSON.stringify(entry, (key, value: unknown) => {
        // Bound stringify's allocation even if an extension appends a large custom value at startup.
        budget -= 8 + Buffer.byteLength(key) + (typeof value === "string" ? Buffer.byteLength(value) : 0);
        if (budget < 0) throw new RangeError("Custom startup record is too large to verify.");
        return value;
      }) + "\n";
      if (Buffer.byteLength(line) > STARTUP_RECORD_BYTES) return null;
      hash.update(line);
    } catch { return null; }
    count++;
    id = entry.parentId;
    if (id === checkpoint) return null;
    if (++steps === interval) {
      checkpoint = id;
      interval *= 2;
      steps = 0;
    }
  }
  if (baseLeaf !== null && !lookup(baseLeaf)) return null;
  return { baseLeaf, count, digest: hash.digest("hex") };
}

/** Keep the staged writer boundary and allow only byte-for-byte, in-memory-and-persisted custom suffixes. */
export async function verifyStartupHistory(file: string, staged: SessionBoundary, leaf: string | null, head: HistoryHead) {
  const { boundary, proof } = head;
  if (!boundary || !proof || proof.baseLeaf !== leaf || (proof.count === 0) !== (leaf === head.leafId) ||
      boundary.dev !== staged.dev || boundary.ino !== staged.ino || boundary.size < staged.size ||
      proof.count > boundary.size - staged.size) return false;
  const snapshot = await HistorySnapshot.open(file, { boundary, allowAppend: true }).catch(() => null);
  if (!snapshot) return false;
  try {
    const hash = createHash("sha256");
    const bytes = boundary.size - staged.size;
    let count = 0;
    let start = boundary.size;
    if (bytes > 0) {
      for await (const span of snapshot.scan({ direction: "reverse", maxBytes: bytes + 1 })) {
        if (span.start < staged.size || span.end + 1 !== start || ++count > proof.count) return false;
        const line = await snapshot.read({ start: span.start, end: span.end + 1 }, STARTUP_RECORD_BYTES);
        if (!line || line.at(-1) !== 0x0a) return false;
        hash.update(line);
        start = span.start;
        if (start === staged.size) break;
      }
    }
    return start === staged.size && count === proof.count && hash.digest("hex") === proof.digest;
  } catch { return false; }
  finally { await snapshot.close(); }
}
