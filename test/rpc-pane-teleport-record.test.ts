import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTeleportRecord, writeTeleportRecord, type TeleportRecord } from "../src/rpc-pane-teleport-record.ts";

let dir: string;
let file: string;
const record: TeleportRecord = {
  version: 1,
  id: "2eb4db1c-825b-4a43-92a1-90c0f120977e",
  source: { cwd: "/source", session: "/sessions/source.jsonl" },
  target: { cwd: "/target", session: "/sessions/target.jsonl" },
  state: "prepared",
  extension: { transition: 7 },
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "stereo-teleport-record-"));
  file = join(dir, "operation.json");
  writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("teleport operation record", () => {
  it("reads a prepared operation and durably replaces it without discarding extension fields", () => {
    const initial = readTeleportRecord(file);
    expect(initial).toEqual(record);
    writeTeleportRecord(file, { ...initial, state: "committed" });
    const updated = readTeleportRecord(file);
    expect(updated).toEqual({ ...record, state: "committed" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(updated);
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
  });

  it("preserves fields it does not understand when replacing an operation", () => {
    const { extension: _extension, ...known } = record;
    writeTeleportRecord(file, { ...known, state: "failed", error: "failure" });
    expect(readTeleportRecord(file)).toEqual({ ...record, state: "failed", error: "failure" });
  });

  it.each([
    { ...record, version: 2 },
    { ...record, id: "not-a-uuid" },
    { ...record, source: { ...record.source, cwd: "relative" } },
    { ...record, target: { ...record.target, session: "relative" } },
    { ...record, state: "unknown" },
    { ...record, error: 42 },
    null,
    [],
  ])("rejects malformed or unsupported record %#", invalid => {
    writeFileSync(file, JSON.stringify(invalid));
    expect(() => readTeleportRecord(file)).toThrow();
  });

  it("rejects changes to the immutable operation identity", () => {
    expect(() => writeTeleportRecord(file, { ...record, target: { ...record.target, cwd: "/elsewhere" } })).toThrow();
    expect(readTeleportRecord(file)).toEqual(record);
  });

  it("refuses relative paths, symlinks, and files or directories accessible to other users", () => {
    expect(() => readTeleportRecord("operation.json")).toThrow();
    const link = join(dir, "link.json");
    symlinkSync(file, link);
    expect(() => readTeleportRecord(link)).toThrow();
    expect(() => writeTeleportRecord(link, { ...record, state: "committed" })).toThrow();
    chmodSync(file, 0o644);
    expect(() => readTeleportRecord(file)).toThrow();
    chmodSync(file, 0o600);
    chmodSync(dir, 0o755);
    expect(() => readTeleportRecord(file)).toThrow();
  });
});
