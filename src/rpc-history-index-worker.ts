import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { HistorySnapshot, type SessionBoundary } from "./rpc-history-jsonl.ts";
import { readHistoryIdentity } from "./rpc-history-record.ts";
import type { HistoryPointer, HistoryRange, IndexPage, IndexReply, IndexRequest, IndexState } from "./rpc-history-index.ts";

const CHUNK_COMMIT = 128;
const ANCHOR_BYTES = 4096;
type Saved = SessionBoundary & { resume: number; anchors: string; mtime: number; ctime: number };
const { file, root } = workerData as { file: string; root: string };
const port = parentPort!;

async function openIndex() {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await lstat(root);
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 || directory.uid !== process.getuid?.()) {
    throw new Error("The history index directory is not private.");
  }
  const key = createHash("sha256").update(await realpath(file)).digest("hex");
  const path = join(root, `history-v1-${key}.sqlite`);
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
      id TEXT NOT NULL UNIQUE, parentId TEXT);
    CREATE TABLE IF NOT EXISTS saved(singleton INTEGER PRIMARY KEY CHECK (singleton = 1), dev INTEGER NOT NULL, ino INTEGER NOT NULL,
      size INTEGER NOT NULL, resume INTEGER NOT NULL, anchors TEXT NOT NULL, mtime REAL NOT NULL, ctime REAL NOT NULL);
    CREATE TEMP TABLE spine(position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE);`);
  return db;
}

const db = await openIndex();
const insertRecord = db.prepare("INSERT INTO records (start, end, type, id, parentId) VALUES (?, ?, ?, ?, ?)");
const removeAfter = db.prepare("DELETE FROM records WHERE start >= ?");
const savedMeta = db.prepare("SELECT dev, ino, size, resume, anchors, mtime, ctime FROM saved WHERE singleton = 1");
const save = db.prepare("INSERT OR REPLACE INTO saved VALUES (1, ?, ?, ?, ?, ?, ?, ?)");
const locate = db.prepare("SELECT position FROM spine WHERE id = ?");
const pageRows = db.prepare("SELECT records.* FROM spine JOIN records USING (id) WHERE position >= ? ORDER BY position LIMIT ?");
const rebuildSpine = db.prepare(`WITH RECURSIVE chain(id, parentId, start, distance) AS (
    SELECT id, parentId, start, 0 FROM records WHERE id = ?
    UNION ALL SELECT parent.id, parent.parentId, parent.start, chain.distance + 1
    FROM chain JOIN records AS parent ON parent.id = chain.parentId AND parent.start < chain.start
  ) INSERT INTO spine SELECT row_number() OVER (ORDER BY distance DESC) - 1, id FROM chain`);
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

async function ensure({ id, leafId, boundary }: Extract<IndexRequest, { type: "ensure" }>) {
  const snapshot = await HistorySnapshot.open(file, { boundary, allowAppend: true });
  try {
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
      let batch: HistoryPointer[] = [];
      const flush = () => {
        if (!batch.length) return;
        transaction(() => {
          for (const span of batch) insertRecord.run(span.start, span.end, span.type, span.id, span.parentId);
        });
        batch = [];
      };
      for await (const span of snapshot.scan({ direction: "forward", from, onProgress: consumed => {
        post({ id, progress: from + consumed });
      } })) {
        const identity = await readHistoryIdentity(snapshot, span);
        if (identity) batch.push({ ...identity, ...span });
        resume = span.end === boundary.size ? span.start : span.end + 1;
        if (batch.length >= CHUNK_COMMIT) flush();
      }
      flush();
      const fingerprint = await anchors(snapshot, boundary.size);
      await snapshot.verify();
      save.run(boundary.dev, boundary.ino, boundary.size, resume, fingerprint, observed.mtimeMs, observed.ctimeMs);
      indexedLeaf = undefined;
    } else post({ id, progress: boundary.size });
    if (indexedLeaf !== leafId) {
      db.exec("DELETE FROM spine");
      const count = leafId === null ? 0 : Number(rebuildSpine.run(leafId).changes);
      state = { count, complete: leafId === null || firstParent.get()?.parentId === null };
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
  return { entries: pageRows.all(start, take) as HistoryPointer[], start, total, complete };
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
