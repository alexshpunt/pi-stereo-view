import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";
import { HistorySnapshot, type SessionBoundary } from "./rpc-history-jsonl.ts";
import { readHistoryRecord } from "./rpc-history-record.ts";
import { advanceTranscriptTurn, INITIAL_TRANSCRIPT_TURN, type TranscriptTurnEvent } from "./transcript-turn.ts";
import type { Entry } from "./rpc-preview-history.ts";
import type { HistoryPointer, HistoryRange, IndexPage, IndexReply, IndexRequest, IndexState } from "./rpc-history-index.ts";

const CHUNK_COMMIT = 128;
const ANCHOR_BYTES = 4096;
type Saved = SessionBoundary & { resume: number; anchors: string; mtime: number; ctime: number };
const port = parentPort!;
function post(reply: IndexReply) { port.postMessage(reply); }

async function openIndex(file: string, root: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await lstat(root);
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 || directory.uid !== process.getuid?.()) {
    throw new Error("The history index directory is not private.");
  }
  const key = createHash("sha256").update(await realpath(file)).digest("hex");
  const path = join(root, `history-v8-${key}.sqlite`);
  const existing = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (existing && (!existing.isFile() || existing.uid !== directory.uid)) throw new Error("The history index is not private.");
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout = 2000;
    PRAGMA cache_size = -2048;
    PRAGMA temp_store = FILE;
    PRAGMA temp.cache_size = -1024;
    CREATE TABLE IF NOT EXISTS records(start INTEGER PRIMARY KEY, end INTEGER NOT NULL, type TEXT NOT NULL,
      id TEXT NOT NULL UNIQUE, parentId TEXT, turn INTEGER NOT NULL, worked INTEGER NOT NULL,
      beforeTurn INTEGER NOT NULL, beforeWork INTEGER NOT NULL, event TEXT NOT NULL,
      firstKeptId TEXT, systemMessage INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS calls(callId TEXT NOT NULL, entryId TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS call_entry ON calls(entryId);
    CREATE INDEX IF NOT EXISTS call_id ON calls(callId);
    CREATE TABLE IF NOT EXISTS results(callId TEXT NOT NULL, entryId TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE, isError INTEGER);
    CREATE INDEX IF NOT EXISTS result_id ON results(callId);
    CREATE TABLE IF NOT EXISTS saved(singleton INTEGER PRIMARY KEY CHECK (singleton = 1), dev INTEGER NOT NULL, ino INTEGER NOT NULL,
      size INTEGER NOT NULL, resume INTEGER NOT NULL, anchors TEXT NOT NULL, mtime REAL NOT NULL, ctime REAL NOT NULL);
    CREATE TEMP TABLE spine(position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE);
    CREATE TEMP TABLE turnOverrides(id TEXT PRIMARY KEY, beforeTurn INTEGER NOT NULL, beforeWork INTEGER NOT NULL);`);
  return db;
}

async function createIndex(file: string, root: string, cancelled: () => boolean) {
  const db = await openIndex(file, root);
  let key: string;
  try { key = JSON.stringify([await realpath(root), await realpath(file)]); }
  catch (error) { db.close(); throw error; }
  const insertRecord = db.prepare("INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const parentTurn = db.prepare("SELECT turn, worked FROM records WHERE id = ?");
  const insertCall = db.prepare("INSERT INTO calls VALUES (?, ?)");
  const insertResult = db.prepare("INSERT INTO results VALUES (?, ?, ?)");
  const removeAfter = db.prepare("DELETE FROM records WHERE start >= ?");
  const savedMeta = db.prepare("SELECT dev, ino, size, resume, anchors, mtime, ctime FROM saved WHERE singleton = 1");
  const save = db.prepare("INSERT OR REPLACE INTO saved VALUES (1, ?, ?, ?, ?, ?, ?, ?)");
  const locate = db.prepare("SELECT position FROM spine WHERE id = ?");
  const pageRows = db.prepare("SELECT records.id, parentId, start, end, type, COALESCE(turnOverrides.beforeTurn, records.beforeTurn) AS beforeTurn, COALESCE(turnOverrides.beforeWork, records.beforeWork) AS beforeWork FROM spine JOIN records USING (id) LEFT JOIN turnOverrides ON turnOverrides.id = records.id WHERE position >= ? ORDER BY position LIMIT ?");
  const pageCalls = db.prepare("SELECT callId, entryId FROM calls JOIN spine ON spine.id = calls.entryId WHERE position >= ? AND position < ?");
  const callCount = db.prepare("SELECT count(*) AS count FROM calls JOIN spine ON spine.id = calls.entryId WHERE callId = ?");
  const resultMatches = db.prepare("SELECT results.entryId, results.isError, records.start, records.end, records.type, records.parentId FROM results JOIN spine ON spine.id = results.entryId JOIN records ON records.id = results.entryId WHERE results.callId = ? LIMIT 2");
  const rebuildSpine = db.prepare(`WITH RECURSIVE chain(id, parentId, start, distance) AS (
      SELECT id, parentId, start, 0 FROM records WHERE id = ?
      UNION ALL SELECT parent.id, parent.parentId, parent.start, chain.distance + 1
      FROM chain JOIN records AS parent ON parent.id = chain.parentId AND parent.start < chain.start
    ) INSERT INTO spine SELECT row_number() OVER (ORDER BY distance DESC) - 1, id FROM chain`);
  const firstParent = db.prepare("SELECT parentId FROM spine JOIN records USING (id) WHERE position = 0");
  const latestCompaction = db.prepare("SELECT position, firstKeptId FROM spine JOIN records USING (id) WHERE type = 'compaction' ORDER BY position DESC LIMIT 1");
  const contextSpine = db.prepare(`CREATE TEMP TABLE contextSpine AS
    SELECT spine.id, CASE WHEN position = ? THEN -1 ELSE position END AS ordering
    FROM spine JOIN records USING (id)
    WHERE position = ? OR position > ? OR (position >= ? AND position < ? AND systemMessage = 0)`);
  const spineEvents = db.prepare("SELECT records.id, event FROM spine JOIN records USING (id) ORDER BY position");
  const updateBefore = db.prepare("INSERT INTO turnOverrides (beforeTurn, beforeWork, id) VALUES (?, ?, ?)");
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

  function record(entry: Entry, start: number, end: number) {
    const parent = entry.parentId ? parentTurn.get(entry.parentId) : undefined;
    const previous = parent ? { turn: Number(parent.turn), worked: parent.worked === 1 } : INITIAL_TRANSCRIPT_TURN;
    const next = advanceTranscriptTurn(previous, turnEvent(entry));
    insertRecord.run(start, end, entry.type, entry.id, entry.parentId, next.turn, Number(next.worked), previous.turn, Number(previous.worked),
      turnEvent(entry), entry.firstKeptEntryId ?? null, Number(entry.type === "message" && entry.message?.role === "system"));
    const message = entry.type === "message" ? entry.message : undefined;
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === "toolCall" && typeof block.id === "string" && block.id.length <= 512) insertCall.run(block.id, entry.id);
      }
    } else if (message?.role === "toolResult" && typeof message.toolCallId === "string" && message.toolCallId.length <= 512) {
      insertResult.run(message.toolCallId, entry.id, typeof message.isError === "boolean" ? Number(message.isError) : null);
    }
  }

  async function ensure({ id, leafId, boundary }: Extract<IndexRequest, { type: "ensure" }>) {
    const snapshot = await HistorySnapshot.open(file, { boundary, allowAppend: true });
    try {
      if (cancelled()) throw new Error("Index closed");
      const observed = await stat(file);
      const previous = savedMeta.get() as Saved | undefined;
      const sameVersion = previous && previous.dev === boundary.dev && previous.ino === boundary.ino && previous.size <= boundary.size
        && (previous.size < boundary.size || observed.size > boundary.size || (previous.mtime === observed.mtimeMs && previous.ctime === observed.ctimeMs))
        && previous.anchors === await anchors(snapshot, previous.size);
      const unchanged = sameVersion && previous.size === boundary.size;
      if (!unchanged) {
        const from = sameVersion ? previous.resume : 0;
        // Invalidate the old metadata before scanning; recovery after cancellation never reuses a partial update.
        transaction(() => { db.exec("DELETE FROM saved"); removeAfter.run(from); });
        let resume = from;
        let batch: { entry: Entry; start: number; end: number }[] = [];
        let batchBytes = 0;
        let scanned = 0;
        const flush = () => {
          if (!batch.length) return;
          transaction(() => {
            for (const span of batch) record(span.entry, span.start, span.end);
          });
          batch = [];
          batchBytes = 0;
        };
        for await (const span of snapshot.scan({ direction: "forward", from, onProgress: consumed => {
          post({ id, progress: from + consumed });
        } })) {
          const entry = await readHistoryRecord(snapshot, span);
          if (entry && typeof entry.type === "string" && entry.type !== "session" && typeof entry.id === "string" && entry.id &&
              (entry.parentId === null || typeof entry.parentId === "string")) {
            batch.push({ entry, ...span });
            batchBytes += span.end - span.start;
          }
          resume = span.end === boundary.size ? span.start : span.end + 1;
          if (++scanned >= CHUNK_COMMIT || batchBytes >= 1024 * 1024) {
            flush();
            scanned = 0;
            // Give other sessions and close requests a turn between bounded batches.
            await new Promise<void>(resolve => setImmediate(resolve));
            if (cancelled()) throw new Error("Index closed");
          }
        }
        flush();
        const fingerprint = await anchors(snapshot, boundary.size);
        await snapshot.verify();
        save.run(boundary.dev, boundary.ino, boundary.size, resume, fingerprint, observed.mtimeMs, observed.ctimeMs);
        indexedLeaf = undefined;
      } else post({ id, progress: boundary.size });
      if (indexedLeaf !== leafId) {
        db.exec("DELETE FROM spine; DELETE FROM turnOverrides");
        if (leafId !== null) rebuildSpine.run(leafId);
        const complete = leafId === null || firstParent.get()?.parentId === null;
        const compaction = latestCompaction.get();
        if (compaction) {
          const position = Number(compaction.position);
          const kept = typeof compaction.firstKeptId === "string" ? locate.get(compaction.firstKeptId) : undefined;
          const firstKept = kept && Number(kept.position) < position ? Number(kept.position) : position;
          transaction(() => {
            contextSpine.run(position, position, position, firstKept, position);
            db.exec(`DELETE FROM spine;
              INSERT INTO spine SELECT row_number() OVER (ORDER BY ordering) - 1, id FROM contextSpine;
              DROP TABLE contextSpine;`);
            let turn = INITIAL_TRANSCRIPT_TURN;
            for (const row of spineEvents.iterate()) {
              updateBefore.run(turn.turn, Number(turn.worked), row.id as string);
              turn = advanceTranscriptTurn(turn, row.event as TranscriptTurnEvent);
            }
          });
        }
        const count = Number(db.prepare("SELECT count(*) AS count FROM spine").get()?.count);
        state = { count, complete };
        indexedLeaf = leafId;
      }
      return state;
    } finally { await snapshot.close(); }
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
    const entries = pageRows.all(start, take) as HistoryPointer[];
    const first = entries[0];
    const initialTurn = first ? { turn: first.beforeTurn ?? 0, worked: first.beforeWork === 1 } : INITIAL_TRANSCRIPT_TURN;
    const tools = pageCalls.all(start, start + take).map(call => {
      const callId = call.callId as string;
      const entryId = call.entryId as string;
      const matches = resultMatches.all(callId);
      const ambiguous = Number(callCount.get(callId)?.count) !== 1 || matches.length > 1;
      const result = ambiguous ? undefined : matches[0];
      const resultPointer = result ? { id: result.entryId as string, type: result.type as string,
        parentId: result.parentId as string | null, start: Number(result.start), end: Number(result.end) } : undefined;
      return { callId, entryId, ambiguous, resultEntryId: result?.entryId as string | undefined, resultPointer,
        isError: typeof result?.isError === "number" ? result.isError : undefined };
    });
    return { entries, start, total, complete, initialTurn, tools };
  }

  return { ensure, page, close: () => db.close(), key };
}

type Context = {
  closed: boolean;
  cancellation: AbortController;
  index: Promise<Awaited<ReturnType<typeof createIndex>>>;
  queue: Promise<void>;
};
const contexts = new Map<number, Context>();
const fileQueues = new Map<string, Promise<void>>();

async function withFileLock<T>(key: string, context: Context, action: () => Promise<T>): Promise<T> {
  const previous = fileQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => current);
  fileQueues.set(key, tail);
  void tail.then(() => { if (fileQueues.get(key) === tail) fileQueues.delete(key); });
  let onAbort!: () => void;
  const cancelled = new Promise<void>(resolve => { onAbort = resolve; });
  context.cancellation.signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([previous, cancelled]);
    if (context.closed) throw new Error("Index closed");
    return await action();
  } finally {
    context.cancellation.signal.removeEventListener("abort", onAbort);
    release();
  }
}

type WorkerMessage = { type: "open"; client: number; file: string; root: string }
  | { client: number; request: IndexRequest | { type: "close"; id: number } };

port.on("message", (message: WorkerMessage) => {
  if ("type" in message) {
    const context: Context = { closed: false, cancellation: new AbortController(), queue: Promise.resolve(), index: undefined! };
    context.index = createIndex(message.file, message.root, () => context.closed);
    // The open may fail before the first request arrives.
    void context.index.catch(() => {});
    contexts.set(message.client, context);
    return;
  }
  const { client, request } = message;
  const context = contexts.get(client);
  if (!context) { post({ id: request.id, error: "Could not index the saved session history." }); return; }
  if (request.type === "close") {
    context.closed = true;
    context.cancellation.abort();
    contexts.delete(client);
    void context.queue.then(async () => {
      try { (await context.index).close(); } catch { /* Failed opens have nothing to close. */ }
      post({ id: request.id, result: null });
    });
    return;
  }
  // Within a session, pages always follow their corresponding committed build.
  // Different sessions run concurrently, yielding between scan batches.
  context.queue = context.queue.then(async () => {
    try {
      if (context.closed) throw new Error("Index closed");
      const index = await context.index;
      if (context.closed) throw new Error("Index closed");
      const result = await withFileLock(index.key, context, async () => {
        if (context.closed) throw new Error("Index closed");
        return request.type === "ensure" ? await index.ensure(request) : index.page(request.page);
      });
      post({ id: request.id, result });
    } catch { post({ id: request.id, error: "Could not index the saved session history." }); }
  });
});
