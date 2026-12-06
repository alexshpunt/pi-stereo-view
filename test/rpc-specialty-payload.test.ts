import { expect, test } from "vitest";
import type { ToolRow } from "../src/rpc-preview-history.ts";
import { exactSpecialtyField, previewSpecialty, requestedTool } from "../src/rpc-specialty-payload.ts";
import { compactToolPreview, originalToolPayload, toolCopyChunk } from "../src/rpc-tool-payload.ts";

const row = (name: string, args: unknown, details?: unknown): ToolRow => ({
  id: name, kind: "tool", status: "completed", name, args,
  result: { content: [{ type: "text", text: "result" }], details },
});
const register = () => undefined;

test.each(["bash", "codemode"])("%s projects Result details using the generic preview cap", name => {
  const details = { count: 2, tags: ["result"], first: "a".repeat(60_000), second: "b".repeat(60_000), third: "c".repeat(60_000) };
  const tool = row(name, {}, details);
  const projection = previewSpecialty(tool, register);
  const budgeted = compactToolPreview({ args: {}, details });
  expect(budgeted.truncated).toBe(true);
  expect(JSON.stringify(projection?.details) === JSON.stringify(budgeted.details)).toBe(true);
  expect(projection?.terminal?.truncated ?? projection?.truncated).toBeUndefined();
  expect(originalToolPayload(tool)).toBe(JSON.stringify({ args: {}, content: tool.result?.content, details }));
  expect(previewSpecialty(row(name, {}, null), register)?.details).toBeNull();
  expect(previewSpecialty(row(name, {}), register)?.details).toBeUndefined();
});

test("Code mode projects bounded non-source arguments without changing Copy", () => {
  const code = "text(1)";
  const options = { timeoutSeconds: 30, tags: ["test"], description: "π".repeat(40_000) };
  const args = { code, source: "source alias", script: "script alias", ...options };
  const tool = row("codemode", args);
  const budgeted = compactToolPreview({ args: options });
  const projection = previewSpecialty(tool, register);
  expect(budgeted.truncated).toBe(true);
  expect(projection?.source).toBe(code);
  expect(JSON.stringify(projection?.args) === JSON.stringify(budgeted.args)).toBe(true);
  expect(exactSpecialtyField(tool, "source")).toBe(code);
  expect(originalToolPayload(tool)).toBe(JSON.stringify({ args, content: tool.result?.content }));
  expect(previewSpecialty(row("codemode", { code }), register)?.args).toBeUndefined();
});

const uuid = "7ee04461-4db4-4e27-ba41-79fc91a5a9e3";
const envelope = `<system-result note="Internal reference; not part of the file. Do not edit."><uuid>${uuid}</uuid></system-result>`;

test.each(["read", "bash", "codemode"])("%s copies all original Result details through the same field for top-level and nested calls", name => {
  const block = "   ".repeat(24_000);
  const details = { count: 40, extra: [false, null, block], literal: envelope + "\n" };
  const expected = `{
  "count": 40,
  "extra": [
    false,
    null,
    "${block}"
  ],
  "literal": ${JSON.stringify(envelope + "\n")}
}`;
  const tool = row(name, {}, details);
  const child = { ...tool, id: "child", parent: "parent", depth: 0 };
  const root = row("codemode", {});
  const parent = { ...root, id: child.parent, nested: { root: child.parent, calls: [child] } };
  for (const call of [requestedTool(tool, undefined), requestedTool(parent, child.id)]) {
    if (!call) throw new Error("Missing tool result");
    const text = exactSpecialtyField(call, "details");
    if (text === undefined) throw new Error("Missing Result details");
    const first = toolCopyChunk(text, 0);
    expect(first.total).toBe(expected.length);
    expect(first.text.length).toBeLessThan(expected.length);
    const next = toolCopyChunk(text, first.text.length);
    expect(first.text + next.text).toBe(expected);
  }
});

test.each([
  { details: {}, expected: "{}" },
  { details: [], expected: "[]" },
  { details: false, expected: "false" },
  { details: 0, expected: "0" },
  { details: "", expected: '""' },
  { details: null, expected: undefined },
  { details: undefined, expected: undefined },
])("Result details Copy returns $expected for $details", ({ details, expected }) => {
  const tool = row("read", {}, details);
  expect(exactSpecialtyField(tool, "details")).toBe(expected);
});
