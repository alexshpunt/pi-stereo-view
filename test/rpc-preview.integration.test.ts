import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { LIVE_PROMPT, SAVED_PROMPT } from "./fixtures/rpc-preview-provider.ts";

const broker = fileURLToPath(new URL("../scripts/serve-herdr-rpc-preview.ts", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/rpc-preview-provider.ts", import.meta.url));

type Row = { id: string; kind: string; name?: string; text?: string; status?: string; saved?: boolean; streaming?: boolean; version?: number };

function view(path: string) {
  const socket = connect(path);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  socket.write('{"op":"subscribe"}\n');
  const current: Row[] = [];
  return {
    close: () => socket.destroy(),
    send: (op: object) => socket.write(JSON.stringify(op) + "\n"),
    async until(match: (rows: Row[], busy: boolean) => boolean) {
      for (;;) {
        const { value, done } = await lines.next();
        if (done) throw new Error("RPC preview closed before the requested state");
        const packet = JSON.parse(value);
        if (packet.type === "reset") current.length = 0;
        if (packet.type === "rows") current.splice(packet.at, packet.rows.length, ...packet.rows);
        if (packet.type !== "ready") continue;
        if (packet.failure) throw new Error(packet.failure);
        current.length = packet.count;
        if (match(current, packet.busy)) return current.slice();
      }
    },
  };
}

it("reopens a single Pi RPC writer mid-stream and restores the same chronological history from its saved session", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "stereo-rpc-integration-"));
  await writeFile(join(cwd, "preview.txt"), "A fixture file\n");
  const env = { ...process.env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(cwd, "agent"),
    PI_RPC_PREVIEW_PI: process.env.PI_RPC_PREVIEW_PI ?? "pi", RPC_PREVIEW_FIXTURE_CHUNK_MS: "80" };
  const args = ["-ne", "-ns", "-np", "-e", fixture, "--provider", "rpc-preview-fixture", "--model", "fixture", "--session", join(cwd, "session.jsonl")];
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
  const settled = (count: number) => (rows: Row[], busy: boolean) => !busy && rows.length === count;
  function compare(a: Row[], b: Row[]) {
    const withoutVersion = (part: Row[]) => part.map(({ version: _version, ...row }) => row);
    expect(withoutVersion(a)).toEqual(withoutVersion(b));
  }
  async function stop(child: ChildProcessWithoutNullStreams) {
    if (child.exitCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  try {
    let owner = await start();
    let client = open(owner.socket);
    await client.until(settled(0));
    client.send({ op: "prompt", rq: 1, message: SAVED_PROMPT });
    const seed = await client.until(settled(2));
    client.close();
    await stop(owner.child);

    owner = await start();
    client = open(owner.socket);
    compare(seed, await client.until(settled(2)));
    const detached = open(owner.socket);
    await detached.until(settled(2));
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
    compare(after, await open(owner.socket).until(settled(8)));
  } finally {
    for (const client of views) client.close();
    await Promise.all(children.map(stop));
    await rm(cwd, { force: true, recursive: true });
  }
}, 30_000);
