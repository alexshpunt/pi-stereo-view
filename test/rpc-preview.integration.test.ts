import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { RpcPreviewClient } from "../herdr/mods/stereo-view/rpc-preview-client.js";
import { LIVE_PAGE_HTML, LIVE_PROMPT, RICH_REPLY, SAVED_PROMPT } from "./fixtures/rpc-preview-provider.ts";
import { fixtureCalls, fixtureImage, toolDetailsSession } from "./fixtures/rpc-tool-details-session.ts";
import { collectToolCopy } from "../herdr/mods/stereo-view/tool-renderers/copy.js";

const broker = fileURLToPath(new URL("../scripts/serve-herdr-rpc-preview.ts", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/rpc-preview-provider.ts", import.meta.url));

type Row = { id: string; kind: string; name?: string; text?: string; status?: string; saved?: boolean; streaming?: boolean; version?: number };

function view(path: string, writable = true) {
  const socket = connect(path);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  socket.write(JSON.stringify({ op: "subscribe", writable }) + "\n");
  const current: Row[] = [];
  const replies = new Map<number, unknown>();
  let composer: unknown;
  const packet = async () => {
    const { value, done } = await lines.next();
    if (done) throw new Error("RPC preview closed before the requested state");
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

async function previewFixture(options: { startDelay?: number; savedText?: string; toolDetails?: boolean } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "stereo-rpc-integration-"));
  const session = join(cwd, "session.jsonl");
  await writeFile(join(cwd, "preview.txt"), "A fixture file\n");
  if (options.toolDetails) {
    await writeFile(session, toolDetailsSession(cwd, "rpc-preview-fixture", "fixture"));
  } else if (options.savedText) {
    const timestamp = new Date().toISOString();
    await writeFile(session, [
      { type: "session", version: 3, id: "00000000-0000-4000-8000-000000000001", timestamp, cwd },
      { type: "message", id: "seed", parentId: null, timestamp, message: { role: "user", content: options.savedText, timestamp: Date.now() } },
    ].map(line => JSON.stringify(line)).join("\n") + "\n");
  }
  const env = { ...process.env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(cwd, "agent"),
    PI_RPC_PREVIEW_PI: process.env.PI_RPC_PREVIEW_PI ?? "pi", RPC_PREVIEW_FIXTURE_CHUNK_MS: "80",
    RPC_PREVIEW_FIXTURE_START_MS: String(options.startDelay ?? 0), RPC_PREVIEW_FIXTURE_TIMING_FOOTER: options.startDelay ? "1" : "0" };
  const args = ["-ne", "-ns", "-np", "-e", fixture, "--provider", "rpc-preview-fixture", "--model", "fixture", "--session", session];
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
    return { child, socket: value.socket as string };
  };
  const open = (path: string) => {
    const client = view(path);
    views.push(client);
    return client;
  };
  async function stop(child: ChildProcessWithoutNullStreams) {
    if (child.exitCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  async function close() {
    for (const client of views) client.close();
    await Promise.all(children.map(stop));
    await rm(cwd, { force: true, recursive: true });
  }
  return { start, open, stop, close };
}

const settled = (count: number) => (rows: Row[], busy: boolean) => !busy && rows.length === count;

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
    expect(await request("tool", row("bash").id)).toEqual({ args: shell.args, content: shell.result?.content, originalCopy: true });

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
    compare(seed, await client.until(settled(2)));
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
    compare(after, await client.until(settled(8)));
    client.send({ op: "control", rq: 40, request: { action: "model", model: "rpc-preview-fixture/fixture-thinking" } });
    expect(await client.result(40)).toMatchObject({ id: "fixture-thinking" });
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
    expect(final[1]).toMatchObject({ id: reply.id, text: RICH_REPLY, saved: true });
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
    const { socket } = await preview.start();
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
    await expect.poll(() => state).toMatchObject({ rows: [{ id: "m0" }], busy: false, writable: true });

    // Every raw line break or quote takes two JSON code units. The draft itself is under 128 Ki.
    const pasted = ("line \"quoted\"\n").repeat(8_500);
    expect(pasted.length).toBeLessThan(128 * 1024);
    expect(JSON.stringify(pasted).length).toBeGreaterThan(128 * 1024);
    expect(await client.request("prompt", { message: pasted })).toMatchObject({ error: expect.any(String) });
    expect(writes).toHaveLength(1);

    // Copy must fail explicitly, never use the projected large-history placeholder as source.
    const copy = await client.request("copy", { id: "m0" });
    expect(copy).toMatchObject({ error: expect.any(String) });
    expect(copy).not.toHaveProperty("text");
    expect(await client.request("control", { request: { action: "model", model: "rpc-preview-fixture/fixture-thinking" } }))
      .toMatchObject({ id: "fixture-thinking" });
    expect(await client.request("prompt", { message: SAVED_PROMPT })).not.toHaveProperty("error");
    await expect.poll(() => state).toMatchObject({
      rows: [{ id: "m0" }, { kind: "user", text: SAVED_PROMPT }, { kind: "assistant", text: RICH_REPLY }],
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
