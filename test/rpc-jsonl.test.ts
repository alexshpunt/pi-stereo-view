import { once } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { receiveLines } from "../src/rpc-jsonl.ts";

it("decodes UTF-8 across chunks and delivers records in order, not an unterminated tail", async () => {
  const stream = new PassThrough();
  const lines: string[] = [];
  const invalid = vi.fn();
  receiveLines(stream, 3, line => lines.push(line), invalid);
  const ended = once(stream, "end");
  const character = Buffer.from("🐈");
  stream.write(character.subarray(0, 2));
  stream.write(character.subarray(2));
  stream.write("x\nA\n\nB");
  stream.end("C\nend");
  await ended;
  expect(lines).toEqual(["🐈x", "A", "", "BC"]);
  expect(invalid).not.toHaveBeenCalled();
});

it.each(["d", "d\n"])("rejects a fragmented oversized line without delivering later records (%j)", async last => {
  const stream = new PassThrough();
  const lines: string[] = [];
  const invalid = vi.fn();
  receiveLines(stream, 3, line => lines.push(line), invalid);
  const ended = once(stream, "end");
  stream.write("ok\nab");
  stream.write("c");
  expect(invalid).not.toHaveBeenCalled();
  stream.write(last);
  stream.end("\nok\n");
  await ended;
  expect(lines).toEqual(["ok"]);
  expect(invalid).toHaveBeenCalledOnce();
});
