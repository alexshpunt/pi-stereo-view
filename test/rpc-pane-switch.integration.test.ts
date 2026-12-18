import { spawn, type ChildProcess } from "node:child_process";
import { errorMonitor, EventEmitter, once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PaneTestProcesses } from "./pane-test-processes.ts";
import { afterEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = join(root, "test/fixtures/rpc-pane-switch-pi.js");
let dir: string;
let socketDir: string | undefined;
const paneProcesses = new PaneTestProcesses();
let pane: ChildProcess | undefined;
let core: Server | undefined;
function traceErrors<T extends EventEmitter>(stream: T, source: string): T {
  stream.on(errorMonitor, error => { console.error(`Test stream error (${source}):`, error); });
  stream.on("error", error => { throw new Error(`Test stream error (${source})`, { cause: error }); });
  return stream;
}

afterEach(async () => {
  try {
    await paneProcesses.stop();
  } catch (error) {
    if (core?.listening) core.close();
    throw error;
  }
  pane = undefined;
  if (core?.listening) {
    const closed = once(core, "close");
    core.close();
    await closed;
  }
  core = undefined;
  if (socketDir) rmSync(socketDir, { recursive: true, force: true });
  socketDir = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

type CoreRecord = { pid: number; parent?: number; terminal: string; state: string; labels: Record<string, string> };

type Readiness = "armed" | "unarmed" | "old-holder" | "old-core" | "disconnect" | "core-busy" | "cancel" | "refused";
type ReadyRequest = { params: Record<string, unknown>; route?: string; closed?: boolean };

async function launch(failure: string, view = "tui", login?: "live" | "cold", readiness?: Readiness) {
  // Keep the copied package inside the repository so it resolves the real dependencies.
  mkdirSync(join(root, ".tmp"), { recursive: true });
  dir = mkdtempSync(join(root, ".tmp", "rpc-switch-"));
  const runtime = join(dir, "src", "rpc-pane-runtime.ts");
  const file = join(dir, "core.json");
  const sessionFile = join(dir, "session with spaces.jsonl");
  const hc = join(dir, "hc.cjs");
  const marker = file + ".tui";
  const stagedFile = file + ".staged";
  const loginExec = join(dir, "login-exec.sh");
  const loginShell = "/bin/bash";
  const prefix = ["/bin/sh", loginExec, loginShell];
  let launchArgv: string[];
  const keepRequests: Record<string, unknown>[] = [];
  const readyRequests: ReadyRequest[] = [];
  const launchScope = "original-launch-scope";
  const recoveredScope = "recovered-launch-scope";
  // This legacy fixture implements only the per-pane Core contract.
  const env: NodeJS.ProcessEnv = { PI_STEREO_SHARED_BROKER: "0", PATH: "/usr/bin:/bin", CASE_FILE: file, CASE_FAILURE: failure,
    HC_TERMINAL_ID: "t9", HC_SCOPE: launchScope, HOME: dir, PI_OFFLINE: "1" };
  const args = ["--session", sessionFile, "--no-tools", "--model", "offline/fixture", "--thinking", "off"];
  cpSync(join(root, "src"), join(dir, "src"), { recursive: true });
  if (failure.endsWith("return-timeout")) {
    // This private copy is staged into the supervisor; the shipped limit stays unchanged.
    writeFileSync(join(dir, "src/rpc-wait-limit.mjs"), "export const WAIT_LIMIT_MS = 5_000;\n");
  }
  cpSync(join(root, "scripts/serve-herdr-rpc-preview.ts"), join(dir, "scripts/serve-herdr-rpc-preview.ts"));
  cpSync(join(root, "herdr/mods/stereo-view"), join(dir, "herdr/mods/stereo-view"), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "session-1" }) + "\n");
  writeFileSync(hc, `#!${process.execPath}
const fs = require("node:fs");
const path = process.env.CASE_FILE;
// Core serializes label mutations; preserve that guarantee across hc processes.
if (process.argv[2] !== "locked") {
  const result = require("node:child_process").spawnSync("/usr/bin/flock", ["-x", path + ".lock", process.execPath, __filename, "locked", ...process.argv.slice(2)], { stdio: "inherit" });
  process.exit(result.status ?? 1);
}
const record = JSON.parse(fs.readFileSync(path));
const [operation, terminal, , ...fields] = process.argv.slice(3);
if (terminal !== record.terminal) process.exit(2);
if (operation === "get" && fs.existsSync(path + ".commands")) fs.appendFileSync(path + ".gets", "get\\n");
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
  if (login) {
    readiness ??= "armed";
    // The test supplies App's script contract without reading a user's login files.
    writeFileSync(loginExec, `shell=$1
shift
test "$shell" = "${loginShell}" || exit 1
export HERDR_PI_LOGIN_EXEC="$0" HERDR_PI_LOGIN_SHELL="$shell"
export CASE_LOGIN_VALUE="${login}-profile" PATH="/fixture-login/bin:$PATH"
printf 'login\\n' >> "$CASE_FILE.login"
if [ "$CASE_COLD" = yes ]; then cd / || exit 1; fi
exec "$@"`);
    socketDir = mkdtempSync(join(tmpdir(), "stereo-switch-"));
    env.HC_TERMINAL_SOCKET = join(socketDir, "core.sock");
    core = createServer(socket => {
      traceErrors(socket, "fake Core accepted connection");
      let input = "";
      socket.setEncoding("utf8");
      socket.on("data", chunk => {
        input += chunk;
        const end = input.indexOf("\n");
        if (end < 0) return;
        const { method, params, id } = JSON.parse(input.slice(0, end));
        input = input.slice(end + 1);
        if (method === "terminal.keep") keepRequests.push(params);
        if (method === "terminal.recovery_ready") {
          const request: ReadyRequest = { params, route: readCore()?.labels["herdr.rpc"] };
          readyRequests.push(request);
          if (readiness === "disconnect" || readiness === "cancel") {
            if (readyRequests.length === 1) {
              socket.destroy();
              return;
            }
            if (readiness === "cancel") {
              socket.once("close", () => { request.closed = true; });
              return;
            }
          }
          if (readiness === "old-holder" || readiness === "refused" || (readiness === "core-busy" && readyRequests.length === 1)) {
            const kind = readiness === "old-holder" ? "unsupported" : readiness === "refused" ? "invalid_params" : "unavailable";
            socket.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, data: { kind } } }) + "\n");
            return;
          }
        }
        const result = method === "hello" ? { features: ["recovery_record", "exit_fallback", ...(readiness !== "old-core" ? ["exit_fallback_ready", "exit_fallback_fenced_recovery"] : [])] }
          : method === "terminal.get" ? { ...readCore(), argv: launchArgv, keep: true, recovery: { revision: 1 },
            exit_fallback: readiness && readiness !== "unarmed" && readiness !== "old-core" ? { argv: ["/bin/bash", "-li"], env_policy: "login" } : null }
            : {};
        socket.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
      });
    });
    traceErrors(core, "fake Core server");
    const listening = once(core, "listening");
    core.listen(env.HC_TERMINAL_SOCKET);
    await listening;
  }
  const stage = `
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { stageRpcPane } from ${JSON.stringify(runtime)};
const { CASE_FILE, CASE_FAILURE, HC_TERMINAL_ID } = process.env;
const initialFile = CASE_FILE + ".initial";
if (CASE_FAILURE === "return-timeout") {
  // Hold a partial write open long enough for the reader to observe the publication boundary.
  writeFileSync(initialFile, "{");
  writeFileSync(CASE_FILE + ".writing", "");
  while (!existsSync(CASE_FILE + ".continue")) await new Promise(resolve => setTimeout(resolve, 10));
}
writeFileSync(initialFile, JSON.stringify({ pid: process.pid, terminal: HC_TERMINAL_ID,
  keep: true, state: "live", labels: {} }));
renameSync(initialFile, CASE_FILE);
const staged = stageRpcPane(${JSON.stringify({ entry: fixture, args, sessionFile, sessionId: "session-1",
    leafId: null, model: "offline/fixture", thinking: "off" })}, process.cwd(), ${JSON.stringify(hc)}, ${JSON.stringify(view)}, "test-input-fence");
const broker = ${JSON.stringify(join(dir, "scripts/serve-herdr-rpc-preview.ts"))};
if (CASE_FAILURE === "import" || CASE_FAILURE === "legacy-import" || CASE_FAILURE === "cold-import") rmSync(broker);
if (CASE_FAILURE === "import") {
  rmSync(${JSON.stringify(join(dir, "src/rpc-pane-supervisor.mjs"))}, { force: true });
  rmSync(${JSON.stringify(join(dir, "src/rpc-pane-writer-watchdog.mjs"))}, { force: true });
}
if (CASE_FAILURE === "broker-exit") writeFileSync(broker, "export function serveRpcPane() { process.exit(23); }");
writeFileSync(${JSON.stringify(stagedFile)}, JSON.stringify(staged.record));
if (CASE_FAILURE === "cold-plan") rmSync(staged.recover.at(-3));
if (process.env.CASE_STAGE_ONLY === "yes") process.exit(0);
process.once("exit", () => {
  if (CASE_FAILURE === "recovered-return-timeout") {
    return process.execve(process.execPath, staged.recover, process.env);
  }
  if (CASE_FAILURE !== "legacy-import") return staged.start();
  const [, runtime, , file, view] = staged.recover;
  process.execve(process.execPath, [process.execPath, runtime, "broker", file, view], process.env);
});
`;
  let stderr = "";
  function spawnPane(command: string[], cwd: string, env: NodeJS.ProcessEnv) {
    const child = paneProcesses.track(spawn(command[0]!, command.slice(1), { cwd, env, detached: true, stdio: ["pipe", "ignore", "pipe"] }));
    const source = env.CASE_COLD === "yes" ? "recovered pane" : "original pane";
    traceErrors(child, source);
    if (child.stdin) traceErrors(child.stdin, `${source} stdin`);
    if (child.stderr) traceErrors(child.stderr, `${source} stderr`);
    child.stderr?.on("data", data => { stderr += String(data); });
    return child;
  }
  const readCore = () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as CoreRecord : undefined;
  const readStaged = () => JSON.parse(readFileSync(stagedFile, "utf8")) as { command: string[]; folder: string; env: Record<string, string> };
  launchArgv = [...(login ? prefix : []), process.execPath, "--input-type=module", "--eval", stage];
  pane = spawnPane(launchArgv, dir, { ...env, CASE_STAGE_ONLY: login === "cold" ? "yes" : "" });
  if (login === "cold") {
    const [exit] = await once(pane, "exit");
    expect(exit, stderr).toBe(0);
    const record = readStaged();
    expect(record.command.slice(0, 3)).toEqual([process.execPath, runtime, "recover"]);
    expect(record.env).toEqual({ PI_OFFLINE: "1" });
    // App adds the prefix on the original Core's fence commit; the holder launches that command in a fresh environment.
    launchArgv = [...prefix, ...record.command];
    pane = spawnPane(launchArgv, record.folder, { ...env, ...record.env, CASE_COLD: "yes", HC_SCOPE: recoveredScope });
    writeFileSync(file + ".recovery", JSON.stringify({ ...readCore(), pid: pane.pid }));
    renameSync(file + ".recovery", file);
  }
  const originalPid = pane.pid;
  async function until<T>(check: () => T | undefined, timeout = 38_000): Promise<T> {
    const deadline = performance.now() + timeout;
    do {
      if (pane?.exitCode !== null || pane?.signalCode !== null) throw new Error(`The pane exited: ${pane?.exitCode ?? pane?.signalCode}\n${stderr}`);
      const result = check();
      if (result !== undefined) return result;
      await sleep(50);
    } while (performance.now() < deadline);
    throw new Error(`The pane did not switch: ${JSON.stringify(readCore())}\n${stderr}`);
  }
  if (failure === "return-timeout") {
    await until(() => existsSync(file + ".writing") ? true : undefined);
    try {
      expect(readCore()).toBeUndefined();
    } finally {
      writeFileSync(file + ".continue", "");
    }
  }
  async function assertTui(expectedArgs = args, mode = "tui", fence: string | null = "test-input-fence") {
    const result = await until(() => existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")) : undefined);
    expect(result).toEqual({ args: expectedArgs, cwd: dir, pid: originalPid,
      terminal: "t9", view: mode, ...(fence ? { fence } : {}),
      ...(login ? { login: `${login}-profile`, path: "/fixture-login/bin:/usr/bin:/bin", loginExec, loginShell } : {}) });
    expect(readCore()).toMatchObject({ pid: originalPid, terminal: "t9", state: "live",
      labels: { "herdr.rpc": "" } });
    return readCore()?.labels["herdr.rpc.error"];
  }
  function assertLoginCount(count: number) {
    expect(readFileSync(file + ".login", "utf8")).toBe("login\n".repeat(count));
  }
  function waitForRoute() {
    return until(() => {
      const label = readCore()?.labels["herdr.rpc"];
      return label ? JSON.parse(label) as { owner: number; socket: string; session: string } : undefined;
    });
  }
  function waitForReadinessRetry() {
    return until(() => {
      if (readyRequests.length > 0 && !readCore()?.labels["herdr.rpc"]) throw new Error("The Core outage unpublished the GUI route.");
      return readyRequests[1];
    });
  }
  return { args, until, readCore, stderr: () => stderr, assertTui, assertLoginCount, readStaged, keepRequests, readyRequests, recoveredScope, prefix, waitForRoute, waitForReadinessRetry, dir };
}

async function handoffResult(route: { owner: number; socket: string; session: string }, mode: string, attempt?: string) {
  const socket = traceErrors(createConnection(route.socket), "GUI route client");
  const lines = createInterface({ input: socket });
  let requested = false;
  try {
    await once(socket, "connect");
    socket.write(JSON.stringify({ op: "subscribe", writable: true }) + "\n");
    for await (const line of lines) {
      const packet = JSON.parse(line);
      if (!requested && packet.type === "ready" && packet.composer?.writable === true) {
        requested = true;
        socket.write(JSON.stringify({ op: "handoff", rq: 1, mode, draft: false,
          owner: route.owner, session: route.session, ...(attempt ? { attempt } : {}) }) + "\n");
      }
      if (packet.rq === 1) return packet.result as Record<string, unknown>;
    }
    throw new Error("GUI route closed before handoff completed");
  } finally { lines.close(); socket.destroy(); }
}

async function handoff(route: { owner: number; socket: string; session: string }, mode: string) {
  expect(await handoffResult(route, mode)).toEqual({ outcome: "switching" });
}

describe.skipIf(process.platform !== "linux")("switching a kept pane between TUI and GUI v2", () => {
  it("runs !ls as a shell command after switching a visible pane to GUI v2", async () => {
    const current = await launch("normal");
    const route = await current.waitForRoute();
    const socket = traceErrors(createConnection(route.socket), "GUI route client");
    const lines = createInterface({ input: socket });
    const incoming = lines[Symbol.asyncIterator]();
    try {
      await once(socket, "connect");
      socket.write(JSON.stringify({ op: "subscribe", writable: true }) + "\n");
      let requested = false;
      for (;;) {
        const line = await incoming.next();
        if (line.done) throw new Error("GUI v2 relay closed before replying");
        const packet = JSON.parse(line.value);
        if (!requested && packet.type === "ready" && packet.composer?.writable === true) {
          requested = true;
          socket.write(JSON.stringify({ op: "prompt", rq: 1, message: "!ls" }) + "\n");
        }
        if (packet.rq === 1) {
          expect(packet).not.toHaveProperty("error");
          break;
        }
      }
      expect(JSON.parse(readFileSync(join(current.dir, "core.json.bash"), "utf8"))).toEqual({ command: "ls" });
    } finally {
      lines.close();
      socket.destroy();
    }
  });
  it("publishes the interactive route when the Pi label arrives after ten seconds", async () => {
    const current = await launch("delayed-label");
    const route = await current.waitForRoute();
    expect(route.session).toBe("session-1");
  }, 20_000);

  it("returns to TUI promptly if Pi exits while the interactive route waits for its label", async () => {
    const current = await launch("exit-before-label", "gui");
    expect(await current.assertTui()).toBe("Pi stopped. Opening the saved session in TUI…");
    expect(readFileSync(join(current.dir, "herdr-orchestration/pane-recovery/t9.diagnostic.log"), "utf8")).toMatch(/Pi RPC exited during startup/i);
  }, 10_000);

  it("stops an interactive launch cancelled while waiting for the Pi label", async () => {
    const current = await launch("label");
    await current.until(() => existsSync(join(current.dir, "core.json.gets")) ? true : undefined);
    const exited = once(pane!, "exit");
    pane!.kill("SIGTERM");
    await exited;
    expect(current.readCore()?.labels["herdr.rpc"]).toBeFalsy();
  }, 10_000);

  it.each([
    ["import", /broker.*load/i],
    ["legacy-import", /broker.*load/i],
    ["broker-exit", /broker.*23/i],
    ["child", /Pi RPC exited during startup/i],
    ["history", /Pi RPC could not load the saved session history/i],
  ] as const)("reopens the original TUI after a %s failure", async (failure, reason) => {
    const current = await launch(failure, "gui");
    expect(await current.assertTui()).toBe("Pi stopped. Opening the saved session in TUI…");
    expect(readFileSync(join(current.dir, "herdr-orchestration/pane-recovery/t9.diagnostic.log"), "utf8")).toMatch(reason);
  });

  it.each(["later-history", "later-composer"])(
    "gracefully returns to the same TUI after a %s refresh failure on an open relay", async failure => {
      const current = await launch(failure);
      const route = await current.waitForRoute();
      const socket = traceErrors(createConnection(route.socket), "GUI route client");
      const lines = createInterface({ input: socket });
      const incoming = lines[Symbol.asyncIterator]();
      const send = (packet: object) => socket.write(JSON.stringify(packet) + "\n");
      async function receive(match: (packet: Record<string, unknown>) => boolean) {
        for (;;) {
          const line = await incoming.next();
          if (line.done) throw new Error("GUI v2 relay closed before replying");
          const packet = JSON.parse(line.value);
          if (match(packet)) return packet;
        }
      }
      try {
        await once(socket, "connect");
        send({ op: "subscribe", writable: true });
        const initial = await receive(packet => packet.type === "ready" && Boolean(packet.history));
        send({ op: "prompt", rq: 1, message: "Refresh the preview" });
        expect((await receive(packet => packet.rq === 1)).result).toEqual({ ok: true });
        const snapshot = await receive(packet => packet.type === "ready" && !packet.busy && Boolean(packet.failure || packet.refreshFailure));
        expect(snapshot.failure).toBeUndefined();
        expect(snapshot.refreshFailure).toEqual(expect.any(String));
        expect(snapshot.history).toEqual(initial.history);
        expect(snapshot.composer).toMatchObject({ writable: true, sessionId: route.session });
        send({ op: "handoff", rq: 2, mode: "tui", draft: false, owner: route.owner, session: route.session });
        expect((await receive(packet => packet.rq === 2)).result).toEqual({ outcome: "switching" });
        expect(await current.assertTui([...current.args.slice(0, -4), "--model", "offline/new", "--thinking", "low"])).toBe("");
      } finally {
        lines.close();
        socket.destroy();
      }
    },
  );

  it.each([
    ["normal", "tui", ""],
    ["return-crash", "gui", /RPC exited.*24/i],
    ["return-timeout", "tui", /timed out.*return/i],
    ["recovered-return-timeout", "tui", /timed out.*return/i],
  ] as const)(
    "reopens the same TUI with the selected model after %s", async (failure, mode, reason) => {
      const current = await launch(failure);
      const route = await current.waitForRoute();
      expect(route.owner).toBe(pane?.pid);
      expect(current.readCore()).toMatchObject({
        parent: pane?.pid, recovered: failure === "recovered-return-timeout",
      });
      const started = performance.now();
      await handoff(route, mode);
      const note = await current.assertTui([...current.args.slice(0, -4), "--model", "offline/new", "--thinking", "low"]);
      if (failure.endsWith("return-timeout")) expect(performance.now() - started).toBeGreaterThanOrEqual(4_500);
      if (reason) {
        expect(note).toBe("Pi stopped. Opening the saved session in TUI…");
        expect(readFileSync(join(current.dir, "herdr-orchestration/pane-recovery/t9.diagnostic.log"), "utf8")).toMatch(reason);
      } else expect(note).toBe("");
    });
});

describe.skipIf(process.platform !== "linux")("return refusal reservation results", () => {
  it.each(["refuse-mismatch", "refuse-old"] as const)("does not attach a reservation for a %s fence", async failure => {
    const current = await launch(failure);
    const route = await current.waitForRoute();
    expect(await handoffResult(route, "tui", "attempt-1")).toEqual({ outcome: "failed", error: "Pi could not switch views." });
  });

  it("returns the exact Pi reservation on a matching v3 refusal", async () => {
    const current = await launch("refuse-exact");
    const route = await current.waitForRoute();
    const result = await handoffResult(route, "tui", "attempt-1");
    const reservation = readFileSync(join(current.dir, "core.json.reservation"), "utf8");
    expect(reservation).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(result).toEqual({ outcome: "refused", code: "pending-work", error: "Pi refused to switch views.", reservation });
  });

  it("keeps the legacy refusal shape without an attempt", async () => {
    const current = await launch("refuse-exact");
    const route = await current.waitForRoute();
    expect(await handoffResult(route, "tui")).toEqual({ error: "Pi has a pending turn, dialog, or extension operation." });
  });
});

describe.skipIf(process.platform !== "linux")("switching an App login-launched pane", () => {
  it.each(["live", "cold"] as const)("uses the %s login environment until the next recovery", async login => {
    const current = await launch("normal", "tui", login);
    try {
      const route = await current.waitForRoute();
      const staged = current.readStaged();
      expect(staged.command.slice(0, 3)).toEqual([process.execPath, expect.stringContaining("rpc-pane-runtime.ts"), "recover"]);
      expect(staged.env).toEqual({ PI_OFFLINE: "1" });
      const recovered = login === "cold";
      const count = recovered ? 2 : 1;
      expect(route).toMatchObject({ owner: pane?.pid, session: "session-1" });
      expect(current.readCore()).toMatchObject({ parent: pane?.pid, recovered,
        child: { cwd: current.dir, sessionFile: current.args[1], login: `${login}-profile`,
          path: "/fixture-login/bin:/usr/bin:/bin", loginExec: current.prefix[1], loginShell: current.prefix[2] } });
      current.assertLoginCount(count);

      await handoff(route, "tui");
      const returnedArgs = [...current.args.slice(0, -4), "--model", "offline/new", "--thinking", "low"];
      expect(await current.assertTui(returnedArgs)).toBe("");
      current.assertLoginCount(count);
      const keep = (recover: typeof staged) => ({ terminal: "t9", expect_revision: 1, recover });
      // The keep calls change only ordinary recovery, never Core's separate exit fallback.
      expect(current.keepRequests).toEqual([
        ...(recovered ? [keep({ ...staged, command: [...current.prefix, ...staged.command] })] : []),
        keep({ command: [...current.prefix, process.execPath, fixture, ...returnedArgs], folder: current.dir, env: staged.env }),
      ]);
    } catch (error) {
      throw new Error(`Login pane failed; Core: ${JSON.stringify(current.readCore())}; pane exit: ${pane?.exitCode}/${pane?.signalCode}; stderr: ${current.stderr()}`, { cause: error });
    }
  });

  it.each(["armed", "unarmed", "old-holder", "old-core"] as const)("handles %s exit fallback readiness", async readiness => {
    const current = await launch("normal", "tui", "cold", readiness);
    const route = await current.waitForRoute();
    if (readiness === "armed" || readiness === "old-holder") {
      const request = await current.until(() => current.readyRequests[0]);
      expect(request.params).toEqual({ terminal: "t9", pid: pane?.pid, scope: current.recoveredScope });
      expect(JSON.parse(request.route ?? "null")).toEqual(route);
      expect(JSON.stringify(current.readStaged())).not.toContain("launch-scope");
      expect(JSON.stringify(current.readCore()?.labels)).not.toContain("launch-scope");
    }
    await handoff(route, "tui");
    await current.assertTui([...current.args.slice(0, -4), "--model", "offline/new", "--thinking", "low"]);
    expect(current.readyRequests).toHaveLength(readiness === "armed" || readiness === "old-holder" ? 1 : 0);
  });

  it.each(["disconnect", "core-busy"] as const)("keeps the published route after a transient Core failure (%s)", async readiness => {
    const current = await launch("normal", "tui", "cold", readiness);
    const retry = await current.waitForReadinessRetry();
    const route = await current.waitForRoute();
    expect(retry.params).toEqual({ terminal: "t9", pid: pane?.pid, scope: current.recoveredScope });
    expect(JSON.parse(retry.route ?? "null")).toEqual(route);

    await handoff(route, "tui");
    const returnedArgs = [...current.args.slice(0, -4), "--model", "offline/new", "--thinking", "low"];
    expect(await current.assertTui(returnedArgs)).toBe("");
    expect(current.readyRequests).toHaveLength(2);
  });

  it("cancels a pending readiness request as soon as the GUI route closes", async () => {
    const current = await launch("recovered-return-timeout", "tui", "cold", "cancel");
    let stopping = false;
    try {
      const retry = await current.waitForReadinessRetry();
      const route = await current.waitForRoute();
      const socket = traceErrors(createConnection(route.socket), "GUI route client");
      const lines = createInterface({ input: socket });
      try {
        await once(socket, "connect");
        socket.write(JSON.stringify({ op: "subscribe", writable: true }) + "\n");
        socket.write(JSON.stringify({ op: "handoff", rq: 1, mode: "tui", draft: false,
          owner: route.owner, session: route.session }) + "\n");
        let rejected = false;
        for await (const line of lines) {
          const packet = JSON.parse(line);
          if (packet.rq === 1) {
            expect(packet.result).toHaveProperty("error");
            rejected = true;
            break;
          }
        }
        expect(rejected).toBe(true);
        const routeClosed = once(socket, "close");
        stopping = true;
        pane!.kill("SIGTERM");
        await Promise.all([routeClosed, expect.poll(() => retry.closed, { timeout: 3000 }).toBe(true)]);
        expect(current.readyRequests).toHaveLength(2);
      } finally { lines.close(); socket.destroy(); }
    } finally {
      // Let the supervisor remove the GUI socket directory even if the assertion fails.
      if (pane && pane.exitCode === null && pane.signalCode === null) {
        const closed = once(pane, "exit");
        if (!stopping) pane.kill("SIGTERM");
        await closed;
      }
    }
  });

  it("falls back to the saved TUI without retrying a definitive readiness refusal", async () => {
    const current = await launch("normal", "tui", "cold", "refused");
    expect(await current.assertTui()).toBe("Pi stopped. Opening the saved session in TUI…");
    const diagnostics = readFileSync(join(current.dir, "herdr-orchestration/pane-recovery/t9.diagnostic.log"), "utf8")
      .trim().split("\n").map(line => JSON.parse(line) as { source: string; message: string });
    expect(diagnostics).toContainEqual(expect.objectContaining({ source: "pane-failure", message: "Core could not confirm that GUI v2 was ready." }));
    expect(current.readyRequests).toHaveLength(1);
  });

  it.each(["cold-import", "cold-plan"])("opens the cold TUI on the same saved session after %s", async failure => {
    const current = await launch(failure, "tui", "cold");
    const missingPlan = failure === "cold-plan";
    const args = missingPlan ? [...current.args, "--herdr-workflow-recovery"] : current.args;
    expect(await current.assertTui(args, "tui", missingPlan ? null : "test-input-fence")).toBeTruthy();
    current.assertLoginCount(2);
  });
});
