import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { socketCore } from "../src/rpc-pane-keep.ts";

// Run with PI_STEREO_TEST_CORE pointing to a Linux Core with exit_fallback_ready.
const binary = process.env.PI_STEREO_TEST_CORE;
const root = fileURLToPath(new URL("../", import.meta.url));
const sessionId = "recovered-broker-session";
const oldStabilizationMs = 30_000;
type Route = { owner: number; pid: number; socket: string; session: string };
type Terminal = { address: string; pid: number; state: string; labels: Record<string, string>;
  recovery?: { stable_since_ms?: number }; exit_fallback_started?: { previous_pid: number } };

async function until<T>(label: string, probe: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = performance.now() + 10_000;
  do {
    const result = await probe();
    if (result !== undefined) return result;
    await sleep(50);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${label}.`);
}

async function stopThroughGui(route: Route) {
  const socket = createConnection(route.socket);
  const lines = createInterface({ input: socket });
  socket.setTimeout(3000, () => socket.destroy());
  try {
    await once(socket, "connect");
    socket.write(JSON.stringify({ op: "herdr-stop", rq: 1, owner: route.owner, session: route.session }) + "\n");
    for await (const line of lines) {
      const packet = JSON.parse(line);
      if (packet.rq !== 1) continue;
      // The label can be visible just before the publishing CLI returns to the broker.
      if (packet.result?.error === "The Pi GUI v2 process is unavailable.") return undefined;
      return packet.result;
    }
    throw new Error("The recovered GUI v2 route did not answer.");
  } finally { lines.close(); socket.destroy(); }
}

it.skipIf(process.platform !== "linux" || !binary)("recovered GUI v2 can exit early to a login shell in the same PTY", async () => {
  if (!binary || !isAbsolute(binary)) throw new Error("PI_STEREO_TEST_CORE must be an absolute path.");
  const dir = mkdtempSync("/tmp/stereo-holder-");
  const runDir = join(dir, "run");
  const sessionFile = join(dir, "conversation.jsonl");
  const routes: Route[] = [];
  const env = { PATH: process.env.PATH, HOME: dir, SHELL: "/bin/bash", TERM: "xterm-256color", HC_SESSION: "stereo-test",
    XDG_RUNTIME_DIR: runDir, XDG_STATE_HOME: join(dir, "state"), XDG_CONFIG_HOME: join(dir, "config"), HC_SETTLE_MS: "0" };
  const hc = (...args: string[]) => JSON.parse(execFileSync(binary, ["--json", ...args], { env, cwd: dir, encoding: "utf8", timeout: 5000 }));
  const core = socketCore(join(runDir, "herdr-core", "stereo-test.sock"));
  try {
    for (const path of [runDir, env.XDG_STATE_HOME, env.XDG_CONFIG_HOME]) mkdirSync(path, { mode: 0o700 });
    writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sessionId }) + "\n");
    hc("server", "start");
    const { features } = await core("hello", {});
    expect(features).toEqual(expect.arrayContaining(["exit_fallback", "exit_fallback_ready"]));
    const stage = `
import { stageRpcPane } from ${JSON.stringify(join(root, "src/rpc-pane-runtime.ts"))};
import { keepRecovery, socketCore } from ${JSON.stringify(join(root, "src/rpc-pane-keep.ts"))};
const input = ${JSON.stringify({ entry: join(root, "test/fixtures/rpc-pane-switch-pi.js"),
    args: ["--session", sessionFile, "--model", "offline/fixture", "--thinking", "off"], sessionFile, sessionId,
    leafId: null, model: "offline/fixture", thinking: "off" })};
const staged = stageRpcPane(input, process.cwd(), process.env.PI_HERDR_TEST_HC, "tui", "test-fence");
await keepRecovery(socketCore(process.env.HC_TERMINAL_SOCKET), process.env.HC_TERMINAL_ID, staged.record);
staged.start();
`;
    const original: Terminal = await core("terminal.run", { argv: [process.execPath, "--input-type=module", "--eval", stage],
      cwd: dir, env: { PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_HERDR_TEST_HC: binary }, keep: true, bg: true,
      exit_fallback: { argv: ["/bin/bash", "--noprofile", "--norc", "-li"], env_policy: "login" } });
    const terminal = original.address;
    const get = (): Promise<Terminal> => core("terminal.get", { terminal });
    const waitForRoute = (current: (pid: number) => boolean) => until("the GUI v2 route", async () => {
      const record = await get();
      const label = record.labels["herdr.rpc"];
      if (!label || !current(record.pid)) return;
      const route: Route = JSON.parse(label);
      if (route.owner === record.pid) return route;
    });
    const first = await waitForRoute(pid => pid === original.pid);
    routes.push(first);
    expect(await until("the original GUI to answer", () => stopThroughGui(first))).toEqual({ outcome: "stopped", key: "rpc" });

    const holder: number = hc("server", "status").holder.pid;
    expect(readFileSync(`/proc/${holder}/environ`, "utf8").split("\0")).toContain(`XDG_STATE_HOME=${env.XDG_STATE_HOME}`);
    const lostAt = performance.now();
    process.kill(holder, "SIGKILL");
    const recovered = await waitForRoute(pid => pid !== original.pid && pid > 0);
    routes.push(recovered);
    expect(recovered).toMatchObject({ session: sessionId });
    expect(recovered.pid).not.toBe(first.pid);
    expect(await until("the recovered GUI to answer", () => stopThroughGui(recovered))).toEqual({ outcome: "stopped", key: "rpc" });
    await until("the broker's confirmed recovery readiness", async () => {
      const record = await get();
      if (record.pid === recovered.owner && record.recovery?.stable_since_ms) return record;
    });
    const tty = readlinkSync(`/proc/${recovered.owner}/fd/0`);
    expect(tty).toMatch(/^\/dev\/pts\/\d+$/);
    expect(performance.now() - lostAt).toBeLessThan(oldStabilizationMs);
    process.kill(recovered.owner, "SIGTERM");

    const shell = await until("Core's exit fallback shell", async () => {
      const record = await get();
      if (record.exit_fallback_started) return record;
    });
    expect(shell).toMatchObject({ address: terminal, state: "live", exit_fallback_started: { previous_pid: recovered.owner } });
    expect(shell.pid).not.toBe(recovered.owner);
    expect(readlinkSync(`/proc/${shell.pid}/fd/0`)).toBe(tty);
    const report = join(dir, "login-shell");
    hc("send", terminal, `shopt -q login_shell && printf '%s\n' "$$" "$(tty)" "$PWD" > '${report}'`);
    await until("the login shell to accept input", () => {
      if (existsSync(report) && readFileSync(report, "utf8") === `${shell.pid}\n${tty}\n${dir}\n`) return true;
    });
  } finally {
    try { hc("server", "stop"); }
    finally {
      for (const { socket } of routes) {
        const directory = dirname(socket);
        if (/^\/tmp\/pi-rpc-preview-[a-zA-Z0-9]{6}$/.test(directory)) rmSync(directory, { recursive: true, force: true });
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
