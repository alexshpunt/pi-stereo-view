import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { RpcPreviewClient } from "../herdr/mods/stereo-view/rpc-preview-client.js";
import { LIVE_PAGE_HTML, LIVE_PROMPT, NOTICES_PROMPT, REASONING_PROMPT, REASONING_SOURCE,
  REPLICA_NOTICE, RICH_REPLY, SAVED_PROMPT, WAIT_NOTICE } from "./fixtures/rpc-preview-provider.ts";
import { fixtureCalls, fixtureImage, toolDetailsSession } from "./fixtures/rpc-tool-details-session.ts";
import { guiV2RegressionSession } from "./fixtures/rpc-gui-v2-regression-session.ts";
import { collectToolCopy } from "../herdr/mods/stereo-view/tool-renderers/copy.js";
import { scriptResult, scriptSource, shellCommand, shellOutput, specialtiesDelivery, specialtiesStart,
  toolSpecialtiesSession } from "./fixtures/rpc-tool-specialties-session.ts";
import { RpcGuiHistory, type RpcPreviewRow } from "../herdr/mods/stereo-view/rpc-gui-history.js";
import { timestampLabel } from "../src/timestamp-label.ts";
import { NOTICE_SAMPLES, WRAPPING_NOTICE } from "./fixtures/rpc-notice-extension.ts";

const broker = fileURLToPath(new URL("../scripts/serve-herdr-rpc-preview.ts", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/rpc-preview-provider.ts", import.meta.url));

type Row = {
  id: string; kind: RpcPreviewRow["kind"]; name?: string; text?: string; status?: string; saved?: boolean; streaming?: boolean; version?: number; textVersion?: number;
  hidden?: boolean; assistantId?: string; timestamp?: number;
  lane?: "chat"; severity?: "info" | "warning" | "error";
  pendingSend?: RpcPreviewRow["pendingSend"]; sendReceipt?: RpcPreviewRow["sendReceipt"];
};

function view(path: string, writable = true, inspectLine?: (line: string) => void) {
  const socket = connect(path);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  socket.write(JSON.stringify({ op: "subscribe", writable }) + "\n");
  const current: Row[] = [];
  const replies = new Map<number, unknown>();
  let composer: unknown;
  const packet = async () => {
    const { value, done } = await lines.next();
    if (done) throw new Error("RPC preview closed before the requested state");
    inspectLine?.(value);
    const packet = JSON.parse(value);
    if (packet.type === "reset") current.length = 0;
    if (packet.type === "rows") current.splice(packet.at, packet.rows.length, ...packet.rows);
    if (packet.type === "response") replies.set(packet.rq, packet.result);
    if (packet.type === "ready") {
      if (packet.failure) throw new Error(packet.failure);
      current.length = packet.count;
      composer = packet.composer;
    }
    return packet;
  };
  return {
    close: () => socket.destroy(),
    send: (op: object) => socket.write(JSON.stringify(op) + "\n"),
    async result(rq: number) {
      while (!replies.has(rq)) await packet();
      return replies.get(rq);
    },
    async until(match: (rows: Row[], busy: boolean, composer: unknown) => boolean) {
      for (;;) {
        const next = await packet();
        if (next.type === "ready" && match(current, next.busy, composer)) return current.slice();
      }
    },
  };
}

async function previewFixture(options: { startDelay?: number; savedText?: string; savedMessages?: object[]; model?: "fixture-thinking"; toolDetails?: boolean; specialties?: boolean; regression?: boolean; noticeSource?: string; notices?: boolean; queueMode?: "one-at-a-time" | "all"; startup?: boolean } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "stereo-rpc-integration-"));
  const session = join(cwd, "session.jsonl");
  await writeFile(join(cwd, "preview.txt"), "A fixture file\n");
  if (options.noticeSource) {
    // Rehome only the copied session header; keep the sealed source untouched and stream the long body.
    const input = createReadStream(options.noticeSource);
    for await (const line of createInterface({ input })) {
      const header = JSON.parse(line);
      input.destroy();
      if (header.type !== "session") throw new Error("Invalid long-session fixture header");
      await writeFile(session, JSON.stringify({ ...header, cwd }) + "\n", { mode: 0o600 });
      await pipeline(createReadStream(options.noticeSource, { start: Buffer.byteLength(line) + 1 }), createWriteStream(session, { flags: "a" }));
      break;
    }
  } else if (options.regression || options.notices) {
    await writeFile(session, guiV2RegressionSession(cwd));
  } else if (options.specialties) {
    await writeFile(session, toolSpecialtiesSession(cwd, "rpc-preview-fixture", "fixture", true));
  } else if (options.toolDetails) {
    await writeFile(session, toolDetailsSession(cwd, "rpc-preview-fixture", "fixture"));
  } else if (options.savedText || options.savedMessages) {
    const timestamp = new Date().toISOString();
    const messages = options.savedMessages ?? [{ role: "user", content: options.savedText, timestamp: Date.now() }];
    await writeFile(session, [
      { type: "session", version: 3, id: "00000000-0000-4000-8000-000000000001", timestamp, cwd },
      ...messages.map((message, index) => ({
        type: "message", id: `seed${index}`, parentId: index ? `seed${index - 1}` : null, timestamp, message,
      })),
    ].map(line => JSON.stringify(line)).join("\n") + "\n");
  }
  const agentDir = join(cwd, "agent");
  if (options.queueMode || options.startup || options.notices) {
    await mkdir(agentDir);
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({
      ...(options.queueMode ? { steeringMode: options.queueMode, followUpMode: options.queueMode } : {}),
      ...(options.startup ? { quietStartup: "header", extensions: ["-builtin:tool-search"] } : {}),
      ...(options.notices ? { compaction: { enabled: false }, fullscreenExitOutput: "resume-hint" } : {}),
    }));
    if (options.startup) await writeFile(join(agentDir, "AGENTS.md"), "# Synthetic context\n");
  }
  const baseEnv = options.startup ? { PATH: process.env.PATH, HOME: cwd, TMPDIR: process.env.TMPDIR, LANG: "C.UTF-8" } : process.env;
  const env = { ...baseEnv, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agentDir,
    ...(options.regression ? { TZ: "UTC" } : {}),
    PI_RPC_PREVIEW_PI: process.env.PI_RPC_PREVIEW_PI ?? "pi", RPC_PREVIEW_FIXTURE_CHUNK_MS: "80",
    RPC_PREVIEW_FIXTURE_START_MS: String(options.startDelay ?? 0), RPC_PREVIEW_FIXTURE_TIMING_FOOTER: options.startDelay ? "1" : "0",
    RPC_PREVIEW_REASONING_DELAY_MS: "250" };
  const extra = options.notices ? ["-e", fileURLToPath(new URL("./fixtures/rpc-notice-extension.ts", import.meta.url))] : [];
  const args = ["-ne", "-ns", "-np", "-e", fixture, ...extra, "--provider", "rpc-preview-fixture",
    "--model", options.model ?? "fixture", "--session", session];
  const children: ChildProcessWithoutNullStreams[] = [];
  const views: ReturnType<typeof view>[] = [];
  let stderr = "";
  const start = async () => {
    const child = spawn(process.execPath, [broker, "--", ...args], { cwd, env });
    children.push(child);
    child.stderr.on("data", data => { stderr += data; });
    const output = createInterface({ input: child.stdout });
    const result = await output[Symbol.asyncIterator]().next();
    output.close();
    if (result.done) throw new Error(`The preview could not start: ${stderr}`);
    const value = JSON.parse(result.value);
    expect(value.mode).toBe("rpc");
    expect(value.piPid).toBeGreaterThan(0);
    return { child, socket: value.socket as string, sessionId: value.sessionId as string };
  };
  const open = (path: string, inspectLine?: (line: string) => void, writable = true) => {
    const client = view(path, writable, inspectLine);
    views.push(client);
    return client;
  };
  async function stop(child: ChildProcessWithoutNullStreams) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  async function close() {
    for (const client of views) client.close();
    await Promise.all(children.map(stop));
    await rm(cwd, { force: true, recursive: true });
  }
  return { start, open, stop, close, session };
}

