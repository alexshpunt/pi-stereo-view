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

test("publishes the end of streaming even when the complete text already arrived", () => {
  const previous = [streamed];
  const result = reconcilePreviewRows(previous, [{ ...streamed, streaming: false }], collapsed);
  expect(result[0]).toEqual({ ...streamed, streaming: false });
  expect(reconcilePreviewRows(result, [{ ...streamed, streaming: false }], collapsed)).toBe(result);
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

test("updates a collapsed tool when saved timing or usage arrives", () => {
  const withClock = { ...tool, startedAt: 1760000000000, startSource: "recorded", version: 4 };
  const withUsage = { ...withClock, duration: "1.2 s", usage: "Tool usage: 20 tokens", version: 5 };
  expect(reconcilePreviewRows([tool], [withClock], collapsed)[0]).toBe(withClock);
  expect(reconcilePreviewRows([withClock], [withUsage], collapsed)[0]).toBe(withUsage);
  const rows = [withUsage];
  expect(reconcilePreviewRows(rows, [{ ...withUsage, version: 6 }], collapsed)).toBe(rows);
});

test("keeps a final reply's text key while accepting saved usage and clock", () => {
  const end = { ...streamed, text: "### Result\n\nComplete", streaming: false };
  const rendered = reconcilePreviewRows([streamed], [end], collapsed);
  const saved = { ...end, saved: true, timestamp: 1760000000000, usage: "Model usage: $0.01", turn: 2 };
  const withMetadata = reconcilePreviewRows(rendered, [saved], collapsed);
  expect(withMetadata[0]).toEqual({ ...saved, finishedText: true });
  expect(reconcilePreviewRows(withMetadata, [{ ...saved }], collapsed)).toBe(withMetadata);
});

test("a collapsed tool refreshes when its result metrics become available", () => {
  const finished = { ...tool, durationMs: 182, exitCode: 0 };
  expect(reconcilePreviewRows([tool], [finished], collapsed)[0]).toBe(finished);
});
