import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const exec = promisify(execFile);
const root = resolve(".");
const core = process.env.HERDR_TEST_CORE;
const paste = process.env.PI_STEREO_TEST_PASTE;
const orchestration = process.env.PI_STEREO_TEST_ORCHESTRATION;
const runtime = join(root, "src/rpc-pane-runtime.ts");
const provider = join(root, "test/fixtures/lpt-2818-teleport-provider.ts");
const notice = join(root, "test/fixtures/lpt-2818-startup-notice.ts");

type Terminal = { pid: number; state: string; labels: Record<string, string> };
type Route = { owner: number; pid: number; session: string; socket: string };

async function until<T>(probe: () => Promise<T | undefined>, what: string, timeout = 60_000): Promise<T> {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try { const result = await probe(); if (result !== undefined) return result; } catch (error) {
      if (error instanceof Error && error.message.includes(" exited:")) throw error;
      last = error;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${what}`, { cause: last });
}

/** The same JSONL request Herdr App sends as rpc-initial; no GUI subscription. */
async function sendInitial(route: Route, id: string, text: string) {
  const socket = createConnection(route.socket);
  socket.setEncoding("utf8");
  return await new Promise<{ id: string; outcome: string }>((resolve, reject) => {
    let input = "";
    socket.setTimeout(15_000, () => socket.destroy(new Error("initial message timed out")));
    socket.on("error", reject);
    socket.on("connect", () => socket.write(JSON.stringify({ v: 1, op: "send", id, text, from: "app", deadline: Date.now() + 10_000 }) + "\n"));
    socket.on("data", chunk => { input += chunk; });
    socket.on("end", () => { try { resolve(JSON.parse(input.trim())); } catch (error) { reject(error); } });
  }).finally(() => socket.destroy());
}

const unavailable = process.platform !== "linux" || !core || !paste || !orchestration;
test.skipIf(unavailable)("real headless helpers accept the initial task while startup notifications append history", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "stereo-headless-initial-")));
  const agent = join(dir, "agent"), work = join(dir, "work"), run = join(dir, "run"), config = join(dir, "config"), state = join(dir, "state");
  const env = { PATH: `${join(root, "node_modules/.bin")}:/usr/bin:/bin`, HOME: dir, USER: process.env.USER,
    LOGNAME: process.env.LOGNAME, LANG: "C.UTF-8", TERM: "xterm-256color", HC_SESSION: `headless-initial-${process.pid}`,
    HC_SOCKET: join(run, "core.sock"), HC_BIN: core!, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: run,
    PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_STEREO_SHARED_BROKER: "0" };
  const hc = async (...args: string[]) => (await exec(core!, args, { cwd: work, env })).stdout;
  const names = ["initial-one", "initial-two", "initial-three"];
  let started = false;
  try {
    for (const path of [agent, work, run, join(config, "herdr-core"), state]) await mkdir(path, { recursive: true });
    await writeFile(join(config, "herdr-core/config.toml"), "sleep_after = 0\nnotes = false\n");
    await writeFile(join(agent, "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
    await hc("server", "start");
    started = true;
    await Promise.all(names.map(name => hc("run", "--bg", "--keep", "--no-parent", "--no-notify", "--name", name, "--cwd", work,
      process.execPath, runtime, "launch", "-ne", "-ns", "-np", "-e", join(root, "src/index.ts"), "-e", provider,
      "-e", paste!, "-e", orchestration!, "-e", notice, "--provider", "teleport-fixture", "--model", "base")));
    await Promise.all(names.map(async name => {
      const record = async () => JSON.parse(await hc("get", name, "--json")) as Terminal;
      const route = await until(async () => {
        const pane = await record();
        if (pane.state !== "live") throw new Error(`${name} exited: ${JSON.stringify(pane.labels)}`);
        if (!pane.labels["herdr.rpc"]) return;
        return JSON.parse(pane.labels["herdr.rpc"]) as Route;
      }, `${name} route`);
      const initial = `initial task ${name}`;
      const result = await sendInitial(route, `rpc-initial-${name}`, initial);
      expect(["queued", "submitted"]).toContain(result.outcome);
      const file = await until(async () => {
        const sessions = join(agent, "sessions");
        const dirs = await readdir(sessions, { recursive: true });
        return dirs.find(path => String(path).endsWith(`_${route.session}.jsonl`)) ? join(sessions, String(dirs.find(path => String(path).endsWith(`_${route.session}.jsonl`)))) : undefined;
      }, `${name} session`);
      await until(async () => {
        const pane = await record();
        if (pane.state !== "live") throw new Error(`${name} exited: ${JSON.stringify(pane.labels)}`);
        const entries = (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { type?: string; customType?: string; message?: { role?: string; content?: unknown } });
        const notification = entries.some(entry => entry.type === "custom_message" && entry.customType === "startup-notice-fixture");
        const task = entries.some(entry => entry.type === "message" && entry.message?.role === "user" && JSON.stringify(entry.message.content).includes(initial));
        return notification && task ? true : undefined;
      }, `${name} startup notice and initial task`);
      const current = await record();
      expect(current.state).toBe("live");
      expect(current.pid).toBe(route.owner);
      expect(current.labels["herdr.rpc.error"] ?? "").toBe("");
    }));
  } catch (error) {
    if (process.env.LPT2818_INITIAL_EVIDENCE) {
      await mkdir(process.env.LPT2818_INITIAL_EVIDENCE, { recursive: true });
      await cp(agent, join(process.env.LPT2818_INITIAL_EVIDENCE, "agent"), { recursive: true }).catch(() => {});
    }
    throw error;
  } finally {
    if (started) {
      await Promise.all(names.map(name => hc("kill", name).catch(() => {})));
      await hc("server", "stop").catch(() => {});
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 150_000);

test.skipIf(unavailable)("real Core and Pi stay on the same route through a slow startup", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "stereo-slow-start-")));
  const agent = join(dir, "agent"), work = join(dir, "work"), run = join(dir, "run"), config = join(dir, "config"), state = join(dir, "state");
  const slow = join(dir, "slow.ts");
  const env = { PATH: `${join(root, "node_modules/.bin")}:/usr/bin:/bin`, HOME: dir, USER: process.env.USER,
    LOGNAME: process.env.LOGNAME, LANG: "C.UTF-8", TERM: "xterm-256color", HC_SESSION: `slow-start-${process.pid}`,
    HC_SOCKET: join(run, "core.sock"), HC_BIN: core!, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: run,
    PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_STEREO_SHARED_BROKER: "0" };
  const hc = async (...args: string[]) => (await exec(core!, args, { cwd: work, env })).stdout;
  const record = async () => JSON.parse(await hc("get", "slow-start", "--json")) as Terminal;
  let started = false;
  try {
    for (const path of [agent, work, run, join(config, "herdr-core"), state]) await mkdir(path, { recursive: true });
    await writeFile(join(config, "herdr-core/config.toml"), "sleep_after = 0\nnotes = false\n");
    await writeFile(join(agent, "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
    // Delay the real Pi's session startup, not the broker or a fake RPC process.
    await writeFile(slow, `export default function(pi) { pi.on('session_start', async () => { await new Promise(resolve => setTimeout(resolve, 70000)); }); }`);
    await hc("server", "start"); started = true;
    await hc("run", "--bg", "--keep", "--no-parent", "--no-notify", "--name", "slow-start", "--cwd", work,
      process.execPath, runtime, "launch", "-ne", "-ns", "-np", "-e", join(root, "src/index.ts"), "-e", provider,
      "-e", paste!, "-e", orchestration!, "-e", slow, "--provider", "teleport-fixture", "--model", "base");
    const route = await until(async () => {
      const pane = await record();
      if (pane.state !== "live") throw new Error(`slow-start exited: ${JSON.stringify(pane.labels)}`);
      if (!pane.labels["herdr.rpc"]) return;
      return JSON.parse(pane.labels["herdr.rpc"]) as Route;
    }, "early route");
    await new Promise(resolve => setTimeout(resolve, 65_000));
    const waiting = await record();
    expect(waiting.state).toBe("live");
    expect(waiting.pid).toBe(route.owner);
    expect(waiting.labels["herdr.rpc.error"] ?? "").toBe("");
    expect(JSON.parse(waiting.labels["herdr.rpc"]!)).toMatchObject(route);
    const result = await sendInitial(route, "slow-start-probe", "slow startup completed");
    expect(["queued", "submitted"]).toContain(result.outcome);
    const after = await record();
    expect(after.pid).toBe(route.owner);
    expect(after.labels["herdr.rpc.error"] ?? "").toBe("");
  } finally {
    if (started) { await hc("kill", "slow-start").catch(() => {}); await hc("server", "stop").catch(() => {}); }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 130_000);