const settled = (count: number) => (rows: Row[], busy: boolean) => !busy && rows.length === count;

// Text versions identify revisions within one broker, not across broker restarts.
function withoutBrokerTextVersions(rows: Row[]) {
  return rows.map(({ textVersion, ...row }) => {
    if (textVersion !== undefined) expect(Number.isSafeInteger(textVersion) && textVersion > 0).toBe(true);
    if (row.text !== undefined) expect(textVersion).toBeDefined();
    return row;
  });
}

it("projects startup metadata only to the current session's writer", async () => {
  const preview = await previewFixture({ startup: true });
  try {
    const { socket } = await preview.start();
    const writer = preview.open(socket);
    let startup: { sessionId: string; quiet?: boolean | string; configured?: unknown } | undefined;
    await writer.until((_rows, busy, composer) => {
      startup = (composer as { startup?: typeof startup })?.startup;
      return !busy && !!startup?.sessionId;
    });
    expect(startup?.quiet).toBe("header");
    expect(startup?.configured).toMatchObject({ entries: expect.arrayContaining(["extension: disabled tool-search"]) });
    writer.send({ op: "startup-context", rq: 1, session: startup!.sessionId });
    expect(await writer.result(1)).toMatchObject({ available: true, entries: [{ name: "AGENTS.md", bytes: 20 }] });
    writer.send({ op: "startup-catalogue", rq: 2, session: "wrong-session" });
    expect(await writer.result(2)).toMatchObject({ error: expect.any(String) });
    const reader = preview.open(socket, undefined, false);
    await reader.until((_rows, busy) => !busy);
    reader.send({ op: "startup-context", rq: 3, session: startup!.sessionId });
    expect(await reader.result(3)).toMatchObject({ error: expect.any(String) });
  } finally {
    await preview.close();
  }
});

it("opens a saved session with 64 MiB of tool results before the RPC deadline", async () => {
  const timestamp = Date.now();
  const calls = Array.from({ length: 32 }, (_, i) => ({
    type: "toolCall", id: `saved-call-${i}`, name: "read", arguments: { path: `output-${i}.txt` },
  }));
  const output = "x".repeat(2 * 1024 * 1024);
  const tail = "End of saved history · 🐈";
  const preview = await previewFixture({ savedMessages: [
    { role: "user", content: "Check the saved output.", timestamp },
    { role: "assistant", provider: "rpc-preview-fixture", model: "fixture", api: "openai-completions",
      stopReason: "toolUse", content: calls, timestamp },
    ...calls.map(call => ({ role: "toolResult", toolName: call.name, toolCallId: call.id, isError: false,
      content: [{ type: "text", text: output }], timestamp })),
    { role: "user", content: tail, timestamp },
  ] });
  try {
    const { socket } = await preview.start();
    const rows = await preview.open(socket).until(settled(calls.length + 2));
    expect(rows.filter(row => row.kind === "tool")).toHaveLength(calls.length);
    expect(rows.at(-1)).toMatchObject({ kind: "user", text: tail });
  } finally {
    await preview.close();
  }
}, 40_000);

