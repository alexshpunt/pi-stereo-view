/** Synthetic saved history for the broker test and the Paper/Ink review stand.
 * Run: node test/fixtures/rpc-tool-details-session.ts /path/to/fixture.jsonl
 */
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";

function chunk(type: string, data: Buffer) {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const bytes = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(bytes));
  return Buffer.concat([size, bytes, checksum]);
}

/** A local synthetic chart with a visible aspect ratio. No browser or downloaded images. */
function chartPng() {
  const w = 640, h = 340;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = 2;
  const rgb = Buffer.alloc(h * (w * 3 + 1));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const col = Math.floor((x - 84) / 88);
      const top = [205, 157, 172, 113, 82, 61][col] ?? -1;
      const bar = top > 0 && (x - 84) % 88 < 40 && y >= top && y < 276;
      const line = x >= 60 && x <= 580 && y >= 36 && y <= 276 && (x === 60 || y % 48 === 36);
      const color = bar ? [28, 99 + col * 15, 151] : line ? [206, 214, 223]
        : x < 12 || y < 12 || x >= w - 12 || y >= h - 12 ? [36, 48, 62] : [246, 248, 251];
      rgb.set(color, y * (w * 3 + 1) + 1 + x * 3);
    }
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(rgb)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

const text = (value: string) => ({ type: "text", text: value });
const ansi = "\x1b[32mPASS\x1b[0m  outline groups consecutive results\n" +
  "\x1b[33mWARN\x1b[0m  one optional cache entry was skipped\n" +
  "\x1b[1;31mFAIL\x1b[0m  report threshold requires a second sample\n" +
  "\x1b[36mINFO\x1b[0m  保留色彩 · report complete";
export const fixtureSource = "export const limits = {\n  rows: 32,\n  timeoutMs: 1200,\n} as const;";
export const fixtureImage = { type: "image", mimeType: "image/png", data: chartPng() };
export const fixtureLongOutput = Array.from({ length: 1550 }, (_, i) =>
  String(i + 1).padStart(4, "0") + " │ Sample 🎨 complete; inventory item ready for the next local run."
).join("\n");

type Result = { content: unknown[]; details?: unknown; isError?: boolean };
type Call = { name: string; args: Record<string, unknown>; result?: Result };
export const fixtureCalls: Call[] = [
  { name: "bash", args: { command: "npm run inspect -- --format colors", cwd: "fixtures/workspace" },
    result: { content: [text(ansi)] } },
  { name: "read", args: { path: "src/fixture/settings/report/options.ts", offset: 1, limit: 32 },
    result: { content: [text(fixtureSource)] } },
  { name: "search", args: { path: "src/fixture", query: "timeoutMs", limit: 4 },
    result: { content: [text("src/fixture/options.ts:3:   timeoutMs: 1200,\nsrc/fixture/worker.ts:12: await run(options.timeoutMs);")] } },
  { name: "mcp__agent_computer_use__computer_snapshot", args: { window: "computer:fixture/chart" },
    result: { content: [fixtureImage, text("Chart from the local demo window.")] } },
  { name: "linear_read_issue", args: { id: "DEMO-12" },
    result: { content: [text("# Review inventory\n\n**Status:** ready for review\n\n- Validate the new grouping.\n- Check the narrow layout.\n\n[External reference](https://fixture.invalid/review)\n\n<em>Literal HTML</em>")] } },
  { name: "web_search", args: { query: "Offline documentation samples", limit: 2 },
    result: { content: [text("## Search results\n\n1. **Starter guide** — synthetic result.\n2. **Examples** — local review data.")] } },
  { name: "mcp__fixture__status", args: { include: { labels: true, limit: 3 }, includeDrafts: false },
    result: { content: [text('{"environment":"offline","queues":[{"label":"Intro","ready":true}],"updated":null}')],
      details: { provider: "fixture", cached: true } } },
  { name: "edit", args: { path: "src/fixture/options.ts", edits: [{ oldText: "  rows: 12,", newText: "  rows: 32," }] },
    result: { content: [text("Successfully replaced 1 block in src/fixture/options.ts.")],
      details: { diff: "  1 export const limits = {\n- 2   rows: 12,\n+ 2   rows: 32,\n  3   timeoutMs: 1200,\n  4 } as const;", firstChangedLine: 2 } } },
  { name: "write", args: { path: "src/fixture/options.ts", content: fixtureSource },
    result: { content: [text("Successfully wrote " + fixtureSource.length + " bytes to src/fixture/options.ts.")] } },
  { name: "replace", args: { path: "src/fixture/worker.ts", at: "connection.timeout", text: "options.timeoutMs" },
    result: { content: [text("Replaced 1 selection in this file.")], details: { mutationRender: [
      { path: "src/fixture/worker.ts", model: { rows: [
        { kind: "context", text: "async function inspect() {", beforeLine: 11, afterLine: 11 },
        { kind: "removed", text: "  await run(connection.timeout);", beforeLine: 12 },
        { kind: "added", text: "  await run(options.timeoutMs);", afterLine: 12 },
        { kind: "omitted", text: "…", omitted: 6 },
      ] } },
    ] } } },
  { name: "read", args: { path: "fixtures/missing.txt" }, result: { content: [text("File not found: fixtures/missing.txt")], isError: true } },
  { name: "inventory_export", args: { targetPath: "fixtures/exports/very/long/preview/inventory-sample.txt", archived: false },
    result: { content: [text(fixtureLongOutput)] } },
  { name: "fixture_plain_status", args: { scope: "Offline samples" },
    result: { content: [text("The export finished without omissions.\nEvery local sample is ready for the next run.")] } },
  { name: "fixture_pending_call", args: { source: "saved-only" } },
];

