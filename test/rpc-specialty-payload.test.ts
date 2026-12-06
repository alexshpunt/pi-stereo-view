import { expect, test } from "vitest";
import type { ToolRow } from "../src/rpc-preview-history.ts";
import { exactSpecialtyField, previewSpecialty } from "../src/rpc-specialty-payload.ts";
import { compactToolPreview, originalToolPayload } from "../src/rpc-tool-payload.ts";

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
