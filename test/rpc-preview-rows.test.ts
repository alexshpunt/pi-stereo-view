import { expect, test } from "vitest";
import { reconcilePreviewRows } from "../herdr/mods/stereo-view/rpc-preview-rows.js";

const collapsed = new Set<string>();
const streamed = { id: "m4.0", kind: "assistant", text: "### Result", saved: false, streaming: true };
const tool = { id: "m2.1", kind: "tool", name: "read", status: "completed", hint: "fixture.txt", version: 3 };

test("publishes changed final text once and reuses the visible rows at the checkpoint", () => {
  const end = { ...streamed, text: "### Result\n\nComplete", streaming: false };
  const rendered = reconcilePreviewRows([tool, streamed], [tool, end], collapsed);
  expect(rendered[1]).toMatchObject({ ...end, finishedText: true });
  const saved = [{ ...tool, version: 4 }, { ...end, saved: true }];
  expect(reconcilePreviewRows(rendered, saved, collapsed)).toBe(rendered);
});

test("keeps the native text state when streaming already supplied the complete source", () => {
  const previous = [streamed];
  expect(reconcilePreviewRows(previous, [{ ...streamed, streaming: false }], collapsed)).toBe(previous);
});

test("persistence can enable rich assets or refresh an expanded tool", () => {
  const rich = { ...streamed, rich: true, streaming: false };
  const saved = { ...rich, saved: true };
  expect(reconcilePreviewRows([rich], [saved], collapsed)[0]).toBe(saved);
  const updated = { ...tool, version: 4 };
  expect(reconcilePreviewRows([tool], [updated], new Set([tool.id]))[0]).toBe(updated);
  const running = { ...tool, status: "running" };
  expect(reconcilePreviewRows([running], [tool], collapsed)[0]).toBe(tool);
});
