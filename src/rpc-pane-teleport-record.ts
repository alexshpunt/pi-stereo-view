import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type TeleportLocation = { cwd: string; session: string; [key: string]: unknown };
export type TeleportRecord = {
  version: 1;
  id: string;
  source: TeleportLocation;
  target: TeleportLocation;
  state: "prepared" | "committed" | "failed";
  error?: string;
  [key: string]: unknown;
};

const MAX_RECORD_BYTES = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function location(value: unknown): value is TeleportLocation {
  return object(value) && typeof value.cwd === "string" && isAbsolute(value.cwd) && !value.cwd.includes("\0") &&
    typeof value.session === "string" && isAbsolute(value.session) && !value.session.includes("\0");
}

function parseRecord(value: unknown): TeleportRecord {
  if (!object(value) || value.version !== 1 || typeof value.id !== "string" || !UUID.test(value.id) ||
    !location(value.source) || !location(value.target) ||
    (value.state !== "prepared" && value.state !== "committed" && value.state !== "failed") ||
    (value.error !== undefined && typeof value.error !== "string")) {
    throw new Error("Invalid teleport operation record.");
  }
  return value as TeleportRecord;
}

function privateDirectory(file: string): string {
  if (!isAbsolute(file) || resolve(file) !== file) throw new Error("Invalid teleport operation record path.");
  const directory = dirname(file);
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() || realpathSync(directory) !== directory) {
    throw new Error("Unsafe teleport operation directory.");
  }
  return directory;
}

/** Read and validate a private, persisted operation record without following a file symlink. */
export function readTeleportRecord(file: string): TeleportRecord {
  privateDirectory(file);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() || stat.size > MAX_RECORD_BYTES) {
      throw new Error("Unsafe teleport operation record.");
    }
    let value: unknown;
    try { value = JSON.parse(readFileSync(fd, "utf8")); }
    catch { throw new Error("Unreadable teleport operation record."); }
    return parseRecord(value);
  } finally {
    closeSync(fd);
  }
}

function sameIdentity(a: TeleportRecord, b: TeleportRecord): boolean {
  return a.id === b.id && a.source.cwd === b.source.cwd && a.source.session === b.source.session &&
    a.target.cwd === b.target.cwd && a.target.session === b.target.session;
}

/** Atomically replace an existing operation, retaining its immutable identity and extension fields. */
export function writeTeleportRecord(file: string, record: TeleportRecord): void {
  const directory = privateDirectory(file);
  const previous = readTeleportRecord(file);
  const next = parseRecord(record);
  if (!sameIdentity(previous, next)) throw new Error("Cannot change the teleport operation identity.");
  const data = JSON.stringify({ ...previous, ...next,
    source: { ...previous.source, ...next.source }, target: { ...previous.target, ...next.target } });
  if (Buffer.byteLength(data) > MAX_RECORD_BYTES) throw new Error("Teleport operation record is too large.");

  const temporary = join(directory, `.teleport-${randomUUID()}.tmp`);
  let renamed = false;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
    renamed = true;
    const dirFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dirFd); }
    finally { closeSync(dirFd); }
  } finally {
    if (!renamed) {
      try { unlinkSync(temporary); } catch { /* The temporary file may already be gone. */ }
    }
  }
}
