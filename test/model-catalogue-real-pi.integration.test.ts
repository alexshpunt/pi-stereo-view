import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const broker = fileURLToPath(new URL("../scripts/serve-herdr-rpc-preview.ts", import.meta.url));
const pi = fileURLToPath(new URL("../node_modules/.bin/pi", import.meta.url));
const alpha = "catalogue-fixture/alpha";
const beta = "catalogue-fixture/beta";

type Page = { sessionId: string; generation: string; scope: string; models: { id: string }[]; nextCursor: number | null };

// A real Pi process, with isolated settings and dummy credentials. Nothing sends a prompt.
async function withBroker(enabledModels: string[] | undefined, run: (client: Client, session: string) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), "stereo-model-catalogue-"));
  let child: ChildProcessWithoutNullStreams | undefined;
  let client: Client | undefined;
  let stderr = "";
  try {
    const agent = join(cwd, "agent");
    await mkdir(agent);
    await writeFile(join(agent, "settings.json"), JSON.stringify(enabledModels === undefined ? {} : { enabledModels }));
    await writeFile(join(agent, "models.json"), JSON.stringify({ providers: {
      "catalogue-fixture": { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "dummy",
        models: [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }] },
    } }));
    child = spawn(process.execPath, [broker, "--", "-ne", "-ns", "-np", "--provider", "catalogue-fixture", "--model", "alpha"], {
      cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: process.env.TMPDIR, LANG: "C.UTF-8",
        PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent, PI_RPC_PREVIEW_PI: pi },
    });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const output = createInterface({ input: child.stdout });
    const first = await output[Symbol.asyncIterator]().next();
    output.close();
    if (first.done) throw new Error(`Broker exited before startup: ${stderr}`);
    const started = JSON.parse(first.value) as { mode: string; socket: string; sessionId: string };
    expect(started.mode).toBe("rpc");
    client = new Client(started.socket);
    await client.ready();
    await run(client, started.sessionId);
  } finally {
    client?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    await rm(cwd, { recursive: true, force: true });
  }
}

class Client {
  private socket: Socket;
  private lines: AsyncIterator<string>;
  private nextRequest = 0;
  private path: string;
  constructor(path: string, writable = true) {
    this.path = path;
    this.socket = connect(path);
    this.lines = createInterface({ input: this.socket })[Symbol.asyncIterator]();
    this.socket.write(JSON.stringify({ op: "subscribe", writable }) + "\n");
  }
  async currentModel() {
    const observer = new Client(this.path, false);
    try { return (await observer.ready()).model; } finally { observer.close(); }
  }
  close() { this.socket.destroy(); }
  private async packet() {
    const line = await this.lines.next();
    if (line.done) throw new Error("Broker socket closed");
    const packet = JSON.parse(line.value);
    if (packet.type === "ready" && packet.failure) throw new Error(packet.failure);
    return packet;
  }
  async ready(): Promise<{ model?: string }> {
    for (;;) {
      const packet = await this.packet();
      if (packet.type === "ready") return packet.composer;
    }
  }
  async request(message: object): Promise<any> {
    const rq = ++this.nextRequest;
    this.socket.write(JSON.stringify({ ...message, rq }) + "\n");
    for (;;) {
      const packet = await this.packet();
      if (packet.type === "response" && packet.rq === rq) return packet.result;
    }
  }
  catalogue(session: string): Promise<Page> { return this.request({ op: "model-catalogue", session }); }
  select(session: string, generation: string, model: string) {
    return this.request({ op: "control", request: { action: "scoped-model", sessionId: session, generation, model } });
  }
}

it("preserves legacy model selection without catalogue tokens", async () => {
  await withBroker([alpha], async client => {
    expect(await client.request({ op: "control", request: { action: "model", model: beta } })).toMatchObject({ provider: "catalogue-fixture", id: "beta" });
    expect(await client.currentModel()).toBe(beta);
    expect(await client.request({ op: "control", request: { action: "model", model: "missing/model" } })).toHaveProperty("error");
    expect(await client.currentModel()).toBe(beta);
  });
}, 90_000);

it("uses the real Pi session scope for broker catalogue and model selection", async () => {
  let oldGeneration = "";
  await withBroker(undefined, async (client, session) => {
    const page = await client.catalogue(session);
    expect(page.sessionId).toBe(session);
    expect(page.scope).toBe("all");
    expect(page.models.map(model => model.id)).toEqual(expect.arrayContaining([alpha, beta]));
    expect(page.nextCursor).toBeNull();
    oldGeneration = page.generation;
    expect(await client.select(session, page.generation, beta)).toEqual({ ok: true });
    expect(await client.currentModel()).toBe(beta);
  });
  await withBroker([alpha], async (client, session) => {
    expect(await client.select(session, "0".repeat(64), alpha)).toHaveProperty("error");
    const page = await client.catalogue(session);
    expect(page.scope).toBe("scoped");
    expect(page.models.map(model => model.id)).toEqual([alpha]);
    expect(await client.request({ op: "control", request: { action: "scoped-model", sessionId: session, model: alpha } })).toHaveProperty("error");
    expect(await client.request({ op: "control", request: { action: "scoped-model", generation: page.generation, model: alpha } })).toHaveProperty("error");
    expect(await client.select("different-session", page.generation, alpha)).toHaveProperty("error");
    expect(page.generation).not.toBe(oldGeneration);
    expect(await client.select(session, oldGeneration, alpha)).toHaveProperty("error");
    expect(await client.select(session, page.generation, beta)).toHaveProperty("error");
    expect(await client.currentModel()).toBe(alpha);
    expect(await client.select(session, page.generation, alpha)).toEqual({ ok: true });
  });
  await withBroker(["catalogue-fixture/no-such-model"], async (client, session) => {
    const page = await client.catalogue(session);
    expect(page.scope).toBe("scoped");
    expect(page.models).toEqual([]);
    expect(await client.select(session, page.generation, alpha)).toHaveProperty("error");
  });
}, 90_000);
