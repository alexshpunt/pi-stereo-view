import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brokerDirectory } from "../src/shared-broker-election.mjs";

const exec = promisify(execFile);
export const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const coreBinary = process.env.HERDR_TEST_CORE;
export const pasteExtension = process.env.PI_STEREO_TEST_PASTE;
export const orchestrationExtension = process.env.PI_STEREO_TEST_ORCHESTRATION;
export const teleportExtension = process.env.PI_STEREO_TEST_TELEPORT;
export const runtimeFile = join(root, "src/rpc-pane-runtime.ts");
export const archiveExtension = join(root, "src/index.ts");
export const modelExtension = join(root, "test/fixtures/real-pane-provider.ts");
export const hooksExtension = join(root, "test/fixtures/pane-test-hooks.ts");
export const processBridgeExtension = join(root, "test/fixtures/lpt-2660-process-bridge.js");
export const piEntry = join(root, "node_modules/.bin/pi");

export type TerminalRecord = {
  address: string; name?: string; pid: number; state: string; keep?: boolean; argv?: string[];
  exit_code?: number | null; signal?: string | null; labels: Record<string, string>;
  recovery?: { state: string; revision: number; command: string[]; folder: string; env: Record<string, string>;
    stable_since_ms?: number | null; attempts?: number; last_attempt_ms?: number | null };
  exit_fallback?: { env_policy?: string } | null;
};
export type Route = { version: 1; owner: number; pid: number; session: string; socket: string; agentDir?: string };
export type PiLabel = { version: number; pid: number; session: string; rpcOwner?: number; inspect?: number;
  startup?: string; socket?: string; token?: string };

let sessionCounter = 0;

export function realCoreAvailable(...extensions: Array<string | undefined>): boolean {
  return process.platform === "linux" && !!coreBinary && extensions.every(Boolean);
}

