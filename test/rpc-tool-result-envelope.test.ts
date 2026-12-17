import { expect, test } from "vitest";
import { RpcPreviewAssets } from "../src/rpc-preview-assets.ts";
import type { ContentBlock, ToolRow } from "../src/rpc-preview-history.ts";
import { exactSpecialtyField, requestedTool } from "../src/rpc-specialty-payload.ts";
import { originalToolPayload } from "../src/rpc-tool-payload.ts";

const uuid = "7ee04461-4db4-4e27-ba41-79fc91a5a9e3";
const envelope = `<system-result note="Internal reference; not part of the file. Do not edit."><uuid>${uuid}</uuid></system-result>`;
const t = (text: string): ContentBlock => ({ type: "text", text });
const row = (name: string, content: ContentBlock[], overrides: Partial<ToolRow> = {}): ToolRow => ({
  id: name, name, kind: "tool", status: "completed", args: {}, result: { content }, ...overrides,
});
const withChild = (child: ToolRow): ToolRow => {
  const parent = row("codemode", []);
  return { ...parent, nested: { root: parent.id, calls: [{ ...child, id: parent.id + "/child", parent: parent.id }] } };
};

async function preview(tool: ToolRow, nested: boolean) {
  const assets = new RpcPreviewAssets("/");
  const root = nested ? withChild(tool) : tool;
  const id = root.nested?.calls[0]?.id;
  try {
    return { projection: await assets.request(root, { op: "tool", nested: id }),
      copy: requestedTool(root, id)! };
  } finally { assets.close(); }
}

test.each([false, true])("directory preview and Copy remove only the IDE envelope (nested: %s)", async nested => {
  const body = "\r\nalpha/\r\n🚀.txt\n   \t";
  const raw = t(envelope + "\r\n" + body);
  const second = t(envelope + "\n  beta\t\n");
  const content = [raw, second, t(envelope)];
  const expected = [t(body), t("  beta\t\n"), t("")];
  const args = { path: envelope + "\n" };
  const details = { literal: envelope + "\r\n unchanged" };
  const tool = row("read", content, { args, result: { content, details } });

  const { projection, copy } = await preview(tool, nested);
  expect(projection).toMatchObject({ args, content: expected, details });
  expect(originalToolPayload(copy)).toBe(JSON.stringify({ args, content: expected, details }));
  expect(tool.result?.content).toEqual([raw, second, t(envelope)]);
});

test("standalone and Code mode child directory results show and copy the same listing", async () => {
  // Read emits the folder heading first; its one blank line belongs below the heading.
  const listing = "📁 /review/fixtures/\n\n  📄 first.ts\n  📁 nested/";
  const tool = row("read", [t(envelope + "\n" + listing)], { args: { path: "/review/fixtures/" } });
  const standalone = await preview(tool, false);
  const nested = await preview(tool, true);
  expect(standalone.projection).toMatchObject({ content: [t(listing)] });
  expect(nested.projection).toMatchObject({ content: [t(listing)] });
  const expected = JSON.stringify({ args: { path: "/review/fixtures/" }, content: [t(listing)] });
  expect(originalToolPayload(standalone.copy)).toBe(expected);
  expect(originalToolPayload(nested.copy)).toBe(expected);
});

test("literal XML that does not occupy a valid envelope position is retained", async () => {
  const content = [
    t(`${envelope}\rnot a protocol line separator`),
    t(`${envelope} inline`),
    t(`${envelope.replace(uuid, "not-a-uuid")}\nbody`),
    t(`${envelope.replace("Do not edit.", "Edited.")}\nbody`),
    t(`prefix\n${envelope}\r\nsuffix`),
    t(` ${envelope}\nbody`),
  ];
  const { projection, copy } = await preview(row("read", content), false);
  expect(projection).toMatchObject({ content });
  expect(originalToolPayload(copy)).toBe(JSON.stringify({ args: {}, content }));
});

