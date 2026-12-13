import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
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
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
  let helloCount = 0;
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
if (process.argv[2] !== "locked") {
  const result = require("node:child_process").spawnSync("/usr/bin/flock", ["-x", path + ".lock", process.execPath, __filename, "locked", ...process.argv.slice(2)], { stdio: "inherit" });
  process.exit(result.status ?? 1);
}
const record = JSON.parse(fs.readFileSync(path));
const [operation, terminal, , ...fields] = process.argv.slice(3);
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
      if (method === "hello") helloCount++;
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
    return label ? JSON.parse(label) as { version: number; owner: number; pid: number; session: string; socket: string; agentDir: string } : undefined;
  });
  return { env, work, agentDir, marker, keepRequests, readCore, spawnPane, start, until, route, file, helloCount: () => helloCount };
}

function sessionFiles(agentDir: string): string[] {
  const root = join(agentDir, "sessions");
  return existsSync(root) ? readdirSync(root, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".jsonl")).map(name => join(root, name)) : [];
}

describe.skipIf(process.platform !== "linux")("the headless entry", () => {
  it.each([
    { mode: "teleport", sameCwd: false }, { mode: "teleport", sameCwd: true },
    { mode: "teleport-abort", sameCwd: false }, { mode: "teleport-exit", sameCwd: false },
    { mode: "teleport-no-arrival", sameCwd: false },
  ])("restarts the kept Pi for $mode (same cwd: $sameCwd)", async ({ mode, sameCwd }) => {
    const current = await setup(mode);
    const holder = current.start(["--no-tools", "--model", "offline/fixture", "--thinking", "off"]);
    const first = await current.route();
    const [source] = sessionFiles(current.agentDir);
    expect(source).toBeDefined();
    const targetCwd = sameCwd ? current.work : join(dir, "target");
    if (!sameCwd) mkdirSync(targetCwd);
    const targetSession = join(dir, "target.jsonl");
    const lines = readFileSync(source!, "utf8").split("\n");
    lines[0] = JSON.stringify({ ...JSON.parse(lines[0]!), cwd: targetCwd });
    writeFileSync(targetSession, lines.join("\n"), { mode: 0o600 });
    const operation = join(dir, "operation.json");
    writeFileSync(operation, JSON.stringify({ version: 1, id: randomUUID(),
      source: { cwd: current.work, session: source }, target: { cwd: targetCwd, session: targetSession }, state: "prepared" }), { mode: 0o600 });
    writeFileSync(current.file + ".teleport-request", JSON.stringify({ record: operation }));

    const succeeded = mode === "teleport";
    const arrivalFile = current.file + (succeeded ? ".target-arrival" : ".source-arrival");
    const arrival = await current.until(() => existsSync(arrivalFile) ? JSON.parse(readFileSync(arrivalFile, "utf8")) : undefined,
      mode === "teleport-no-arrival" ? 80_000 : 38_000);
    expect(arrival.committed).toBe(succeeded);
    const saved = JSON.parse(readFileSync(operation, "utf8"));
    expect(saved.state).toBe(succeeded ? "committed" : "failed");
    if (!succeeded) expect(saved.error).toEqual(expect.any(String));
    const final = current.readCore()!;
    expect(final.child).toMatchObject({ cwd: succeeded ? targetCwd : current.work, sessionFile: succeeded ? targetSession : source });
    expect(final.pid).toBe(holder.pid);
    expect(final.childArgs).toContain("--session");
    expect(JSON.parse(final.labels["herdr.rpc"]!).pid).not.toBe(first.pid);
    expect(existsSync(source!)).toBe(true);
    expect(current.keepRequests.at(-1)?.recover.folder).toBe(succeeded ? targetCwd : current.work);
  }, 90_000);
  it("starts a kept pane straight in Pi RPC with the switched pane's route, labels and recovery record", async () => {
    const current = await setup();
    const child = current.start(["--no-tools", "--model", "offline/fixture", "--thinking", "off"]);
    const route = await current.route();
    const [session] = sessionFiles(current.agentDir);
    expect(sessionFiles(current.agentDir)).toHaveLength(1);
    const header = JSON.parse(readFileSync(session!, "utf8").trim());
    expect(header).toMatchObject({ type: "session", cwd: current.work });
    expect(route).toMatchObject({ version: 1, owner: child.pid, session: header.id, agentDir: current.agentDir });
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
    expect(plan).toMatchObject({ headless: true, agentDir: current.agentDir, sessionId: header.id, sessionFile: session, entry: expect.stringContaining("cli.js"),
      resumeArgs: ["--session", session, "--no-tools", "--model", "offline/fixture", "--thinking", "off"] });
  });

  it("keeps the published route readable after startup is ready", async () => {
    const current = await setup();
    current.start(["--no-tools", "--model", "offline/fixture", "--thinking", "off"]);
    await current.route();
    await current.until(() => current.helloCount() >= 2 ? true : undefined);
    expect(current.readCore()!.labels["herdr.rpc.transition"]).toBe("");
  });
  it.each(["empty", "custom"])("reopens a lost %s session with its launch selection, never in a TUI", async kind => {
    const current = await setup();
    current.start(["--no-tools", "--model", "offline/fixture", "--thinking", "off", "--name", "helper", "--herdr-depth", "1"]);
    await current.route();
    const [session] = sessionFiles(current.agentDir);
    // An unrelated entry does not make Pi restore model and thinking; retain the launch selection.
    if (kind === "custom") appendFileSync(session!, JSON.stringify({ type: "custom", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", customType: "x", data: {} }) + "\n");
    pane!.kill("SIGKILL");
    await once(pane!, "exit");
    const { command, folder, env } = current.keepRequests[0]!.recover;
    writeFileSync(current.file, JSON.stringify({ ...current.readCore(), labels: {}, pid: undefined, childArgs: undefined }));
    const recovered = current.spawnPane(command, folder, { ...current.env, ...env, HC_SCOPE: "recovered" });
    pane = recovered;
    writeFileSync(current.file, JSON.stringify({ ...current.readCore(), pid: recovered.pid }));
    await current.route();
    expect(current.readCore()).toMatchObject({ recovered: true, labels: { "herdr.view": "gui-v2" } });
    expect(current.readCore()!.childArgs).toEqual(["--mode", "rpc", "--session", session, "--no-tools", "--model", "offline/fixture", "--thinking", "off", "--herdr-depth", "1", "--herdr-workflow-recovery"]);
    expect(existsSync(current.marker)).toBe(false);
  });

  it.each([
    { marker: "missing", resumes: false }, { marker: "active", resumes: true },
    { marker: "other-branch", resumes: false }, { marker: "other-operation", resumes: false },
  ])("recovers after Teleport with $marker continuation", async ({ marker, resumes }) => {
    const current = await setup("teleport");
    current.start(["--no-tools", "--model", "offline/fixture", "--thinking", "off"]);
    await current.route();
    const [source] = sessionFiles(current.agentDir);
    const targetCwd = join(dir, "target");
    mkdirSync(targetCwd);
    const targetSession = join(dir, "target.jsonl");
    const lines = readFileSync(source!, "utf8").split("\n");
    lines[0] = JSON.stringify({ ...JSON.parse(lines[0]!), cwd: targetCwd });
    writeFileSync(targetSession, lines.join("\n"), { mode: 0o600 });
    const operation = join(dir, "operation.json");
    const id = randomUUID();
    writeFileSync(operation, JSON.stringify({ version: 1, id,
      source: { cwd: current.work, session: source }, target: { cwd: targetCwd, session: targetSession }, state: "prepared" }), { mode: 0o600 });
    writeFileSync(current.file + ".teleport-request", JSON.stringify({ record: operation }));
    await current.until(() => existsSync(current.file + ".target-arrival") ? true : undefined);
    if (marker !== "missing") {
      appendFileSync(targetSession, JSON.stringify({ type: "custom_message", id: "continuation", parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z", customType: "pi-agent-teleport-continuation",
        details: { brokerOperationId: marker === "other-operation" ? randomUUID() : id } }) + "\n");
      if (marker === "other-branch") appendFileSync(targetSession, JSON.stringify({ type: "custom", id: "other", parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z", customType: "fixture", data: {} }) + "\n");
    }
    pane!.kill("SIGKILL");
    await once(pane!, "exit");
    const { command, folder, env } = current.keepRequests.at(-1)!.recover;
    writeFileSync(current.file, JSON.stringify({ ...current.readCore(), labels: {}, pid: undefined, childArgs: undefined }));
    const recovered = current.spawnPane(command, folder, { ...current.env, ...env, HC_SCOPE: "recovered" });
    pane = recovered;
    writeFileSync(current.file, JSON.stringify({ ...current.readCore(), pid: recovered.pid }));
    await current.route();
    expect(current.readCore()!.childArgs!.includes("--herdr-workflow-recovery")).toBe(resumes);
  });

  it.each(["default", "relative", "tilde", "flag"] as const)("records the resolved %s profile across recovery", async profile => {
    const current = await setup();
    const home = current.env.HOME!;
    const expected = profile === "default" ? join(home, ".pi", "agent")
      : profile === "relative" ? join(current.work, "profile") : join(home, "profile");
    if (profile === "default") delete current.env.PI_CODING_AGENT_DIR;
    else current.env.PI_CODING_AGENT_DIR = profile === "relative" ? "profile" : "~/profile";
    const args = profile === "flag" ? ["--agent-dir", "~/profile"] : [];
    if (profile === "flag") current.env.PI_CODING_AGENT_DIR = "/wrong-profile";
    current.start(args);
    expect((await current.route()).agentDir).toBe(expected);
    const { command, folder, env } = current.keepRequests[0]!.recover;
    expect(env.PI_CODING_AGENT_DIR).toBe(expected);
    expect(JSON.parse(readFileSync(command[3]!, "utf8")).agentDir).toBe(expected);
    pane!.kill("SIGKILL");
    await once(pane!, "exit");
    writeFileSync(current.file, JSON.stringify({ ...current.readCore(), labels: {}, pid: undefined, childArgs: undefined }));
    const recovered = current.spawnPane(command, folder, { ...current.env, PI_CODING_AGENT_DIR: "/wrong-recovery", HC_SCOPE: "recovered" });
    pane = recovered;
    writeFileSync(current.file, JSON.stringify({ ...current.readCore(), pid: recovered.pid }));
    expect((await current.route()).agentDir).toBe(expected);
    await current.until(() => current.keepRequests.length >= 2 ? true : undefined);
    expect(current.keepRequests[1]!.recover.env.PI_CODING_AGENT_DIR).toBe(expected);
  });

  it.each([false, true])("restores a later model and thinking change (has messages: %s)", async hasMessages => {
    const current = await setup();
    current.start(["--provider", "original", "--model", "first", "--thinking", "low"]);
    await current.route();
    const [session] = sessionFiles(current.agentDir);
    const timestamp = "2026-01-01T00:00:00.000Z";
    appendFileSync(session!, [
      { type: "model_change", id: "e1", parentId: null, timestamp, provider: "new", modelId: "second" },
      { type: "thinking_level_change", id: "e2", parentId: "e1", timestamp, thinkingLevel: "high" },
    ].map(entry => JSON.stringify(entry) + "\n").join(""));
    if (hasMessages) appendFileSync(session!, JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp,
      message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 } }) + "\n");
    pane!.kill("SIGKILL");
    await once(pane!, "exit");
    const { command, folder, env } = current.keepRequests[0]!.recover;
    writeFileSync(current.file, JSON.stringify({ ...current.readCore(), labels: {}, pid: undefined, childArgs: undefined }));
    const recovered = current.spawnPane(command, folder, { ...current.env, ...env, HC_SCOPE: "recovered" });
    pane = recovered;
    writeFileSync(current.file, JSON.stringify({ ...current.readCore(), pid: recovered.pid }));
    await current.route();
    expect(current.readCore()!.childArgs).toEqual(["--mode", "rpc", "--session", session,
      ...(hasMessages ? [] : ["--provider", "new", "--model", "second", "--thinking", "high"]), "--herdr-workflow-recovery"]);
  });

  it("publishes the early route when the Pi label arrives after ten seconds", async () => {
    const current = await setup("cold-delayed-label");
    current.start(["--no-tools"]);
    expect((await current.route()).pid).toBeGreaterThan(0);
  }, 20_000);

  it("ends promptly if Pi exits while the early route waits for its label", async () => {
    const current = await setup("exit-before-label");
    const child = current.start(["--no-tools"]);
    const [code] = await once(child, "exit");
    expect(code).toBe(1);
    expect(current.readCore()!.labels["herdr.rpc.error"]).toMatch(/Pi RPC exited during startup/i);
  }, 10_000);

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
