import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
// The same source is staged into the supervisor before the Pi process is replaced.
// @ts-expect-error The staged JavaScript has no separate declarations.
import { createPaneSpool } from "../src/rpc-pane-spool.mjs";

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function fixture(quota = 1024) {
  const parent = fs.mkdtempSync(path.join(tmpdir(), "pane-spool-test-"));
  directories.push(parent);
  return { parent, spool: createPaneSpool(fs, path, crypto, parent, process.getuid?.(), quota) };
}
const record = (value: string) => Buffer.from(JSON.stringify({ value }) + "\n");

test("replays complete ordered records and acknowledges only a contiguous prefix", () => {
  const { spool } = fixture();
  expect(fs.statSync(spool.directory).mode & 0o777).toBe(0o700);
  expect(spool.append(record("first"))).toBe(1);
  expect(spool.append(record("второй"))).toBe(2);
  expect([...spool.replay(1)].map((item: { sequence: number; record: Buffer }) => [item.sequence, item.record.toString()]))
    .toEqual([[1, record("first").toString()], [2, record("второй").toString()]]);
  expect(fs.readdirSync(spool.directory).every(name => (fs.statSync(path.join(spool.directory, name)).mode & 0o777) === 0o600)).toBe(true);
  spool.ack(1);
  spool.ack(1);
  expect([...spool.replay(1)].map((item: { sequence: number }) => item.sequence)).toEqual([1, 2]);
  expect(() => spool.release(2)).toThrow();
  spool.release(1);
  expect(() => [...spool.replay(1)]).toThrow();
  expect([...spool.replay(2)].map((item: { sequence: number }) => item.sequence)).toEqual([2]);
  expect(() => spool.ack(3)).toThrow();
  expect(spool.append(record("third"))).toBe(3);
  spool.ack(3);
  expect([...spool.replay(4)]).toEqual([]);
});

test("quota failure retains all records and capacity returns after acknowledgement", () => {
  const one = record("one");
  const { spool } = fixture(one.length);
  spool.append(one);
  expect(() => spool.append(one)).toThrow(expect.objectContaining({ code: "SPOOL_QUOTA" }));
  expect([...spool.replay(1)][0].record).toEqual(one);
  spool.ack(1);
  expect(() => spool.append(one)).toThrow(expect.objectContaining({ code: "SPOOL_QUOTA" }));
  expect([...spool.replay(1)][0].record).toEqual(one);
  spool.release(1);
  expect(spool.append(one)).toBe(2);
});

test("live quota increases are idempotent and never lower capacity", () => {
  const one = record("one");
  const { spool } = fixture(one.length);
  spool.increaseQuota(one.length * 2);
  spool.increaseQuota(one.length);
  spool.increaseQuota(one.length * 2);
  spool.append(one);
  spool.append(one);
  expect(() => spool.append(one)).toThrow(expect.objectContaining({ code: "SPOOL_QUOTA" }));
  for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => spool.increaseQuota(invalid)).toThrow();
  }
});
test("refuses invalid framing and detects missing or altered data instead of replaying a gap", () => {
  const { spool } = fixture();
  for (const bad of [Buffer.from("{}"), Buffer.from("{}\n{}\n"), Buffer.from("not json\n"), Buffer.from([0xff, 0x0a])]) {
    expect(() => spool.append(bad)).toThrow(expect.objectContaining({ code: "SPOOL_RECORD" }));
  }
  expect(spool.append(record("valid"))).toBe(1);
  const file = path.join(spool.directory, fs.readdirSync(spool.directory)[0]);
  fs.writeFileSync(file, record("other"));
  expect(() => [...spool.replay(1)]).toThrow(expect.objectContaining({ code: "SPOOL_GAP" }));
});

test("a missing record is reported as a replay gap", () => {
  const { spool } = fixture();
  spool.append(record("one"));
  fs.unlinkSync(path.join(spool.directory, fs.readdirSync(spool.directory)[0]));
  expect(() => [...spool.replay(1)]).toThrow(expect.objectContaining({ code: "SPOOL_GAP" }));
});

test("replay has a fixed upper boundary when records arrive during iteration", () => {
  const { spool } = fixture();
  spool.append(record("one"));
  const replay = spool.replay(1);
  expect(replay.next().value.sequence).toBe(1);
  spool.append(record("two"));
  expect(replay.next().done).toBe(true);
  expect([...spool.replay(2)].map((item: { sequence: number }) => item.sequence)).toEqual([2]);
});

test("disk-full append can be retried after a partial write without a gap or duplicate", () => {
  const { parent } = fixture();
  let first = true;
  const storage = { ...fs, writeFileSync(fd: number, bytes: Buffer) {
    if (first) {
      first = false;
      fs.writeSync(fd, bytes.subarray(0, 3));
      throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
    }
    fs.writeFileSync(fd, bytes);
  } };
  const spool = createPaneSpool(storage, path, crypto, parent, process.getuid?.(), 1024);
  const one = record("one");
  expect(() => spool.append(one)).toThrow(expect.objectContaining({ code: "SPOOL_SPACE" }));
  expect(fs.readdirSync(spool.directory)).toEqual([]);
  expect([...spool.replay(1)]).toEqual([]);
  expect(spool.append(one)).toBe(1);
  expect([...spool.replay(1)].map((item: { record: Buffer }) => item.record)).toEqual([one]);
});
test("a disk-full write with failed cleanup permanently fences the spool", () => {
  const { parent } = fixture();
  const storage = { ...fs,
    writeFileSync(fd: number, bytes: Buffer) {
      fs.writeSync(fd, bytes.subarray(0, 3));
      throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
    },
    unlinkSync() { throw Object.assign(new Error("Cleanup failed"), { code: "EIO" }); },
  };
  const spool = createPaneSpool(storage, path, crypto, parent, process.getuid?.(), 1024);
  expect(() => spool.append(record("one"))).toThrow(expect.objectContaining({ code: "SPOOL_IO" }));
  expect(() => spool.append(record("two"))).toThrow(expect.objectContaining({ code: "SPOOL_IO" }));
});
test("reports disk failures and never treats subsequent writes as safely recorded", () => {
  const { parent, spool } = fixture();
  spool.append(record("first"));
  fs.renameSync(spool.directory, path.join(parent, "moved"));
  expect(() => spool.append(record("second"))).toThrow(expect.objectContaining({ code: "SPOOL_IO" }));
  fs.renameSync(path.join(parent, "moved"), spool.directory);
  expect(() => spool.append(record("third"))).toThrow(expect.objectContaining({ code: "SPOOL_IO" }));
});
