import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
// @ts-expect-error Sources are staged into the supervisor.
import { createPaneSpool } from "../src/rpc-pane-spool.mjs";
// @ts-expect-error Sources are staged into the supervisor.
import { createPaneJournal } from "../src/rpc-pane-journal.mjs";
// @ts-expect-error Sources are staged into the supervisor.
import { createPaneStream } from "../src/rpc-pane-stream.mjs";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture(maxBytes = 100, quota = 4096) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "pane-stream-"));
  roots.push(root);
  const spool = createPaneSpool(fs, path, crypto, root, process.getuid?.(), quota);
  const journal = createPaneJournal(spool, "e", "session");
  const output: Array<{ sequence: number; raw: string }> = [];
  const stream = createPaneStream(journal, maxBytes, (position: { sequence: number }, raw: Buffer) => {
    output.push({ sequence: position.sequence, raw: raw.toString() });
  });
  return { stream, journal, output };
}

test("journals split UTF-8 records and multiple records before delivering them", () => {
  const { stream, journal, output } = fixture();
  const bytes = Buffer.from('{"type":"agent_start","text":"ёж"}\n{"type":"agent_end"}\n');
  for (const byte of bytes) stream.write(Buffer.from([byte]));
  stream.end();
  expect(output).toEqual([{ sequence: 1, raw: '{"type":"agent_start","text":"ёж"}' },
    { sequence: 2, raw: '{"type":"agent_end"}' }]);
  expect([...journal.replay({ epoch: "e", sequence: 0 })].map((r: { sequence: number }) => r.sequence)).toEqual([1, 2]);
});

test("backpressures a full spool without losing the blocked record or the rest of the chunk", () => {
  const { stream, journal, output } = fixture(100, 38);
  expect(stream.write(Buffer.from('{"type":"x","n":1}\n{"type":"x","n":2}\n{"type":"x","n":3}\n{"type":"x","n":4}\n'))).toBe(false);
  expect(output.map(row => row.raw)).toEqual(['{"type":"x","n":1}', '{"type":"x","n":2}']);
  expect(() => stream.write(Buffer.from('{}\n'))).toThrow();
  journal.ack({ epoch: "e", sequence: 2 });
  expect(stream.resume()).toBe(true);
  expect(output.map(row => row.raw)).toEqual(['{"type":"x","n":1}', '{"type":"x","n":2}', '{"type":"x","n":3}', '{"type":"x","n":4}']);
  expect(journal.position().sequence).toBe(4);
  stream.end();
});

test("fails closed instead of waiting forever when a single record exceeds the spool quota", () => {
  const { stream, output } = fixture(100, 8);
  expect(() => stream.write(Buffer.from('{"type":"x"}\n'))).toThrow();
  expect(output).toEqual([]);
});
test("fails closed on oversized, malformed and incomplete records", () => {
  const large = fixture(4);
  expect(() => large.stream.write(Buffer.from('{"abc":'))).toThrow();
  expect(() => large.stream.write(Buffer.from('{}\n'))).toThrow();
  expect(large.output).toEqual([]);
  const malformed = fixture();
  expect(() => malformed.stream.write(Buffer.from('invalid\n'))).toThrow();
  expect(malformed.output).toEqual([]);
  const partial = fixture();
  partial.stream.write(Buffer.from('{"type":"response"}'));
  expect(() => partial.stream.end()).toThrow();
  expect(partial.journal.position().sequence).toBe(0);
});