export function toolDetailsSession(cwd: string, provider = "pierdr-review-offline", model = "review", focus?: string) {
  const fixtures = focus ? fixtureCalls.filter(call => call.name === focus) : fixtureCalls;
  if (!fixtures.length) throw new Error("No saved tool: " + focus);
  const start = Date.UTC(2026, 11, 5, 9);
  const header = { type: "session", version: 3, id: "00000000-0000-4000-8000-000000002170", timestamp: new Date(start).toISOString(), cwd };
  const entries: unknown[] = [header];
  let parentId: string | null = null;
  let index = 0;
  function append(value: object, offset: number) {
    const id = (++index).toString(16).padStart(8, "0");
    entries.push({ id, parentId, timestamp: new Date(start + offset).toISOString(), ...value });
    parentId = id;
  }
  function message(value: object, offset: number) {
    append({ type: "message", message: { ...value, timestamp: start + offset } }, offset);
  }
  const assistant = { role: "assistant", api: "openai-completions", provider, model,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  for (let first = 0; first < fixtures.length; first += 4) {
    const calls = fixtures.slice(first, first + 4);
    const group = first * 60_000;
    message({ role: "user", content: "Review expanded tool calls — sample " + (first / 4 + 1) + "." }, group);
    message({ ...assistant, stopReason: "toolUse", content: calls.map((call, i) => ({
      type: "toolCall", id: "fixture-" + (first + i), name: call.name, arguments: call.args,
    })) }, group + 1000);
    calls.forEach((call, i) => {
      if (!call.result) return;
      const toolCallId = "fixture-" + (first + i);
      const begin = group + 1250 + i * 1000;
      append({ type: "custom", customType: "pi-agent-transcript/tool-start",
        data: { toolCallId, time: start + begin } }, begin);
      message({ role: "toolResult", toolCallId,
        toolName: call.name, isError: false, ...call.result }, group + 2000 + i * 1000);
    });
    message({ ...assistant, stopReason: "stop", content: [text("The offline review samples above are ready.")] }, group + 7000);
  }
  return entries.map(value => JSON.stringify(value)).join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = process.argv[2];
  if (!target) throw new Error("Provide an output .jsonl path.");
  writeFileSync(target, toolDetailsSession(dirname(resolve(target)), undefined, undefined, process.argv[3]));
}