test.each([false, true])("Code mode removes envelopes at its native text-part boundaries without rewriting Copy (nested: %s)", async nested => {
  const header = t("Script completed\nWall time 0.1 seconds\nOutput:\n");
  const first = "\r\n 🚀\r\nordinary text\t";
  const firstWithEmbeddedEnvelope = "\r\n 🚀\r\n" + envelope + "\nordinary text\t";
  const second = "second\r\n";
  const third = " third\r\n\t ";
  const source = `text(${JSON.stringify(envelope)})`;
  const image = { type: "image", mimeType: "image/png", data: "fixture" };
  const joined = (one: string, two: string) => t(`==> text 1/3 <==\n${one}\n==> text 2/3 <==\n${two}`);
  const last = (text: string) => t(`==> text 3/3 <==\n${text}`);
  const content = [header, joined(envelope + "\r\n" + firstWithEmbeddedEnvelope, envelope + "\n" + second), image, last(envelope + "\n" + third)];
  const expected = [header, joined(first, second), image, last(third)];
  const tool = row("codemode", content, { args: { code: source } });

  const { projection, copy } = await preview(tool, nested);
  expect(projection).toMatchObject({ parts: [
    { kind: "text", text: first }, { kind: "text", text: second }, { kind: "image" }, { kind: "text", text: third },
  ] });
  expect(exactSpecialtyField(copy, "result")).toBe(JSON.stringify(expected));
  expect(originalToolPayload(copy)).toBe(JSON.stringify({ args: { code: source }, content: expected }));
  expect(exactSpecialtyField(copy, "source")).toBe(source);
  expect(tool.result?.content).toEqual(content);
});

test("Code mode removes envelope-only parts without dropping the native LF or touching console output", async () => {
  const header = t("Script completed\nWall time 0.1 seconds\nOutput:\n");
  const marker = (index: number) => `==> text ${index}/2 <==\n`;
  const console = "<console_output>\n" + envelope + "\r\n\t\n</console_output>";
  const content = [header, t(marker(1) + envelope + "\r\n" + marker(2) + envelope + "\r\n" + console)];
  const { projection, copy } = await preview(row("codemode", content), false);
  expect(projection).toMatchObject({ parts: [
    { kind: "text", text: "" }, { kind: "text", text: "" }, { kind: "console", text: envelope + "\r\n\t" },
  ] });
  expect(exactSpecialtyField(copy, "result")).toBe(JSON.stringify([header, t(marker(1) + "\n" + marker(2) + "\n" + console)]));
});

test("an incomplete native marker sequence is still literal output", async () => {
  const header = t("Script completed\nWall time 0.1 seconds\nOutput:\n");
  const literal = `==> text 2/3 <==\n${envelope}\r\nbody`;
  const content = [header, t(literal)];
  const { projection, copy } = await preview(row("codemode", content), false);
  const sanitized = "==> text 2/3 <==\nbody";
  expect(projection).toMatchObject({ parts: [{ kind: "text", text: sanitized }] });
  expect(exactSpecialtyField(copy, "result")).toBe(JSON.stringify([header, t(sanitized)]));
});

test("Terminal fallback strips the envelope before joining text; command and original exit footer survive Copy", async () => {
  const command = envelope + "\necho literal";
  const output = "\r\n \x1b[32mPASS\x1b[0m\t✓\r\n";
  const rest = "error\n\nCommand exited with code 7";
  const tool = row("bash", [t(envelope + "\r\n" + output), t(envelope + "\n" + rest)],
    { status: "failed", args: { command } });

  const { projection, copy } = await preview(tool, true);
  expect(projection).toMatchObject({ terminal: { command, output: output + "\nerror" } });
  expect(exactSpecialtyField(copy, "result")).toBe(output + "\n" + rest);
  expect(exactSpecialtyField(copy, "command")).toBe(command);
});

test("Terminal fallback recognizes a bare stock Pi exit footer after the envelope", async () => {
  const footer = "Command exited with code 7";
  const tool = row("bash", [t(envelope + "\n" + footer)], { status: "failed" });
  const { projection, copy } = await preview(tool, false);
  expect(projection).toMatchObject({ terminal: { output: "", exitCode: 7 } });
  expect(exactSpecialtyField(copy, "result")).toBe(footer);
});

test("structured shell output keeps literal XML written by the command", async () => {
  const output = envelope + "\r\n\t";
  const tool = row("bash", [], { result: { content: [], details: { output } } });
  const { projection, copy } = await preview(tool, false);
  expect(projection).toMatchObject({ terminal: { output } });
  expect(exactSpecialtyField(copy, "result")).toBe(output);
});
