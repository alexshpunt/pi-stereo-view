import { createHash } from "node:crypto";
import { HistorySnapshot, type SessionBoundary } from "./rpc-history-jsonl.ts";
import { SHARED_PANE_MAX_PI_LINE_BYTES } from "./rpc-pane-broker-contract.ts";

export const HISTORY_STATUS = "stereo-history-head";
export const HISTORY_COMMAND = "herdr-stereo-history-checkpoint";
const HEAD_BYTES = 16 * 1024;
const STARTUP_RECORD_BYTES = 64 * 1024;
// Model and thinking records are proved here; the broker validates their values against the staged selection.
const STARTUP_ENTRY_TYPES: readonly string[] = ["custom", "model_change", "thinking_level_change"];
/**
 * Headless startup can also run extension-triggered turns before the checkpoint. A terminal switch
 * must retain the staged selection and continues to reject these entries.
 */
const HEADLESS_STARTUP_ENTRY_TYPES: readonly string[] = [
  ...STARTUP_ENTRY_TYPES, "session_info", "message", "custom_message",
];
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
export function startupHistoryProof(baseLeaf: string | null, leafId: string | null, lookup: (id: string) => LinkedEntry | undefined,
  headless = false): StartupProof | null {
  const allowed = headless ? HEADLESS_STARTUP_ENTRY_TYPES : STARTUP_ENTRY_TYPES;
  const maxRecordBytes = headless ? SHARED_PANE_MAX_PI_LINE_BYTES : STARTUP_RECORD_BYTES;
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
    if (!entry || entry.id !== id || !allowed.includes(entry.type)) return null;
    try {
      let budget = maxRecordBytes;
      const line = JSON.stringify(entry, (key, value: unknown) => {
        // Bound stringify's allocation even if an extension appends a large custom value at startup.
        budget -= 8 + Buffer.byteLength(key) + (typeof value === "string" ? Buffer.byteLength(value) : 0);
        if (budget < 0) throw new RangeError("Custom startup record is too large to verify.");
        return value;
      }) + "\n";
      if (Buffer.byteLength(line) > maxRecordBytes) return null;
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

/** Keep the staged writer boundary and accept only the exact suffix proven from Pi's in-memory ancestry. */
export async function verifyStartupHistory(file: string, staged: SessionBoundary, leaf: string | null, head: HistoryHead,
  headless = false, selection?: { model: { provider: string; id: string } | undefined; stagedModel: string; thinking: string }) {
  const { boundary, proof } = head;
  const maxRecordBytes = headless ? SHARED_PANE_MAX_PI_LINE_BYTES : STARTUP_RECORD_BYTES;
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
        const line = await snapshot.read({ start: span.start, end: span.end + 1 }, maxRecordBytes);
        if (!line || line.at(-1) !== 0x0a) return false;
        if (!headless) {
          const entry = JSON.parse(line.toString("utf8"));
          if (entry?.type === "model_change") {
            // The flattened staged key cannot prove a provider/model boundary when either part contains a slash.
            if (!selection?.model || selection.stagedModel.indexOf("/") !== selection.stagedModel.lastIndexOf("/") ||
                entry.provider !== selection.model.provider || entry.modelId !== selection.model.id) return false;
          } else if (entry?.type === "thinking_level_change") {
            if (!selection || entry.thinkingLevel !== selection.thinking) return false;
          } else if (entry?.type !== "custom") return false;
        }
        hash.update(line);
        start = span.start;
        if (start === staged.size) break;
      }
    }
    return start === staged.size && count === proof.count && hash.digest("hex") === proof.digest;
  } catch { return false; }
  finally { await snapshot.close(); }
}
