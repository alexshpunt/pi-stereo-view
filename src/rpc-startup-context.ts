import { basename } from "node:path";

export const STARTUP_CONTEXT_STATUS = "stereo-startup-context";
const MAX_ENTRIES = 256;
const MAX_NAME_BYTES = 256;
const MAX_RECORD_BYTES = 64 * 1024;
const MAX_ENTRIES_BYTES = 48 * 1024;
const MAX_SESSION_LENGTH = 512;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Entry = { name: string; bytes: number };
export type StartupContext = { version: 1; sessionId: string; request: string } &
  ({ available: false } | { available: true; complete: boolean; entries: Entry[] });

const validName = (name: unknown): name is string => typeof name === "string" && name.length > 0 &&
  Buffer.byteLength(name) <= MAX_NAME_BYTES && !/[\\/\x00-\x1f\x7f]/.test(name);
const validSize = (size: unknown): size is number => typeof size === "number" && Number.isSafeInteger(size) && size >= 0;

/** Project only loaded AGENTS-file metadata, never file paths or text. */
export function startupContext(sessionId: string, request: string, options: unknown): StartupContext {
  const base = { version: 1 as const, sessionId, request };
  if (!options || typeof options !== "object" || !("contextFiles" in options) || !Array.isArray(options.contextFiles)) {
    return { ...base, available: false };
  }
  const entries: Entry[] = [];
  let complete = options.contextFiles.length <= MAX_ENTRIES;
  let encodedBytes = 0;
  for (const file of (options.contextFiles as unknown[]).slice(0, MAX_ENTRIES)) {
    if (!file || typeof file !== "object" || !("path" in file) || typeof file.path !== "string" ||
        !("content" in file) || typeof file.content !== "string") {
      complete = false;
      continue;
    }
    const name = basename(file.path);
    if (!validName(name)) { complete = false; continue; }
    const entry = { name, bytes: Buffer.byteLength(file.content) };
    encodedBytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (encodedBytes > MAX_ENTRIES_BYTES) { complete = false; continue; }
    entries.push(entry);
  }
  return { ...base, available: true, complete, entries };
}

/** Validate an untrusted, bounded status before caching it in the broker. */
export function parseStartupContext(text: string): StartupContext | null {
  if (Buffer.byteLength(text) > MAX_RECORD_BYTES) return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== "object" || !("version" in value) || value.version !== 1 ||
      !("sessionId" in value) || typeof value.sessionId !== "string" || value.sessionId.length === 0 ||
      value.sessionId.length > MAX_SESSION_LENGTH || !("request" in value) || typeof value.request !== "string" ||
      !REQUEST_ID.test(value.request) || !("available" in value)) return null;
  const base = { version: 1 as const, sessionId: value.sessionId, request: value.request };
  if (value.available === false) return { ...base, available: false };
  if (value.available !== true || !("complete" in value) || typeof value.complete !== "boolean" ||
      !("entries" in value) || !Array.isArray(value.entries) || value.entries.length > MAX_ENTRIES ||
      !value.entries.every((entry: unknown) => entry && typeof entry === "object" && "name" in entry && validName(entry.name) &&
        "bytes" in entry && validSize(entry.bytes))) return null;
  return { ...base, available: true, complete: value.complete,
    entries: value.entries.map(({ name, bytes }: Entry) => ({ name, bytes })) };
}
