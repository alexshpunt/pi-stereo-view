import { expect, it } from "vitest";
import { originalToolPayload, toolCopyChunk } from "../src/rpc-tool-payload.ts";

it("serializes exactly the original arguments, content and details", () => {
  const args = { query: "a\r\nb", flags: [true, null] };
  const content = [
    { type: "text", text: "\u001b[33mResult\u001b[0m\n " },
    { type: "image", data: "d29yZA==", mimeType: "image/png" },
  ];
  const details = { count: 2, original: "<div>💡</div>" };
  const row = { id: "m2.0", kind: "tool", name: "example", status: "failed", args } as const;
  expect(originalToolPayload({ ...row, result: { content, details } })).toBe(JSON.stringify({ args, content, details }));
  expect(originalToolPayload({ ...row, status: "queued" })).toBe(JSON.stringify({ args }));
});

it("round-trips an exact payload across an escaped surrogate boundary", () => {
  const boundary = 64 * 1024;
  const text = "x".repeat(boundary - 1) + "🐈\u001b[0m\n";
  const receive = (offset: number): ReturnType<typeof toolCopyChunk> => JSON.parse(JSON.stringify(toolCopyChunk(text, offset)));
  const first = receive(0);
  expect(first).toEqual({ text: text.slice(0, boundary), total: text.length });
  const second = receive(first.text.length);
  expect(second.total).toBe(first.total);
  expect(first.text + second.text).toBe(text);
});

it("rejects copy offsets outside the original payload", () => {
  for (const offset of [-1, 0.5, 3, 5, Infinity, "0", undefined]) {
    expect(() => toolCopyChunk("abc", offset)).toThrow();
  }
});