export async function until<T>(probe: () => T | undefined | Promise<T | undefined>, what: string, timeout = 60_000): Promise<T> {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try { const value = await probe(); if (value !== undefined) return value; }
    catch (error) { last = error; }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}`, { cause: last });
}

export function sessionFiles(agentDir: string): string[] {
  const directory = join(agentDir, "sessions");
  if (!existsSync(directory)) return [];
  return (readdirSync(directory, { recursive: true, encoding: "utf8" }) as string[])
    .filter(name => name.endsWith(".jsonl")).map(name => join(directory, name)).sort();
}

export function sessionFileById(agentDir: string, sessionId: string): string | undefined {
  return sessionFiles(agentDir).find(file => file.endsWith(`_${sessionId}.jsonl`));
}

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function processArgv(pid: number): string[] {
  return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1);
}

/** The exact argv real Pi received, recorded by the pane test extension before Pi changes its process title. */
export function recordedArgv(agentDir: string, pid: number): string[] {
  return JSON.parse(readFileSync(join(agentDir, "pane-test-argv", `argv-${pid}.json`), "utf8")) as string[];
}

export function processEnv(pid: number): string[] {
  return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean);
}

export function diagnosticLog(agentDir: string, terminal: string): string {
  const path = join(agentDir, "herdr-orchestration/pane-recovery", `${terminal}.diagnostic.log`);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

export function diagnosticLines(agentDir: string, terminal: string): Array<Record<string, string>> {
  const text = diagnosticLog(agentDir, terminal).trim();
  return text ? text.split("\n").map(line => JSON.parse(line) as Record<string, string>) : [];
}

export type RealCore = Awaited<ReturnType<typeof startRealCore>>;

/** One isolated real Herdr Core, with symlinks or copies only for test extensions/fault injection. */
export async function startRealCore(options: {
  prefix?: string; shared?: boolean; copyRuntime?: boolean; env?: Record<string, string>;
  runtimeMutations?: Array<(files: { runtime: string; root: string }) => Promise<void> | void>;
} = {}) {
  if (!coreBinary) throw new Error("HERDR_TEST_CORE is required for real Core tests");
  const dir = await realpath(await mkdtemp(join(tmpdir(), `stereo-${options.prefix ?? "pane"}-`)));
  const work = join(dir, "work"), agent = join(dir, "agent"), runDir = join(dir, "run");
  const config = join(dir, "config"), state = join(dir, "state");
  for (const path of [work, agent, runDir, config, state, join(config, "herdr-core")]) await mkdir(path, { recursive: true });
  await writeFile(join(config, "herdr-core/config.toml"), "sleep_after = 0\nnotes = false\n");
  await writeFile(join(agent, "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
  let runtime = runtimeFile;
  if (options.copyRuntime) {
    const copied = join(dir, "runtime");
    await Promise.all(["src", "scripts", "herdr"].map(name => cp(join(root, name), join(copied, name), { recursive: true })));
    await cp(join(root, "package.json"), join(copied, "package.json"));
    await symlink(join(root, "node_modules"), join(copied, "node_modules"));
    runtime = join(copied, "src/rpc-pane-runtime.ts");
    for (const mutate of options.runtimeMutations ?? []) await mutate({ runtime, root: copied });
  }
  sessionCounter++;
  const env: NodeJS.ProcessEnv = {
    PATH: `${join(root, "node_modules/.bin")}:/usr/bin:/bin`, HOME: dir, USER: process.env.USER ?? "root",
    LOGNAME: process.env.LOGNAME ?? process.env.USER ?? "root", LANG: "C.UTF-8", TERM: "xterm-256color",
    HC_SESSION: `${options.prefix ?? "real"}-${process.pid}-${sessionCounter}`, HC_SOCKET: join(runDir, "core.sock"),
    HC_BIN: coreBinary, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: runDir,
    PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_STEREO_SHARED_BROKER: options.shared ? "1" : "0",
    ...options.env,
  };
  const terminals = new Set<string>();
  let started = false;
  const hcIn = async (targetEnv: NodeJS.ProcessEnv, args: string[], inputTimeout = 60_000) => {
    try { return (await exec(coreBinary!, args, { cwd: work, env: targetEnv, timeout: inputTimeout, maxBuffer: 8 * 1024 * 1024 })).stdout; }
    catch (error) { throw new Error(`Core command failed: ${(error as Error).message}`, { cause: error }); }
  };
  const hc = (...args: string[]) => hcIn(env, args);
  const get = async (name: string): Promise<TerminalRecord | undefined> => {
    try {
      const output = await hcIn(env, ["get", name, "--json"], 2_000);
      return output.trim() ? JSON.parse(output) as TerminalRecord : undefined;
    } catch { return undefined; }
  };
  const runPane = async (name: string, command: string[], runOptions: { cwd?: string; env?: Record<string, string> } = {}) => {
    terminals.add(name);
    const runEnv = { ...env, ...runOptions.env };
    await hcIn(runEnv, ["run", "--bg", "--keep", "--no-parent", "--no-notify", "--name", name, "--cwd", runOptions.cwd ?? work, ...command]);
  };
  const route = (record: TerminalRecord | undefined): Route | undefined => {
    const raw = record?.labels["herdr.rpc"];
    return raw ? JSON.parse(raw) as Route : undefined;
  };
  const piLabel = (record: TerminalRecord | undefined): PiLabel | undefined => {
    const raw = record?.labels["herdr.pi"];
    return raw ? JSON.parse(raw) as PiLabel : undefined;
  };
  const waitTerminal = (name: string, check: (record: TerminalRecord) => boolean, what: string, timeout = 60_000) =>
    until(async () => { const record = await get(name); return record && check(record) ? record : undefined; }, what, timeout);
  const waitRoute = (name: string, check: (route: Route, record: TerminalRecord) => boolean = () => true, timeout = 60_000) =>
    waitTerminal(name, record => {
      const current = route(record);
      return record.state === "live" && !!current && current.owner === record.pid && current.pid > 0 && check(current, record);
    }, `${name} route`, timeout).then(record => ({ record, route: route(record)! }));
  const waitFinished = (name: string, timeout = 60_000) =>
    waitTerminal(name, record => record.state !== "live", `${name} to finish`, timeout);
  const waitPi = (name: string, check: (pi: PiLabel, record: TerminalRecord) => boolean = () => true, timeout = 60_000) =>
    waitTerminal(name, record => {
      const pi = piLabel(record);
      return record.state === "live" && !!pi && check(pi, record);
    }, `${name} Pi label`, timeout).then(record => ({ record, pi: piLabel(record)! }));

  const cleanup = async () => {
    if (started) {
      for (const name of terminals) await hcIn(env, ["kill", name], 5_000).catch(() => {});
      await hcIn(env, ["server", "stop"], 15_000).catch(() => {});
    }
    try {
      const runtimeDirectory = brokerDirectory(env.HC_SOCKET!);
      for (const name of await readdir(runtimeDirectory).catch(() => [] as string[])) {
        if (!name.endsWith(".lock.owner")) continue;
        try {
          const owner = JSON.parse(await readFile(join(runtimeDirectory, name), "utf8")) as { pid: number; starttime?: string };
          if (Number.isInteger(owner.pid) && owner.pid > 1) process.kill(owner.pid, "SIGTERM");
        } catch { /* The owner already stopped. */ }
      }
    } catch { /* No private broker directory. */ }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  const start = async () => {
    await hcIn(env, ["server", "start"]);
    started = true;
  };
  const copyRuntime = async () => {
    const copied = join(dir, "runtime");
    if (!existsSync(copied)) {
      await Promise.all(["src", "scripts", "herdr"].map(name => cp(join(root, name), join(copied, name), { recursive: true })));
      await cp(join(root, "package.json"), join(copied, "package.json"));
      await symlink(join(root, "node_modules"), join(copied, "node_modules"));
      runtime = join(copied, "src/rpc-pane-runtime.ts");
    }
    return copied;
  };
  return { dir, work, agent, runDir, config, state, env, hc, get, run: runPane, route, piLabel, waitTerminal, waitRoute, waitFinished, waitPi,
    start, cleanup, copyRuntime, runtime: () => runtime };
}

export type RouteClient = Awaited<ReturnType<typeof connectRoute>>;

/** A real GUI v2 composer/controller connection. */
export async function connectRoute(socketPath: string, options: { writable?: boolean; timeout?: number } = {}) {
  const socket = createConnection(socketPath);
  const lines = createInterface({ input: socket });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const packets: Array<Record<string, unknown>> = [];
  let nextId = 1;
  let resolveReady!: (value: Record<string, unknown>) => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<Record<string, unknown>>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const writable = options.writable !== false;
  const timer = setTimeout(() => rejectReady(new Error(`Timed out waiting for GUI route ready: ${socketPath}`)), options.timeout ?? 30_000);
  lines.on("error", error => rejectReady(error));
  lines.on("line", line => {
    const value = JSON.parse(line) as Record<string, unknown>;
    packets.push(value);
    if (value.type === "ready" && (!writable || (value.composer as { writable?: boolean } | undefined)?.writable === true)) {
      clearTimeout(timer); resolveReady(value);
    }
    if (value.type === "response" && typeof value.rq === "number") {
      pending.get(value.rq)?.resolve(value.result);
      pending.delete(value.rq);
    }
  });
  socket.on("error", error => { rejectReady(error); for (const item of pending.values()) item.reject(error); pending.clear(); });
  socket.on("close", () => {
    const error = new Error("GUI route disconnected");
    rejectReady(error);
    for (const item of pending.values()) item.reject(error);
    pending.clear();
  });
  socket.once("connect", () => socket.write(JSON.stringify({ op: "subscribe", writable }) + "\n"));
  try { await ready; }
  catch (error) { clearTimeout(timer); lines.close(); socket.destroy(); throw error; }
  return {
    packets,
    async request(op: string, fields: Record<string, unknown>, timeout = 30_000) {
      const rq = nextId++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const response = new Promise<unknown>((resolve, reject) => {
        pending.set(rq, {
          resolve(value) { clearTimeout(timer); resolve(value); },
          reject(error) { clearTimeout(timer); reject(error); },
        });
        timer = setTimeout(() => { pending.delete(rq); reject(new Error(`GUI route ${op} did not reply`)); }, timeout);
      });
      socket.write(JSON.stringify({ op, rq, ...fields }) + "\n");
      const value = await response as Record<string, unknown> | undefined;
      if (value && typeof value === "object" && "error" in value) throw new Error(String(value.error));
      return value;
    },
    send(value: Record<string, unknown>) { socket.write(JSON.stringify(value) + "\n"); },
    close() { lines.close(); socket.destroy(); },
  };
}

/** Connect to the running Pi TUI's orchestration IPC and ask it to hand the pane to GUI v2 like App does. */
export async function handoffTuiToGui(name: string, core: RealCore): Promise<PiLabel> {
  const { pi } = await core.waitPi(name, value => !!value.socket && !!value.token && !value.rpcOwner);
  const response = await new Promise<{ ok?: boolean; outcome?: string; error?: string }>((resolve, reject) => {
    const socket = createConnection(pi.socket!);
    const lines = createInterface({ input: socket });
    const timer = setTimeout(() => { lines.close(); socket.destroy(); reject(new Error("Pi TUI handoff did not answer")); }, 30_000);
    socket.on("error", reject);
    socket.once("connect", () => socket.write(JSON.stringify({ token: pi.token, pid: pi.pid, session: pi.session,
      action: "pane-rpc", resultVersion: 3 }) + "\n"));
    lines.on("line", line => { clearTimeout(timer); lines.close(); socket.destroy(); resolve(JSON.parse(line)); });
  });
  if (response.outcome !== "switching" && response.outcome !== "submitted") {
    throw new Error(`Pi TUI refused the handoff: ${JSON.stringify(response)}`);
  }
  return pi;
}

/** Send a v1 headless message/status request on its own connection, like the App. */
export async function sendHeadlessRequest(socketPath: string, message: Record<string, unknown>): Promise<Record<string, unknown>> {
  const socket = createConnection(socketPath);
  socket.setEncoding("utf8");
  let input = "";
  socket.on("data", chunk => { input += chunk; });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.setTimeout(20_000, () => socket.destroy(new Error("Headless request timed out")));
      socket.once("connect", () => { socket.write(JSON.stringify(message) + "\n"); resolve(); });
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("end", resolve);
      socket.once("close", resolve);
      socket.once("error", reject);
    });
    return JSON.parse(input.trim()) as Record<string, unknown>;
  } finally { socket.destroy(); }
}

/** Send one GUI prompt on a fresh writable connection. */
export async function guiPrompt(socketPath: string, message: string, source?: "mini"): Promise<void> {
  const client = await connectRoute(socketPath);
  try { await client.request("prompt", { message, ...(source ? { source } : {}) }); }
  finally { client.close(); }
}

/** Wait for a child process to exit, with an optional signal. */
export async function waitProcessExit(pid: number, timeout = 15_000): Promise<void> {
  await until(() => {
    try { process.kill(pid, 0); return undefined; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; throw error; }
  }, `process ${pid} exit`, timeout);
}

export function spawnPane(command: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(command[0]!, command.slice(1), { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
}

export { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile, join, tmpdir, randomUUID, sleep, readFileSync, existsSync };
