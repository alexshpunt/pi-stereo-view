import { expect, test } from "vitest";
import { collectToolCopy } from "../herdr/mods/stereo-view/tool-renderers/copy.js";
import type { ToolRow } from "../src/rpc-preview-history.ts";
import { exactSpecialtyField, previewSpecialty, requestedTool } from "../src/rpc-specialty-payload.ts";
import { toolCopyChunk } from "../src/rpc-tool-payload.ts";

const shell = (overrides: Partial<ToolRow> = {}): ToolRow => ({
  id: "command", kind: "tool", name: "bash", status: "completed", args: {}, ...overrides,
});

const copy = (row: ToolRow, field: string) => collectToolCopy(async offset => {
  const exact = exactSpecialtyField(row, field);
  if (exact === undefined) throw new Error("Unavailable field");
  return toolCopyChunk(exact, offset);
});

test("cwd Copy reads the original recorded path, not its bounded preview or projected arguments", async () => {
  const cwd = "C:/" + "dir with spaces/".repeat(5000) + "図/";
  const row = shell({ name: "powershell", args: { cwd: "C:/preview" }, originalArgs: { cwd } });
  const preview = previewSpecialty(row, () => undefined)?.terminal?.cwd;
  expect(preview).not.toBe(cwd);
  expect(preview?.endsWith("図/")).toBe(true);
  await expect(copy(row, "cwd")).resolves.toBe(cwd);
});

test.each([
  { name: "remote_powershell", path: "C:/review/資料" },
  { name: "remote_bash", path: "/home/demo/review%25/" },
  { name: "remote_bash", path: "/" },
])("nested $name cwd Copy returns the exact remote path without the machine label", async ({ name, path }) => {
  const child = { ...shell({ name, args: { cwd: "ssh://workbench/queued" }, result: {
    details: { cwd: "ssh://workbench/" + path.replace(/^\//, ""), remote: { target: "workbench" } },
  } }), parent: "script" };
  const root = shell({ id: "script", name: "codemode", nested: { root: "script", calls: [child] } });
  expect(previewSpecialty(child, () => undefined)?.terminal).toMatchObject({ cwd: path, target: "workbench" });
  const row = requestedTool(root, child.id);
  expect(row).toBe(child);
  await expect(copy(row!, "cwd")).resolves.toBe(path);
});

test("cwd is not fabricated for missing terminal paths or for unrelated tools", () => {
  expect(exactSpecialtyField(shell(), "cwd")).toBeUndefined();
  expect(exactSpecialtyField(shell({ name: "read", args: { cwd: "/not/a/shell" } }), "cwd")).toBeUndefined();
  expect(exactSpecialtyField(shell({ name: "remote_bash", args: { cwd: "ssh://workbench" } }), "cwd")).toBeUndefined();
});
