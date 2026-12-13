import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { HistorySnapshot, historyArchivePath, type SessionBoundary } from "./rpc-history-jsonl.ts";
import { readHistoryRecord } from "./rpc-history-record.ts";
import { advanceTranscriptTurn, INITIAL_TRANSCRIPT_TURN, type TranscriptTurnEvent } from "./transcript-turn.ts";
import type { Entry } from "./rpc-preview-history.ts";
import type { HistoryPointer, HistoryRange, IndexPage, IndexReply, IndexRequest, IndexState, ToolLink } from "./rpc-history-index.ts";

const CHUNK_COMMIT = 128;
const ANCHOR_BYTES = 4096;
type Saved = SessionBoundary & { resume: number; anchors: string; mtime: number; ctime: number; archive: string };
const { file, root } = workerData as { file: string; root: string };
const port = parentPort!;

async function openIndex() {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await lstat(root);
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 || directory.uid !== process.getuid?.()) {
    throw new Error("The history index directory is not private.");
  }
  const key = createHash("sha256").update(await realpath(file)).digest("hex");
  const path = join(root, `history-v5-${key}.sqlite`);
  const existing = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (existing && (!existing.isFile() || existing.uid !== directory.uid)) throw new Error("The history index is not private.");
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout = 2000;
    PRAGMA foreign_keys = ON;
    PRAGMA cache_size = -2048;
    PRAGMA temp_store = FILE;
    PRAGMA temp.cache_size = -1024;
    CREATE TABLE IF NOT EXISTS records(start INTEGER NOT NULL, end INTEGER NOT NULL, type TEXT NOT NULL,
      id TEXT PRIMARY KEY, originalId TEXT NOT NULL, parentId TEXT, source INTEGER NOT NULL, event TEXT NOT NULL,
      beforeTurn INTEGER NOT NULL, beforeWork INTEGER NOT NULL, timestamp REAL, fingerprint TEXT);
    CREATE INDEX IF NOT EXISTS record_source_start ON records(source, start);
    CREATE INDEX IF NOT EXISTS record_original ON records(originalId, source, start);
    CREATE TABLE IF NOT EXISTS calls(callId TEXT NOT NULL, entryId TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS call_entry ON calls(entryId);
    CREATE INDEX IF NOT EXISTS call_id ON calls(callId);
    CREATE TABLE IF NOT EXISTS results(callId TEXT NOT NULL, entryId TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE, isError INTEGER);
    CREATE INDEX IF NOT EXISTS result_id ON results(callId);
    CREATE INDEX IF NOT EXISTS result_entry ON results(entryId);
    CREATE TABLE IF NOT EXISTS saved(singleton INTEGER PRIMARY KEY CHECK (singleton = 1), dev INTEGER NOT NULL, ino INTEGER NOT NULL,
      size INTEGER NOT NULL, resume INTEGER NOT NULL, anchors TEXT NOT NULL, mtime REAL NOT NULL, ctime REAL NOT NULL, archive TEXT NOT NULL);
    CREATE TEMP TABLE spine(position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE);`);
  return db;
}

const db = await openIndex();
const insertRecord = db.prepare("INSERT OR IGNORE INTO records VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)");
const insertCall = db.prepare("INSERT INTO calls VALUES (?, ?)");
const insertResult = db.prepare("INSERT INTO results VALUES (?, ?, ?)");
const removeAfter = db.prepare("DELETE FROM records WHERE source = 0 AND start >= ?");
const savedMeta = db.prepare("SELECT dev, ino, size, resume, anchors, mtime, ctime, archive FROM saved WHERE singleton = 1");
const save = db.prepare("INSERT OR REPLACE INTO saved VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)");
const locate = db.prepare("SELECT position FROM spine WHERE id = ?");
const pageRows = db.prepare("SELECT id, originalId, parentId, start, end, type, source, beforeTurn, beforeWork FROM spine JOIN records USING (id) WHERE position >= ? ORDER BY position LIMIT ?");
const pageCalls = db.prepare("SELECT callId, entryId FROM calls JOIN spine ON spine.id = calls.entryId WHERE position >= ? AND position < ? LIMIT 256");
const callCount = db.prepare("SELECT count(*) AS count FROM calls JOIN spine ON spine.id = calls.entryId WHERE callId = ?");
const resultMatches = db.prepare("SELECT entryId, isError FROM results JOIN spine ON spine.id = results.entryId WHERE callId = ? LIMIT 2");
const rebuildSpine = db.prepare(`WITH RECURSIVE chain(id, parentId, source, distance) AS (
    SELECT id, parentId, source, 0 FROM records WHERE id = (
      SELECT id FROM records WHERE originalId = ? ORDER BY source, start DESC LIMIT 1
    )
    UNION ALL SELECT parent.id, parent.parentId, parent.source, chain.distance + 1
    FROM chain JOIN records AS parent ON parent.id = coalesce(
      (SELECT id FROM records WHERE originalId = chain.parentId AND source = 0 ORDER BY start DESC LIMIT 1),
      (SELECT id FROM records WHERE originalId = chain.parentId ORDER BY source, start DESC LIMIT 1)
    )
    WHERE chain.distance < (SELECT count(*) FROM records)
  ) INSERT INTO spine SELECT row_number() OVER (ORDER BY distance DESC) - 1, id FROM chain`);
const spineEvents = db.prepare("SELECT records.id, event FROM spine JOIN records USING (id) ORDER BY position");
const updateTurn = db.prepare("UPDATE records SET beforeTurn = ?, beforeWork = ? WHERE id = ?");
const firstParent = db.prepare("SELECT parentId FROM spine JOIN records USING (id) WHERE position = 0");
let state: IndexState = { count: 0, complete: false };
let indexedLeaf: string | null | undefined;

function transaction(action: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try { action(); db.exec("COMMIT"); }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}

async function anchors(snapshot: HistorySnapshot, size: number) {
  const hash = createHash("sha256");
  const first = Math.min(size, ANCHOR_BYTES);
  hash.update((await snapshot.read({ start: 0, end: first }, ANCHOR_BYTES))!);
  if (first < size) hash.update((await snapshot.read({ start: Math.max(first, size - ANCHOR_BYTES), end: size }, ANCHOR_BYTES))!);
  return hash.digest("hex");
}

function post(reply: IndexReply) { port.postMessage(reply); }

function turnEvent(entry: Entry): TranscriptTurnEvent {
  if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "custom_message" && entry.display) return "work";
  const message = entry.message;
  if (entry.type !== "message" || !message) return "none";
  if (message.role === "user") {
    const content = message.content;
    return (typeof content === "string" ? content.length :
      Array.isArray(content) && content.some(block => block?.type === "image" || block?.text)) ? "input" : "none";
  }
  if (message.role !== "assistant") return "none";
  const parts = Array.isArray(message.content) ? message.content : [];
  return message.usage || ["aborted", "error", "length"].includes(message.stopReason ?? "") ||
    parts.some(block => block?.type === "toolCall" || block?.text?.trim() || (block?.thinking?.trim() && !block.redacted)) ? "work" : "none";
}

function record(entry: Entry, start: number, end: number, source: number) {
  const time = typeof entry.message?.timestamp === "number" ? entry.message.timestamp : Date.parse(entry.timestamp ?? "");
  const timestamp = Number.isFinite(time) ? time : null;
  // Only complete records have an exact content value; previews of oversized records must never deduplicate.
  const message = entry.type === "message" ? entry.message : undefined;
  const fingerprint = end - start <= 64 * 1024 && message && timestamp !== null && message.content !== undefined
    ? createHash("sha256").update(JSON.stringify([message.role, timestamp, message.content])).digest("hex") : null;
  // Archive offsets remain stable in a snapshot and distinguish repeated IDs without changing live IDs.
  const id = source === 1 ? `archive:${start}:${createHash("sha256").update(entry.id).digest("hex")}` : entry.id;
  if (!insertRecord.run(start, end, entry.type, id, entry.id, entry.parentId, source, turnEvent(entry), timestamp, fingerprint).changes) return;
  if (message?.role === "assistant" && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block?.type === "toolCall" && typeof block.id === "string" && block.id.length <= 512) insertCall.run(block.id, id);
    }
  } else if (message?.role === "toolResult" && typeof message.toolCallId === "string" && message.toolCallId.length <= 512) {
    insertResult.run(message.toolCallId, id, typeof message.isError === "boolean" ? Number(message.isError) : null);
  }
}

let archiveBoundary: SessionBoundary | undefined;

async function ensure({ id, leafId, boundary }: Extract<IndexRequest, { type: "ensure" }>) {
  const snapshot = await HistorySnapshot.open(file, { boundary, allowAppend: true });
  let archive: HistorySnapshot | undefined;
  try {
    const archivePath = historyArchivePath(file);
    archive = await HistorySnapshot.open(archivePath, { allowAppend: true }).catch(error => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    const observed = await stat(file);
    const archiveStat = archive ? await stat(archivePath) : undefined;
    const archiveVersion = archive && archiveStat ? JSON.stringify({ ...archive.boundary,
      mtime: archiveStat.mtimeMs, ctime: archiveStat.ctimeMs, anchors: await anchors(archive, archive.boundary.size) }) : "";
    const previous = savedMeta.get() as Saved | undefined;
    const sameVersion = previous && previous.archive === archiveVersion && previous.dev === boundary.dev && previous.ino === boundary.ino && previous.size <= boundary.size
      && (previous.size < boundary.size || observed.size > boundary.size || (previous.mtime === observed.mtimeMs && previous.ctime === observed.ctimeMs))
      && previous.anchors === await anchors(snapshot, previous.size);
    const unchanged = sameVersion && previous.size === boundary.size;
    if (!unchanged) {
      const from = sameVersion ? previous.resume : 0;
      transaction(() => {
        db.exec("DELETE FROM saved");
        if (sameVersion) removeAfter.run(from);
        else db.exec("DELETE FROM records");
      });
      const scan = async (input: HistorySnapshot, source: number, start: number) => {
        let resume = start;
        let batch: { entry: Entry; start: number; end: number }[] = [];
        let batchBytes = 0;
        const flush = () => {
          if (!batch.length) return;
          transaction(() => { for (const span of batch) record(span.entry, span.start, span.end, source); });
          batch = [];
          batchBytes = 0;
        };
        for await (const span of input.scan({ direction: "forward", from: start, onProgress: consumed => {
          post({ id, progress: (source === 0 ? archive?.boundary.size ?? 0 : 0) + start + consumed });
        } })) {
          const entry = await readHistoryRecord(input, span);
          if (entry && typeof entry.type === "string" && entry.type !== "session" && typeof entry.id === "string" && entry.id &&
              (entry.parentId === null || typeof entry.parentId === "string")) {
            batch.push({ entry, ...span });
            batchBytes += span.end - span.start;
          }
          resume = span.end === input.boundary.size ? span.start : span.end + 1;
          if (batch.length >= CHUNK_COMMIT || batchBytes >= 1024 * 1024) flush();
        }
        flush();
        return resume;
      };
      if (!sameVersion && archive) await scan(archive, 1, 0);
      const resume = await scan(snapshot, 0, from);
      const fingerprint = await anchors(snapshot, boundary.size);
      await snapshot.verify();
      await archive?.verify();
      save.run(boundary.dev, boundary.ino, boundary.size, resume, fingerprint, observed.mtimeMs, observed.ctimeMs, archiveVersion);
      indexedLeaf = undefined;
    } else post({ id, progress: boundary.size + (archive?.boundary.size ?? 0) });
    archiveBoundary = archive?.boundary;
    if (indexedLeaf !== leafId) {
      db.exec("DELETE FROM spine");
      if (leafId !== null) rebuildSpine.run(leafId);
      const complete = leafId === null || firstParent.get()?.parentId === null;
      // Preserve the active branch's non-message metadata, while merging all saved messages in time order.
      // Prefer active messages when an exact content/timestamp duplicate occurs elsewhere.
      db.exec(`CREATE TEMP TABLE active AS SELECT id FROM spine;
        DELETE FROM spine;
        INSERT INTO spine
        WITH candidates AS (
          SELECT records.*, active.id IS NOT NULL AS linked FROM records LEFT JOIN active USING (id)
          WHERE records.type = 'message' OR active.id IS NOT NULL
        ), ranked AS (
          SELECT *, row_number() OVER (PARTITION BY coalesce(fingerprint, id || ':unique')
            ORDER BY linked DESC, source DESC, start) AS duplicate FROM candidates
        )
        SELECT row_number() OVER (ORDER BY timestamp IS NOT NULL, timestamp, source DESC, start) - 1, id
        FROM ranked WHERE duplicate = 1;
        DROP TABLE active;`);
      const count = Number(db.prepare("SELECT count(*) AS count FROM spine").get()?.count);
      transaction(() => {
        let turn = INITIAL_TRANSCRIPT_TURN;
        let completed = 0;
        for (const row of spineEvents.iterate()) {
          updateTurn.run(turn.turn, Number(turn.worked), row.id as string);
          turn = advanceTranscriptTurn(turn, row.event as TranscriptTurnEvent);
          if (++completed % 128 === 0) post({ id, progress: boundary.size + (archive?.boundary.size ?? 0) + completed });
        }
      });
      state = { count, complete };
      indexedLeaf = leafId;
    }
    return state;
  } finally { await archive?.close(); await snapshot.close(); }
}

function page(request: IndexPage): HistoryRange | null {
  const { count: total, complete } = state;
  const { limit } = request;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) return null;
  let start = 0;
  let take = limit;
  if (request.kind === "tail") start = Math.max(0, total - limit);
  else if (request.kind === "at") start = Math.min(total, Math.max(0, request.start));
  else if ("id" in request) {
    const pivot = locate.get(request.id)?.position;
    if (typeof pivot !== "number") return null;
    if (request.kind === "before") {
      start = Math.max(0, pivot - limit);
      take = pivot - start;
    } else if (request.kind === "after") start = pivot + 1;
    else start = Math.min(Math.max(0, total - limit), Math.max(0, pivot - Math.floor(limit / 2)));
  }
  const entries = pageRows.all(start, take).map(({ source, ...row }) => ({ ...row,
    ...(source === 1 && archiveBoundary ? { archive: archiveBoundary } : {}) })) as HistoryPointer[];
  const first = entries[0];
  const initialTurn = first ? { turn: first.beforeTurn ?? 0, worked: first.beforeWork === 1 } : INITIAL_TRANSCRIPT_TURN;
  const tools: ToolLink[] = pageCalls.all(start, start + take).map(call => {
    const callId = call.callId as string;
    const entryId = call.entryId as string;
    const matches = resultMatches.all(callId);
    const ambiguous = Number(callCount.get(callId)?.count) !== 1 || matches.length > 1;
    const result = ambiguous ? undefined : matches[0];
    return { callId, entryId, ambiguous, resultEntryId: result?.entryId as string | undefined,
      isError: typeof result?.isError === "number" ? result.isError : undefined };
  });
  return { entries, start, total, complete, initialTurn, tools };
}

let queue = Promise.resolve();
port.on("message", (request: IndexRequest) => {
  // Only one build can publish a branch at a time. Pages see a committed spine and its matching offsets.
  queue = queue.then(async () => {
    try {
      const result = request.type === "ensure" ? await ensure(request) : page(request.page);
      post({ id: request.id, result });
    } catch { post({ id: request.id, error: "Could not index the saved session history." }); }
  });
});