it("completes project files for the writer without sending a Pi message while it works", async () => {
  const preview = await previewFixture({ startDelay: 700 });
  try {
    const { socket } = await preview.start();
    const writer = preview.open(socket);
    await writer.until(settled(0));
    const reader = preview.open(socket);
    await reader.until(settled(0));
    // File names are returned only to the view that owns the composer.
    reader.send({ op: "control", rq: 1, request: { action: "complete-files", prefix: "prev" } });
    expect(await reader.result(1)).toMatchObject({ error: expect.any(String) });
    writer.send({ op: "prompt", rq: 1, message: "Inspect the fixture." });
    await writer.until((_rows, busy) => busy);
    writer.send({ op: "control", rq: 2, request: { action: "complete-files", prefix: "prev" } });
    expect(await writer.result(2)).toEqual({ items: ["preview.txt"] });
    writer.send({ op: "control", rq: 3, request: { action: "complete-files", prefix: "../" } });
    expect(await writer.result(3)).toEqual({ items: [] });
    const rows = await writer.until((_rows, busy) => !busy);
    expect(rows.filter(row => row.kind === "user").map(row => row.text)).toEqual(["Inspect the fixture."]);
  } finally {
    await preview.close();
  }
}, 15_000);

it.each(["one-at-a-time", "all"] as const)("delivers each busy send once in %s queue mode", async queueMode => {
  const preview = await previewFixture({ startDelay: 1200, queueMode });
  try {
    const { socket } = await preview.start();
    const packets: { type: string; rows?: Row[] }[] = [];
    const writer = preview.open(socket, line => packets.push(JSON.parse(line)));
    await writer.until(settled(0));
    const first = "History marker first";
    const steer = "History marker steer\nKeep this line.";
    const followUp = "History marker follow-up";
    const later = "History marker second steer";
    writer.send({ op: "prompt", rq: 1, message: first });
    expect(await writer.result(1)).toMatchObject({ disposition: "started" });
    await writer.until((_rows, busy) => busy);
    writer.send({ op: "prompt", rq: 2, message: " \n " });
    expect(await writer.result(2)).toMatchObject({ error: expect.any(String) });
    // Enqueue follow-up first: actual delivery still gives priority to steering.
    writer.send({ op: "prompt", rq: 3, message: followUp, streamingBehavior: "followUp" });
    expect(await writer.result(3)).toMatchObject({ disposition: "queued" });
    writer.send({ op: "prompt", rq: 4, message: steer });
    expect(await writer.result(4)).toMatchObject({ disposition: "queued" });
    writer.send({ op: "prompt", rq: 5, message: later });
    expect(await writer.result(5)).toMatchObject({ disposition: "queued" });
    const queued = await writer.until(rows => rows.filter(row => row.pendingSend?.state === "queued").length === 3);
    expect(queued.filter(row => row.pendingSend).map(row => [row.pendingSend?.mode, row.text]))
      .toEqual([["steer", steer], ["steer", later], ["followUp", followUp]]);
    const arrived = await writer.until((rows, busy) => !busy && rows.some(row => row.sendReceipt?.mode === "followUp"));
    expect(arrived.filter(row => row.pendingSend)).toEqual([]);
    expect(arrived.filter(row => row.kind === "user").map(row => [row.text, row.sendReceipt?.mode]))
      .toEqual([[first, undefined], [steer, "steer"], [later, "steer"], [followUp, "followUp"]]);
    expect(packets.some(packet => packet.rows?.some(row => row.pendingSend?.state === "sending"))).toBe(true);
    const projected = new RpcGuiHistory().project(arrived);
    expect(projected.filter(row => row.kind === "user" || row.kind === "send-receipt")
      .map(row => [row.kind, row.turn, row.text])).toEqual([
      ["user", 1, first],
      ["user", 1, steer],
      ["user", 1, later],
      ["user", 2, followUp],
      ["send-receipt", 2, followUp],
    ]);
    const history = (await readFile(preview.session, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
    const messages = history.filter(entry => entry.type === "message" && entry.message.role === "user")
      .map(({ message }) => typeof message.content === "string" ? message.content : message.content.map((block: { text?: string }) => block.text).join(""));
    expect(messages).toEqual([first, steer, later, followUp]);
    const betweenSteers = history.slice(history.findIndex(entry => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes("History marker steer")) + 1,
      history.findIndex(entry => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes(later)));
    expect(betweenSteers.some(entry => entry.type === "message" && entry.message.role === "assistant")).toBe(queueMode === "one-at-a-time");
  } finally {
    await preview.close();
  }
}, 15_000);

it("matches the saved GUI v2 broker golden", async () => {
  const preview = await previewFixture({ regression: true });
  try {
    const { socket } = await preview.start();
    const client = preview.open(socket);
    // Do not filter by the expected row count: a missing row should produce a golden diff, not a timeout.
    const rows = await client.until((_rows, busy) => !busy);
    const code = rows.find(row => row.kind === "tool" && row.name === "codemode");
    let codemode: unknown;
    if (code) {
      client.send({ op: "tool", id: code.id, rq: 1 });
      codemode = await client.result(1);
    }
    // On the wire a Message is a saved user envelope; the real GUI projection reclassifies it.
    const messages = new RpcGuiHistory().project(rows).filter(row => row.kind === "delivery");
    const golden = JSON.stringify({ rows, codemode, messages }, null, 2) + "\n";
    await expect(golden).toMatchFileSnapshot("./fixtures/rpc-gui-v2-broker.golden.json");
  } finally {
    await preview.close();
  }
}, 15_000);

it("streams and reopens actual reasoning in tool order without exposing redacted provider payloads", async () => {
  const { start, open, stop, close } = await previewFixture({ model: "fixture-thinking" });
  const inspectLine = (line: string) => expect(line).not.toMatch(/FIXTURE_OPAQUE_REASONING|Reasoning redacted/);
  try {
    let owner = await start();
    let client = open(owner.socket, inspectLine);
    await client.until(settled(0));
    client.send({ op: "prompt", rq: 1, message: REASONING_PROMPT });
    const first = await client.until((rows, busy) => busy && rows.some(row => row.kind === "reasoning" && row.streaming && !!row.text));
    const partial = first.find(row => row.kind === "reasoning")!;
    expect(REASONING_SOURCE.startsWith(partial.text!)).toBe(true);
    expect(partial.text!.length).toBeGreaterThan(0);
    expect(partial.text!.length).toBeLessThan(REASONING_SOURCE.length);
    expect(partial).toMatchObject({ saved: false, timestamp: expect.any(Number) });
    expect(Number.isFinite(partial.timestamp)).toBe(true);
    const later = await client.until((rows, busy) => busy && rows.some(row => row.id === partial.id && row.streaming && row.text !== partial.text));
    const grown = later.find(row => row.id === partial.id)!;
    expect(grown.text?.startsWith(partial.text!)).toBe(true);
    expect(grown.text!.length).toBeGreaterThan(partial.text!.length);
    expect(grown.timestamp).toBe(partial.timestamp);

    const finished = await client.until((rows, busy) => !busy && rows.length === 4 && rows.filter(row => row.kind === "assistant").every(row => row.saved));
    expect(finished.map(row => row.kind)).toEqual(["user", "reasoning", "tool", "assistant"]);
    const activity = finished.filter(row => row.kind === "tool" || row.kind === "reasoning");
    expect(activity).toMatchObject([
      { id: expect.stringMatching(/^e:.*\.0$/), kind: "reasoning", text: REASONING_SOURCE, saved: true, streaming: false,
        timestamp: partial.timestamp, usage: "Model usage: ↑35 ↓24 R0 W0 $0.00061" },
      { kind: "tool", name: "preview_inventory", status: "completed", usage: "Tool usage: ↑13 ↓5 R0 W0 $0.00042" },
    ]);

    client.close();
    await stop(owner.child);
    owner = await start();
    client = open(owner.socket, inspectLine);
    const reloaded = await client.until(settled(4));
    expect(withoutBrokerTextVersions(reloaded.filter(row => row.kind === "reasoning")))
      .toEqual(withoutBrokerTextVersions(activity.filter(row => row.kind === "reasoning")));
  } finally { await close(); }
});

it("keeps stock Pi notifications once in story order across a checkpoint and a new view, not a new Pi", async () => {
  const { start, open, stop, close, session } = await previewFixture({
    notices: true, noticeSource: process.env.RPC_NOTICE_LONG_SESSION,
  });
  const notices = (rows: Row[]) => rows.filter(row => row.kind === "extension-notice");
  const quiet = (line: string) => expect(JSON.parse(line).type).not.toBe("notice");
  const before = "History marker before notifications";
  const after = "History marker after notifications";
  const saved = (text: string) => (rows: Row[], busy: boolean) => !busy && rows.some(row => row.saved && row.text === text);
  try {
    let owner = await start();
    let client = open(owner.socket, quiet);
    await client.until((_rows, busy, composer) => !busy && (composer as { writable?: boolean })?.writable === true);
    client.send({ op: "prompt", rq: 1, message: before });
    expect(await client.result(1)).not.toHaveProperty("error");
    await client.until(saved(before));
    client.send({ op: "prompt", rq: 2, message: "/fixture-notices" });
    const status = (composer: unknown) => (composer as { workingMessage?: string })?.workingMessage;
    const firstRows = await client.until((rows, _busy, composer) =>
      notices(rows).length === 2 && status(composer) === NOTICE_SAMPLES[0][1]);
    const first = notices(firstRows);
    expect(first.map(({ severity, text }) => [severity, text])).toEqual(NOTICE_SAMPLES.slice(1));
    for (const row of first) {
      expect(row).toMatchObject({ lane: "chat", id: expect.stringMatching(/^notify:/), timestamp: expect.any(Number) });
      expect(row).not.toHaveProperty("detail");
    }
    expect(await client.result(2)).not.toHaveProperty("error");
    await client.until((_rows, _busy, composer) => status(composer) === undefined);
    client.send({ op: "prompt", rq: 3, message: after });
    await client.until(saved(after));
    client.send({ op: "prompt", rq: 4, message: "/fixture-notice-repeat" });
    const withRepeats = await client.until((rows, _busy, composer) =>
      notices(rows).length === 3 && status(composer) === NOTICE_SAMPLES[0][1]);
    const ref = notices(withRepeats);
    expect(new Set(ref.map(row => row.id)).size).toBe(3);
    expect(ref[2]).toMatchObject({ severity: "warning", text: WRAPPING_NOTICE });
    expect(await client.result(4)).not.toHaveProperty("error");
    expect(withRepeats.findIndex(row => row.text === before)).toBeLessThan(withRepeats.indexOf(ref[0]!));
    const afterIndex = withRepeats.findIndex(row => row.text === after);
    expect(withRepeats.indexOf(ref[1]!)).toBeLessThan(afterIndex);
    expect(afterIndex).toBeLessThan(withRepeats.indexOf(ref[2]!));
    await client.until((_rows, _busy, composer) => status(composer) === undefined);

    client.close();
    client = open(owner.socket, quiet);
    expect(notices(await client.until(rows => notices(rows).length === 3))).toEqual(ref);
    client.send({ op: "copy", id: first[0]!.id, rq: 5 });
    expect(await client.result(5)).toEqual({ text: NOTICE_SAMPLES[1][1] });

    // Broker-only shell feedback still uses the transient packet.
    client.close();
    const feedback: string[] = [];
    client = open(owner.socket, line => {
      const packet = JSON.parse(line);
      if (packet.type === "notice") feedback.push(packet.message);
    });
    await client.until((rows, _busy, composer) => notices(rows).length === 3 && (composer as { writable?: boolean })?.writable === true);
    client.send({ op: "prompt", rq: 6, message: "!printf 'transient fixture feedback'" });
    expect(await client.result(6)).not.toHaveProperty("error");
    expect(feedback).toEqual(["transient fixture feedback"]);

    client.close();
    await stop(owner.child);
    const journal = await readFile(session, "utf8");
    for (const row of ref) expect(journal).not.toContain(row.id.slice("notify:".length));
    owner = await start();
    client = open(owner.socket, quiet);
    expect(notices(await client.until(saved(after)))).toEqual([]);
  } finally { await close(); }
}, 90_000);

it("publishes Pi's visible custom messages in order, and reopens them without duplicates", async () => {
  const { start, open, stop, close } = await previewFixture({ startDelay: 500 });
  const inspectLine = (line: string) => expect(line).not.toContain("HIDDEN_NOTICE_PAYLOAD");
  try {
    let owner = await start();
    let client = open(owner.socket, inspectLine);
    await client.until(settled(0));
    client.send({ op: "prompt", rq: 1, message: NOTICES_PROMPT });
    const first = await client.until(rows => rows.some(row => row.text === WAIT_NOTICE));
    expect(first.map(row => row.text)).toEqual([NOTICES_PROMPT, "Waiting for the helper.", REPLICA_NOTICE, WAIT_NOTICE]);
    const [replica, wait] = first.filter(row => row.kind === "session-card");
    expect(replica).toMatchObject({ title: "Sub-agent stopped", caption: "check-helper · herdr:t5" });
    expect(wait).toMatchObject({ title: "Herdr agents stopped", caption: "herdr:t5", timestamp: expect.any(Number) });

    client.close();
    client = open(owner.socket, inspectLine);
    const finished = await client.until((rows, busy) => !busy && rows.at(-1)?.saved === true && rows.at(-1)?.text === "I received the wait result.");
    expect(finished.map(row => row.text)).toEqual([...first.map(row => row.text), "I received the wait result."]);
    expect([replica?.id, wait?.id]).toEqual([expect.stringMatching(/^p:/), expect.stringMatching(/^p:/)]);
    expect(finished.slice(2, 4).map(row => [row.id, row.saved])).toEqual([
      [expect.stringMatching(/^e:/), true], [expect.stringMatching(/^e:/), true],
    ]);
    client.send({ op: "copy", id: wait?.id, rq: 2 });
    expect(await client.result(2)).toEqual({ text: WAIT_NOTICE });

    client.close();
    await stop(owner.child);
    owner = await start();
    client = open(owner.socket, inspectLine);
    expect(withoutBrokerTextVersions(await client.until(settled(5)))).toEqual(withoutBrokerTextVersions(finished));
  } finally { await close(); }
}, 20_000);

it("copies saved Activity from its source before any tool details are requested", async () => {
  const thinking = `  **Plan**\n\u001b[33mReview\u001b[0m\n${"記".repeat(180_000)}\n  `;
  const args = { filter: "all" };
  const content = [{ type: "text", text: `\u001b[35m${"records/🐈\n".repeat(10_000)}\u001b[0m` }];
  const details = { literal: "line\r\nnext", count: 10_000 };
  const copyText = "  # Raw Chat\r\n`fixture`  ";
  const timestamp = Date.now();
  const { start, open, close } = await previewFixture({ savedMessages: [
    { role: "user", content: copyText, timestamp },
    { role: "assistant", content: [
      { type: "thinking", thinking },
      { type: "toolCall", id: "inventory-call", name: "preview_inventory", arguments: args },
    ], stopReason: "toolUse", timestamp, api: "openai-completions", provider: "rpc-preview-fixture", model: "fixture",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
    { role: "toolResult", toolCallId: "inventory-call", toolName: "preview_inventory", content, details, isError: false, timestamp },
  ] });
  try {
    const { socket } = await start();
    const client = open(socket);
    const [chat, thought, call] = await client.until(settled(3));
    expect([chat?.kind, thought?.kind, call?.kind]).toEqual(["user", "reasoning", "tool"]);
    expect(thought?.text).not.toContain("\u001b");
    expect(thought?.text?.length).toBeLessThan(thinking.length);
    expect(call).not.toHaveProperty("args");
    expect(call).not.toHaveProperty("content");

    client.send({ op: "copy", id: chat?.id, rq: 1 });
    client.send({ op: "copy", id: thought?.id, rq: 2 });
    expect(await client.result(1)).toEqual({ text: copyText });
    expect(await client.result(2)).toEqual({ text: thinking });

    const other = open(socket);
    await other.until(settled(3));
    const full = JSON.stringify({ args, content, details });
    client.send({ op: "copy-tool", id: call?.id, offset: 0, rq: 3 });
    const first = await client.result(3) as { text: string; total: number };
    expect(first.total).toBe(full.length);
    expect(first.text.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(64 * 1024);
    expect(first.text).toBe(full.slice(0, first.text.length));
    other.send({ op: "copy-tool", id: call?.id, offset: first.text.length, rq: 4 });
    expect(await other.result(4)).toMatchObject({ error: expect.any(String) });
    let text = first.text;
    for (let rq = 5; text.length < first.total; rq++) {
      client.send({ op: "copy-tool", id: call?.id, offset: text.length, rq });
      const chunk = await client.result(rq) as { text: string; total: number };
      expect(chunk.total).toBe(full.length);
      expect(chunk.text.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(chunk.text)).toBeLessThanOrEqual(64 * 1024);
      text += chunk.text;
    }
    expect(text).toBe(full);
  } finally { await close(); }
});

it("reopens saved tool details lazily and returns the full original copy independently of the preview", async () => {
  const preview = await previewFixture({ toolDetails: true });
  try {
    const { socket } = await preview.start();
    const client = preview.open(socket);
    const rows = await client.until((rows, busy) => !busy && rows.filter(row => row.kind === "tool").length === fixtureCalls.length);
    const row = (name: string) => rows.find(row => row.name === name)!;
    let rq = 0;
    async function request(op: string, id: string, options = {}) {
      const current = ++rq;
      client.send({ op, id, rq: current, ...options });
      return client.result(current);
    }

    expect(row("bash")).not.toHaveProperty("content");
    expect(row("bash")).not.toHaveProperty("args");
    expect(row("fixture_pending_call").status).toBe("no-result");
    const shell = fixtureCalls.find(call => call.name === "bash")!;
    expect(await request("tool", row("bash").id)).toMatchObject({
      terminal: { command: shell.args.command, output: (shell.result?.content[0] as { text: string }).text }, originalCopy: true,
    });

    const imageCall = row("mcp__agent_computer_use__computer_snapshot");
    const imageReply = await request("tool", imageCall.id) as { content: { bitmap: { id: string } }[] };
    expect(imageReply.content[0]).toEqual({ type: "image", bitmap: { id: expect.any(String), mime: "image/png", w: 640, h: 340 } });
    const asset = imageReply.content[0]!.bitmap.id;
    expect(await request("image", asset, { offset: 0 })).toEqual({ data: fixtureImage.data, total: fixtureImage.data.length });

    const longCall = row("inventory_export");
    const formatted = await request("tool", longCall.id);
    expect(formatted).toMatchObject({ truncated: true, content: [{ type: "text", text: expect.stringContaining("0001") }] });
    expect(JSON.stringify(formatted)).not.toContain("1550 │");

    expect(await request("copy-tool", longCall.id, { offset: 1 })).toMatchObject({ error: expect.any(String) });
    for (const id of [shell.name, imageCall.name!, longCall.name!]) {
      const original = fixtureCalls.find(call => call.name === id)!;
      const copied = await collectToolCopy(offset => request("copy-tool", row(id).id, { offset }));
      expect(copied).toBe(JSON.stringify({ args: original.args, content: original.result?.content, details: original.result?.details }));
    }
  } finally {
    await preview.close();
  }
}, 15_000);

it("reopens specialized panels and transfers exact source, command and raw result independently", async () => {
  const preview = await previewFixture({ specialties: true });
  try {
    const { socket } = await preview.start();
    const client = preview.open(socket);
    const rows = await client.until((rows, busy) => !busy && rows.filter(row => row.kind === "tool").length === 6);
    const [code, missing] = rows.filter(row => row.name === "codemode");
    const knownStart = specialtiesStart + 2000;
    expect(rows[0]).toMatchObject({ kind: "user", timestamp: specialtiesStart });
    expect(code).toMatchObject({ startedAt: knownStart, startSource: "recorded", clock: timestampLabel(knownStart) });
    expect(missing).toMatchObject({ clock: "~" + timestampLabel(specialtiesStart + 5000) });
    expect(missing).not.toHaveProperty("startedAt");
    expect(rows.filter(row => row.kind === "reasoning")).toMatchObject([{
      timestamp: specialtiesStart + 1000, usage: expect.stringContaining("↑20 ↓7"),
      thoughtHtml: expect.stringContaining("<strong>Plan the report</strong>"), saved: true,
    }]);
    expect(rows.find(row => row.text === "The script records above are ready.")).toMatchObject({
      kind: "assistant", timestamp: specialtiesStart + 7000,
    });
    const delivery = new RpcGuiHistory().project(rows).find(row => row.text === specialtiesDelivery);
    expect(delivery).toMatchObject({ kind: "delivery", timestamp: specialtiesStart + 9000,
      delivery: { body: "The sample is ready." } });
    let rq = 0;
    const request = async (op: string, id: string, fields: object = {}) => {
      const current = ++rq;
      client.send({ op, id, rq: current, ...fields });
      return client.result(current);
    };
    const copy = (id: string, field: string, nested?: string) =>
      collectToolCopy(offset => request("copy-tool", id, { nested, field, offset }));
    const script = await request("tool", code!.id);
    expect(script).toMatchObject({ codemode: true, sourceLength: scriptSource.length, sourceVersion: code!.version,
      parts: [{ kind: "text" }, { kind: "image", bitmap: { w: 640, h: 340 } }, { kind: "text" },
        { kind: "text" }, { kind: "console" }],
      nested: { calls: [
        { id: "group:fixture-script/1", count: 2 }, { name: "read" }, { name: "read" },
        { name: "replace" }, { name: "remote_powershell", durationMs: 182, exitCode: 0 }, { name: "web_search" },
        { name: "render_chart" }, { name: "search" },
      ] },
    });
    expect(script).not.toHaveProperty("source");
    expect(await collectToolCopy(offset => request("tool-source", code!.id, { offset, version: code!.version }))).toBe(scriptSource);
    expect(await request("tool-source", code!.id, { offset: 0, version: -1 })).toHaveProperty("error");
    expect(await copy(code!.id, "source")).toBe(scriptSource);
    expect(await copy(code!.id, "result")).toBe(JSON.stringify(scriptResult));
    expect(await request("tool", missing!.id)).not.toHaveProperty("nested");

    expect(await request("tool", code!.id, { nested: "fixture-script/3" })).toMatchObject({
      details: { diff: expect.stringContaining("count = 8") },
    });
    expect(await request("tool", code!.id, { nested: "fixture-script/4" })).toMatchObject({
      terminal: { target: "workbench", cwd: "C:/reports", exitCode: 0, elapsedMs: 182 },
    });
    expect(await copy(code!.id, "result", "fixture-script/4")).toBe(shellOutput);
    expect(await copy(code!.id, "cwd", "fixture-script/4")).toBe("C:/reports");
    expect(await request("tool", code!.id, { nested: "fixture-script/7" })).toHaveProperty("unavailable", true);
    expect(await request("tool", missing!.id, { nested: "fixture-script/3" })).toBe(null);

    for (const name of ["bash", "powershell", "remote_bash", "remote_powershell"]) {
      const row = rows.find(row => row.name === name)!;
      const exitCode = name === "remote_bash" ? 4 : 0;
      expect(row).toMatchObject({ exitCode, durationMs: 182 });
      expect(await request("tool", row.id)).toMatchObject({
        terminal: { exitCode, output: shellOutput, prompt: name.includes("powershell") ? "PS>" : "$" },
      });
      expect(await copy(row.id, "result")).toBe(shellOutput);
      if (name === "bash") expect(await copy(row.id, "command")).toBe(shellCommand);
    }
  } finally { await preview.close(); }
}, 15_000);

it("allows model catalogue and model controls during a live turn without relaxing their fences", async () => {
  const preview = await previewFixture();
  try {
    const { socket, sessionId } = await preview.start();
    const writer = preview.open(socket);
    await writer.until(settled(0));
    const reader = preview.open(socket, undefined, false);
    await reader.until(settled(0));
    writer.send({ op: "prompt", rq: 1, message: "Abort the scripted reply" });
    await writer.until((rows, busy) => busy && rows.some(row => row.streaming && row.text?.startsWith("The first chunk")));
    expect(await writer.result(1)).toMatchObject({ disposition: "started" });

    reader.send({ op: "model-catalogue", rq: 2, session: sessionId });
    expect(await reader.result(2)).toMatchObject({ error: expect.any(String) });
    reader.send({ op: "control", rq: 3, request: { action: "thinking", level: "high" } });
    expect(await reader.result(3)).toMatchObject({ error: expect.any(String) });
    writer.send({ op: "model-catalogue", rq: 4, session: "wrong-session" });
    expect(await writer.result(4)).toMatchObject({ error: expect.any(String) });
    writer.send({ op: "model-catalogue", rq: 5, session: sessionId });
    const catalogue = await writer.result(5) as { generation: string; models: { id: string }[] };
    expect(catalogue.models.map(model => model.id)).toContain("rpc-preview-fixture/fixture-thinking");
    const scoped = { action: "scoped-model", model: "rpc-preview-fixture/fixture-thinking", sessionId, generation: catalogue.generation };
    writer.send({ op: "control", rq: 6, request: { ...scoped, sessionId: "wrong-session" } });
    expect(await writer.result(6)).toMatchObject({ error: expect.any(String) });
    writer.send({ op: "control", rq: 7, request: { ...scoped, generation: "0".repeat(64) } });
    expect(await writer.result(7)).toMatchObject({ error: expect.any(String) });
    writer.send({ op: "control", rq: 8, request: { ...scoped, model: "rpc-preview-fixture/not-in-scope" } });
    expect(await writer.result(8)).toMatchObject({ error: expect.any(String) });
    writer.send({ op: "control", rq: 9, request: scoped });
    expect(await writer.result(9)).toEqual({ ok: true });
    writer.send({ op: "control", rq: 10, request: { action: "thinking", level: "high" } });
    expect(await writer.result(10)).toEqual({ ok: true });
    writer.send({ op: "control", rq: 11, request: { action: "model", model: "rpc-preview-fixture/fixture" } });
    expect(await writer.result(11)).toMatchObject({ provider: "rpc-preview-fixture", id: "fixture" });
    writer.send({ op: "abort", rq: 12 });
    expect(await writer.result(12)).toEqual({ ok: true });
  } finally { await preview.close(); }
}, 30_000);

it("reopens a single Pi RPC writer mid-stream and restores the same chronological history from its saved session", async () => {
  const { start, open, stop, close } = await previewFixture();
  function compare(a: Row[], b: Row[]) {
    const withoutVersion = (part: Row[]) => part.map(({ version: _version, ...row }) => row);
    expect(withoutVersion(a)).toEqual(withoutVersion(b));
  }
  try {
    let owner = await start();
    let client = open(owner.socket);
    await client.until(settled(0));
    client.send({ op: "prompt", rq: 1, message: SAVED_PROMPT });
    const seed = await client.until(settled(2));
    client.send({ op: "copy", rq: 31, id: seed[0]?.id });
    client.send({ op: "copy", rq: 32, id: seed[1]?.id });
    expect(await client.result(31)).toEqual({ text: SAVED_PROMPT });
    expect(await client.result(32)).toEqual({ text: RICH_REPLY });
    client.close();
    await stop(owner.child);

    owner = await start();
    client = open(owner.socket);
    compare(withoutBrokerTextVersions(seed), withoutBrokerTextVersions(await client.until(settled(2))));
    const detached = open(owner.socket);
    await detached.until(settled(2));
    detached.send({ op: "prompt", rq: 20, message: "Must not enter Pi" });
    expect(await detached.result(20)).toMatchObject({ error: expect.any(String) });
    client.send({ op: "prompt", rq: 2, message: LIVE_PROMPT });
    const during = await detached.until((rows, busy) => busy && rows.some(row => row.streaming && row.text?.startsWith("I’ll inspect")));
    expect(during.at(-1)?.saved).toBe(false);
    detached.close();
    const reopened = open(owner.socket);
    const continued = await reopened.until((rows, busy) => busy && rows.length >= during.length);
    expect(continued.slice(0, 3).map(row => row.id)).toEqual(during.slice(0, 3).map(row => row.id));
    const [always, after] = await Promise.all([client.until(settled(8)), reopened.until(settled(8))]);
    compare(always, after);
    expect(after.map(row => row.name ?? row.kind)).toEqual(["user", "assistant", "user", "assistant", "read", "bash", "preview_inventory", "assistant"]);
    expect(after.filter(row => row.kind === "tool").map(row => row.status)).toEqual(["completed", "completed", "completed"]);
    expect(new Set(after.map(row => row.id)).size).toBe(8);
    await stop(owner.child);

    owner = await start();
    client = open(owner.socket);
    compare(withoutBrokerTextVersions(after), withoutBrokerTextVersions(await client.until(settled(8))));
    client.send({ op: "model-catalogue", rq: 39, session: owner.sessionId });
    const catalogue = await client.result(39) as { generation: string };
    client.send({ op: "control", rq: 40, request: { action: "scoped-model", model: "rpc-preview-fixture/fixture-thinking", sessionId: owner.sessionId, generation: catalogue.generation } });
    expect(await client.result(40)).toEqual({ ok: true });
    client.send({ op: "control", rq: 41, request: { action: "thinking", level: "high" } });
    expect(await client.result(41)).toEqual({ ok: true });
    await client.until((_rows, _busy, state) => (state as { thinking: string }).thinking === "high");
    client.send({ op: "prompt", rq: 42, message: "Abort the scripted reply" });
    await client.until((rows, busy) => busy && rows.some(row => row.streaming && row.text?.startsWith("The first chunk")));
    client.send({ op: "abort", rq: 43 });
    expect(await client.result(43)).toEqual({ ok: true });
    const stopped = await client.until((rows, busy) => !busy && rows.length > after.length);
    expect(stopped.at(-1)?.kind).toBe("notice");
  } finally {
    await close();
  }
}, 30_000);

it("shows a terminal reply before the session checkpoint and copies the same source after saving", async () => {
  const preview = await previewFixture();
  try {
    const { socket } = await preview.start();
    const client = preview.open(socket);
    await client.until(settled(0));
    client.send({ op: "prompt", rq: 1, message: SAVED_PROMPT });
    const first = await client.until(rows => rows.some(row => row.text === RICH_REPLY && !row.streaming));
    const reply = first.find(row => row.text === RICH_REPLY)!;
    expect(reply).toMatchObject({ kind: "assistant", saved: false });
    expect(reply.streaming).not.toBe(true);
    client.send({ op: "copy", rq: 2, id: reply.id });
    expect(await client.result(2)).toEqual({ text: RICH_REPLY });

    const final = await client.until(settled(2));
    expect(reply.id).toMatch(/^p:/);
    expect(final[1]).toMatchObject({ id: expect.stringMatching(/^e:.*\.0$/), text: RICH_REPLY, saved: true });
    client.send({ op: "copy", rq: 3, id: reply.id });
    expect(await client.result(3)).toEqual({ text: RICH_REPLY });
    client.send({ op: "reply", rq: 4, id: reply.id });
    const details = await client.result(4) as { livePages: { from: number; hash: string }[] };
    const [{ from, hash }] = details.livePages;
    client.send({ op: "livePage", rq: 5, id: reply.id, from, hash });
    expect(await client.result(5)).toEqual({ html: LIVE_PAGE_HTML });
  } finally {
    await preview.close();
  }
}, 15_000);

it("rejects an oversized pasted draft without sending it or disconnecting the writer", async () => {
  const preview = await previewFixture({ savedText: "z".repeat(1024 * 1024) });
  let client: RpcPreviewClient | undefined;
  try {
    const { socket, sessionId } = await preview.start();
    let state: { rows: Row[]; busy: boolean; writable: boolean } | undefined;
    const writes: string[] = [];
    client = new RpcPreviewClient((program, args) => {
      const relay = spawn(program, args);
      return {
        onLine: callback => createInterface({ input: relay.stdout }).on("line", callback),
        onExit: callback => relay.once("exit", callback),
        write: line => { writes.push(line); relay.stdin.write(line + "\n"); },
        kill: () => { relay.kill(); },
      };
    }, { timer: { after: (ms, callback) => { setTimeout(callback, ms).unref(); } } }, { socket },
    (rows, busy, _failure, composer) => {
      state = { rows: rows as Row[], busy, writable: (composer as { writable: boolean }).writable };
    }, () => { state = undefined; });
    await expect.poll(() => state).toMatchObject({ rows: [{ id: "e:seed0" }], busy: false, writable: true });

    // Every raw line break or quote takes two JSON code units. The draft itself is under 128 Ki.
    const pasted = ("line \"quoted\"\n").repeat(8_500);
    expect(pasted.length).toBeLessThan(128 * 1024);
    expect(JSON.stringify(pasted).length).toBeGreaterThan(128 * 1024);
    const writesBeforePrompt = [...writes];
    expect(await client.request("prompt", { message: pasted })).toMatchObject({ error: expect.any(String) });
    expect(writes).toEqual(writesBeforePrompt);

    // Copy must fail explicitly, never use the projected large-history placeholder as source.
    const copy = await client.request("copy", { id: "e:seed0" });
    expect(copy).toMatchObject({ error: expect.any(String) });
    expect(copy).not.toHaveProperty("text");
    const catalogue = await client.request("model-catalogue", { session: sessionId }) as { generation: string };
    expect(await client.request("control", { request: { action: "scoped-model", model: "rpc-preview-fixture/fixture-thinking", sessionId, generation: catalogue.generation } }))
      .toEqual({ ok: true });
    expect(await client.request("prompt", { message: SAVED_PROMPT })).not.toHaveProperty("error");
    await expect.poll(() => state).toMatchObject({
      rows: [{ id: "e:seed0" }, { kind: "user", text: SAVED_PROMPT }, { kind: "assistant", text: RICH_REPLY }],
      busy: false, writable: true,
    });
    expect(client.closed).not.toBe(true);
  } finally {
    client?.close();
    await preview.close();
  }
}, 15_000);

it("includes the wait before Pi receives the provider's first stream event in fallback TTFT", async () => {
  const startDelay = 600;
  const preview = await previewFixture({ startDelay });
  try {
    const client = preview.open((await preview.start()).socket);
    await client.until(settled(0));
    client.send({ op: "prompt", rq: 1, message: SAVED_PROMPT });
    let text = "";
    await client.until((rows, busy, composer) => {
      if (!settled(2)(rows, busy)) return false;
      text = (composer as { footerRight: { text: string }[] }).footerRight[0]?.text ?? "";
      return true;
    });
    const ttft = Number(/\b([0-9.]+)s ttft/.exec(text)?.[1]);
    expect(ttft).toBeGreaterThanOrEqual(startDelay / 1000);
  } finally {
    await preview.close();
  }
}, 15_000);
