import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const runtime = join(root, "src/rpc-pane-runtime.ts");
const fixture = join(root, "test/fixtures/rpc-pane-switch-pi.js");
const realPi = join(root, "node_modules/@earendil-works/pi-coding-agent/dist/index.js");

let dir: string;
let socketDir: string;
let pane: ChildProcess | undefined;
let core: Server | undefined;
let stderr = "";

afterEach(async () => {
  if (pane && pane.exitCode === null && pane.signalCode === null) {
    const closed = once(pane, "exit");
    pane.kill("SIGKILL");
    await closed;
  }
  pane = undefined;
  if (core?.listening) {
    const closed = once(core, "close");
    core.close();
    await closed;
  }
  core = undefined;
  if (socketDir) rmSync(socketDir, { recursive: true, force: true });
  if (dir) rmSync(dir, { recursive: true, force: true });
});

type CoreRecord = { pid: number; terminal: string; state: string; labels: Record<string, string>; childArgs?: string[]; recovered?: boolean;
  child?: { cwd: string; sessionFile: string } };

/** A kept pane whose Core is a file and a socket, and whose `pi` is a fake package that re-exports the real parser and session manager. */
async function setup(failure = "normal") {
  mkdirSync(join(root, ".tmp"), { recursive: true });
  dir = mkdtempSync(join(root, ".tmp", "rpc-headless-"));
  socketDir = mkdtempSync(join(tmpdir(), "stereo-headless-"));
  stderr = "";
  const file = join(dir, "core.json");
  const hc = join(dir, "hc.cjs");
  const bin = join(dir, "bin");
  const agentDir = join(dir, "agent");
  const work = join(dir, "work");
  const marker = file + ".tui";
  const keepRequests: Array<{ recover: { command: string[]; folder: string; env: Record<string, string> } }> = [];
  mkdirSync(work, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dir, "pi-package/dist/bundle"), { recursive: true });
  writeFileSync(join(dir, "pi-package/package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }));
  writeFileSync(join(dir, "pi-package/dist/index.js"), `export * from ${JSON.stringify(pathToFileURL(realPi).href)};\n`);
  copyFileSync(fixture, join(dir, "pi-package/dist/bundle/cli.js"));
  chmodSync(join(dir, "pi-package/dist/bundle/cli.js"), 0o755);
  symlinkSync(join(dir, "pi-package/dist/bundle/cli.js"), join(bin, "pi"));
  writeFileSync(hc, `#!${process.execPath}
const fs = require("node:fs");
const path = process.env.CASE_FILE;
const record = JSON.parse(fs.readFileSync(path));
const [operation, terminal, , ...fields] = process.argv.slice(2);
if (terminal !== record.terminal) process.exit(2);
if (operation === "label") {
  for (const field of fields) {
    const i = field.indexOf("=");
    record.labels[field.slice(0, i)] = field.slice(i + 1);
  }
  fs.writeFileSync(path + ".next", JSON.stringify(record));
  fs.renameSync(path + ".next", path);
}
console.log(JSON.stringify(record));
`, { mode: 0o700 });
  const socket = join(socketDir, "core.sock");
  core = createServer(connection => {
    let input = "";
    connection.setEncoding("utf8");
    // A pane that is killed or ends drops its connection.
    connection.on("error", () => {});
    connection.on("data", chunk => {
      input += chunk;
      const end = input.indexOf("\n");
      if (end < 0) return;
      const { method, params, id } = JSON.parse(input.slice(0, end));
      input = input.slice(end + 1);
      if (method === "terminal.keep") keepRequests.push(params);
      const result = method === "hello" ? { features: ["recovery_record"] }
        : method === "terminal.get" ? { ...readCore(), keep: true, recovery: { revision: 1 } } : {};
      connection.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    });
  });
  const listening = once(core, "listening");
  core.listen(socket);
  await listening;
  const env: NodeJS.ProcessEnv = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, CASE_FILE: file, CASE_FAILURE: failure, HC_BIN: hc,
    HC_TERMINAL_ID: "t9", HC_TERMINAL_SOCKET: socket, HC_SCOPE: "scope", PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1",
    HERDR_HEADLESS: "1" };
  const readCore = () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as CoreRecord : undefined;
  function spawnPane(command: string[], cwd: string, paneEnv: NodeJS.ProcessEnv) {
    const child = spawn(command[0]!, command.slice(1), { cwd, env: paneEnv, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout?.on("data", data => { output += String(data); });
    child.stderr?.on("data", data => { stderr += String(data); });
    Object.assign(child, { output: () => output });
    return child as ChildProcess & { output(): string };
  }
  function start(args: string[]) {
    const child = spawnPane([process.execPath, runtime, "launch", ...args], work, env);
    pane = child;
    writeFileSync(file, JSON.stringify({ pid: child.pid, terminal: "t9", keep: true, state: "live", labels: {} }));
    return child;
  }
  async function until<T>(check: () => T | undefined, timeout = 38_000): Promise<T> {
    const deadline = performance.now() + timeout;
    do {
      const result = check();
      if (result !== undefined) return result;
      if (pane?.exitCode !== null || pane?.signalCode !== null) throw new Error(`The pane exited: ${pane?.exitCode ?? pane?.signalCode}\n${JSON.stringify(readCore())}\n${stderr}`);
      await sleep(50);
    } while (performance.now() < deadline);
    throw new Error(`The pane did not start: ${JSON.stringify(readCore())}\n${stderr}`);
  }
  const route = () => until(() => {
    const label = readCore()?.labels["herdr.rpc"];
    return label ? JSON.parse(label) as { version: number; owner: number; pid: number; session: string; socket: string } : undefined;
  });
  return { env, work, agentDir, marker, keepRequests, readCore, spawnPane, start, until, route, file };
}

function sessionFiles(agentDir: string): string[] {
  const root = join(agentDir, "sessions");
  return existsSync(root) ? readdirSync(root, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".jsonl")).map(name => join(root, name)) : [];
}

describe.skipIf(process.platform !== "linux")("the headless entry", () => {
  it("starts a kept pane straight in Pi RPC with the switched pane's route, labels and recovery record", async () => {
    const current = await setup();
    const child = current.start(["--no-tools", "--model", "offline/fixture", "--thinking", "off"]);
    const route = await current.route();
    const [session] = sessionFiles(current.agentDir);
    expect(sessionFiles(current.agentDir)).toHaveLength(1);
    const header = JSON.parse(readFileSync(session!, "utf8").trim());
    expect(header).toMatchObject({ type: "session", cwd: current.work });
    expect(route).toMatchObject({ version: 1, owner: child.pid, session: header.id });
    const record = current.readCore()!;
    expect(record).toMatchObject({ pid: child.pid, state: "live", labels: { "herdr.view": "gui-v2", "herdr.rpc.transition": "", "herdr.rpc.error": "" },
      child: { cwd: current.work, sessionFile: session }, recovered: false });
    expect(record.childArgs).toEqual(["--mode", "rpc", "--session", session, "--no-tools", "--model", "offline/fixture", "--thinking", "off"]);
    // No Pi TUI ran, and none printed anything on the pane's terminal.
    expect(existsSync(current.marker)).toBe(false);
    expect(child.output()).toBe("");
    expect(current.keepRequests).toHaveLength(1);
    const { command, folder, env } = current.keepRequests[0]!.recover;
    expect(command.slice(0, 3)).toEqual([process.execPath, runtime, "recover"]);
    expect(command.slice(4)).toEqual(["headless", ""]);
    expect(folder).toBe(current.work);
    expect(env).toEqual({ HERDR_HEADLESS: "1", PI_CODING_AGENT_DIR: current.agentDir, PI_OFFLINE: "1" });
    const plan = JSON.parse(readFileSync(command[3]!, "utf8"));
    expect(plan).toMatchObject({ headless: true, sessionId: header.id, sessionFile: session, entry: expect.stringContaining("cli.js") });
  });

  it("reopens a lost pane in Pi RPC with the session's own model, never in a TUI", async () => {
    const current = await setup();
    current.start(["--no-tools", "--model", "offline/fixture", "--thinking", "off", "--name", "helper", "--herdr-depth", "1"]);
    await current.route();
    const [session] = sessionFiles(current.agentDir);
    // The session has an entry now, so recovery leaves its model, thinking level and name to the saved session.
    appendFileSync(session!, JSON.stringify({ type: "custom", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", customType: "x", data: {} }) + "\n");
    pane!.kill("SIGKILL");
    await once(pane!, "exit");
    const { command, folder, env } = current.keepRequests[0]!.recover;
    writeFileSync(current.file, JSON.stringify({ ...current.readCore(), labels: {}, pid: undefined, childArgs: undefined }));
    const recovered = current.spawnPane(command, folder, { ...current.env, ...env, HC_SCOPE: "recovered" });
    pane = recovered;
    writeFileSync(current.file, JSON.stringify({ ...current.readCore(), pid: recovered.pid }));
    await current.route();
    expect(current.readCore()).toMatchObject({ recovered: true, labels: { "herdr.view": "gui-v2" } });
    expect(current.readCore()!.childArgs).toEqual(["--mode", "rpc", "--session", session, "--no-tools", "--herdr-depth", "1", "--herdr-workflow-recovery"]);
    expect(existsSync(current.marker)).toBe(false);
  });

  it("ends with the reason and no TUI when its Pi RPC child cannot start", async () => {
    const current = await setup("child");
    const child = current.start(["--no-tools"]);
    const [code] = await once(child, "exit");
    expect(code).toBe(1);
    expect(current.readCore()!.labels["herdr.rpc.error"]).toMatch(/Pi RPC exited during startup/i);
    expect(current.readCore()!.labels["herdr.view"]).toBeUndefined();
    expect(existsSync(current.marker)).toBe(false);
  });

  it.each([
    [["--mode", "rpc"], /always runs Pi RPC/],
    [["-p", "hello"], /always runs Pi RPC/],
    [["--no-session"], /needs a saved session/],
    [["--fork", "x"], /cannot --fork or --resume/],
    [["--api-key", "secret"], /--api-key/],
    [["do this task"], /through Pi RPC/],
  ])("refuses %j without starting anything", async (args, message) => {
    const current = await setup();
    const child = current.start(args);
    const [code] = await once(child, "exit");
    expect(code).toBe(1);
    expect(stderr).toMatch(message);
    expect(stderr).not.toContain("secret");
    expect(sessionFiles(current.agentDir)).toEqual([]);
    expect(current.keepRequests).toEqual([]);
    expect(current.readCore()!.labels["herdr.rpc.error"]).toMatch(message);
  });
});
