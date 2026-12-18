import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { withSocketCore } from "../src/rpc-pane-keep.ts";

// Runs with HERDR_TEST_CORE (or the earlier PI_STEREO_TEST_CORE) pointing at a Linux Core with fenced login recovery.
const binary = process.env.HERDR_TEST_CORE ?? process.env.PI_STEREO_TEST_CORE;
const root = fileURLToPath(new URL("../", import.meta.url));
const paste = process.env.PI_STEREO_TEST_PASTE;
const orchestration = process.env.PI_STEREO_TEST_ORCHESTRATION;
const archive = join(root, "src/index.ts");
const model = join(root, "test/fixtures/real-pane-provider.ts");
const realPi = realpathSync(join(root, "node_modules/.bin/pi"));
const sessionId = "recovered-broker-session";
const oldStabilizationMs = 30_000;
type Route = { owner: number; pid: number; socket: string; session: string };
type Terminal = { address: string; pid: number; state: string; labels: Record<string, string>;
  recovery?: { stable_since_ms?: number; command: string[] }; exit_fallback_started?: { previous_pid: number } };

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
      // The route can become visible while startup is still completing or before the publishing CLI returns to the broker.
      if (packet.result?.error) return undefined;
      return packet.result;
    }
    throw new Error("The recovered GUI v2 route did not answer.");
  } finally { lines.close(); socket.destroy(); }
}

const holderTest = it.skipIf(process.platform !== "linux" || !binary || !paste || !orchestration);
holderTest.each(["SIGTERM", "SIGKILL"] as const)("returns a fenced, recovered GUI to a login shell in the same PTY on %s", async signal => {
  if (!binary || !isAbsolute(binary)) throw new Error("HERDR_TEST_CORE must be an absolute path.");
  const dir = mkdtempSync("/tmp/stereo-holder-");
  const runDir = join(dir, "run");
  const sessionFile = join(dir, "sessions", `--${dir.replace(/^\/+/, "").replaceAll("/", "-")}--`, "conversation.jsonl");
  const routes: Route[] = [];
  const env = { PATH: `${join(root, "node_modules/.bin")}:/usr/bin:/bin`, HOME: dir, SHELL: "/bin/bash", TERM: "xterm-256color", HC_SESSION: "stereo-test",
    XDG_RUNTIME_DIR: runDir, XDG_STATE_HOME: join(dir, "state"), XDG_CONFIG_HOME: join(dir, "config"), HC_SETTLE_MS: "0" };
  const hc = (...args: string[]) => JSON.parse(execFileSync(binary, ["--json", ...args], { env, cwd: dir, encoding: "utf8", timeout: 5000 }));
  const socket = join(runDir, "herdr-core", "stereo-test.sock");
  const core = <T>(method: string, params: Record<string, unknown>) => withSocketCore(socket, call => call<T>(method, params));
  try {
    for (const path of [runDir, env.XDG_STATE_HOME, env.XDG_CONFIG_HOME, join(dir, "sessions", `--${dir.replace(/^\/+/, "").replaceAll("/", "-")}--`)]) mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: dir }) + "\n");
    hc("server", "start");
    const { features } = await core<{ features: string[] }>("hello", {});
    const loginFeatures = ["recovery_record", "exit_fallback", "exit_fallback_ready", "exit_fallback_fenced_recovery"];
    expect(features).toEqual(expect.arrayContaining(["terminal_input_fence", ...loginFeatures]));
    const launcher = join(dir, "login-exec.sh");
    const loginReport = join(dir, "profile-runs");
    const prefix = ["/bin/sh", launcher, "/bin/bash"];
    writeFileSync(launcher, `export HERDR_PI_LOGIN_EXEC="$0" HERDR_PI_LOGIN_SHELL="$1"
shift
printf 'login\\n' >> "${loginReport}"
exec "$@"
`);
    const paneEnv = { ...env, PATH: env.PATH, HOME: dir, LANG: "C.UTF-8", HC_BIN: binary, HC_SOCKET: socket, HC_SESSION: env.HC_SESSION,
      XDG_RUNTIME_DIR: runDir, XDG_STATE_HOME: env.XDG_STATE_HOME, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
      PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_HERDR_TEST_HC: binary, PI_STEREO_SHARED_BROKER: "0" };
    const entry = realPi;
    const args = ["--session", sessionFile, "-ne", "-ns", "-np", "-e", archive, "-e", model, "-e", paste!, "-e", orchestration!,
      "--provider", "offline", "--model", "fixture", "--thinking", "off"];
    const stage = `
import { stageRpcPane } from ${JSON.stringify(join(root, "src/rpc-pane-runtime.ts"))};
import { randomBytes } from "node:crypto";
import { withSocketCore } from ${JSON.stringify(join(root, "src/rpc-pane-keep.ts"))};
const input = ${JSON.stringify({ entry, args, sessionFile, sessionId, leafId: null, model: "offline/fixture", thinking: "off" })};
// Like App's TUI, wait for the ordered marker on stdin before staging and committing.
const start = await withSocketCore(process.env.HC_TERMINAL_SOCKET, async core => {
  const nonce = randomBytes(16).toString("hex");
  const fence = { terminal: process.env.HC_TERMINAL_ID, pid: process.pid, scope: process.env.HC_SCOPE, nonce };
  const marker = "\\x1b]7578;" + nonce + "\\x07";
  let timer;
  let onInput;
  process.stdin.setRawMode(true);
  try {
    const markerRead = new Promise((resolve, reject) => {
      let tail = "";
      onInput = chunk => {
        const input = tail + chunk;
        if (input.includes(marker)) resolve();
        tail = input.slice(1 - marker.length);
      };
      process.stdin.on("data", onInput);
      timer = setTimeout(() => reject(new Error("The holder did not deliver the ordered input fence marker.")), 2500);
    });
    await Promise.all([core("terminal.input_fence", { ...fence, operation: "prepare" }), markerRead]);
  } finally {
    clearTimeout(timer);
    process.stdin.off("data", onInput);
    process.stdin.pause();
    process.stdin.setRawMode(false);
  }
  const staged = stageRpcPane(input, process.cwd(), process.env.PI_HERDR_TEST_HC, "tui", nonce);
  if (staged.recover[0] !== process.execPath || staged.recover[2] !== "recover") throw new Error("Stereo must stage plain argv.");
  const hello = await core("hello", {});
  const terminal = await core("terminal.get", { terminal: fence.terminal });
  if (!${JSON.stringify(loginFeatures)}.every(feature => hello.features.includes(feature)) ||
      terminal.state !== "live" || terminal.keep !== true || terminal.pid !== fence.pid || terminal.exit_fallback?.env_policy !== "login") {
    throw new Error("Core did not authorize a login recovery command.");
  }
  await core("terminal.input_fence", { ...fence, operation: "commit", recover: ${JSON.stringify(prefix)}.concat(staged.recover) });
  return staged.start;
});
start();
`;
    const original = await core<Terminal>("terminal.run", { argv: [...prefix, process.execPath, "--input-type=module", "--eval", stage],
      cwd: dir, env: paneEnv, keep: true, bg: true,
      // App's TUI already has a recovery record. Commit replaces only its command.
      recovery: { command: [process.execPath, entry, ...args], folder: dir, env: paneEnv },
      exit_fallback: { argv: ["/bin/bash", "--noprofile", "--norc", "-li"], env_policy: "login" } });
    const terminal = original.address;
    const get = () => core<Terminal>("terminal.get", { terminal });
    const assertRawInputFenced = () => expect(core("terminal.send", {
      terminal, text: "raw PTY input must stay fenced", force: true,
    })).rejects.toMatchObject({ kind: "unavailable" });
    const waitForRoute = async (current: (pid: number) => boolean) => {
      try {
        return await until("the GUI v2 route", async () => {
          const record = await get();
          const label = record.labels["herdr.rpc"];
          if (!label || !current(record.pid)) return;
          const route: Route = JSON.parse(label);
          if (route.owner === record.pid) return route;
        });
      } catch (error) {
        const r = await get();
        const diag = join(dir, "herdr-orchestration", "pane-recovery", `${r?.address}.diagnostic.log`);
        console.log("DEBUG FILES", JSON.stringify(readdirSync(dir, { recursive: true })));
        console.log("DEBUG RECORD", JSON.stringify(r), "DIAG", existsSync(diag) ? readFileSync(diag, "utf8") : "none");
        try { console.log("DEBUG SCREEN", execFileSync(binary!, ["read", r!.address], { env, encoding: "utf8" })); } catch (e) { console.log("DEBUG READ ERR", String(e)); }
        throw error;
      }
    };
    const first = await waitForRoute(pid => pid === original.pid);
    routes.push(first);
    expect(await until("the original GUI to answer", () => stopThroughGui(first))).toEqual({ outcome: "stopped", key: "rpc" });

    expect(readFileSync(loginReport, "utf8")).toBe("login\n");
    await assertRawInputFenced();

    const holder: number = hc("server", "status").holder.pid;
    expect(readFileSync(`/proc/${holder}/environ`, "utf8").split("\0")).toContain(`XDG_STATE_HOME=${env.XDG_STATE_HOME}`);
    const lostAt = performance.now();
    process.kill(holder, "SIGKILL");
    const recovered = await waitForRoute(pid => pid !== original.pid && pid > 0);
    routes.push(recovered);
    expect(recovered).toMatchObject({ session: sessionId });
    expect(recovered.pid).not.toBe(first.pid);
    expect(await until("the recovered GUI to answer", () => stopThroughGui(recovered))).toEqual({ outcome: "stopped", key: "rpc" });
    const stable = await until("the broker's confirmed recovery readiness", async () => {
      const record = await get();
      if (record.pid === recovered.owner && record.recovery?.stable_since_ms) return record;
    }).catch(async error => {
      const rec = await get();
      console.log("DEBUG STABLE", JSON.stringify(rec));
      try { console.log("DEBUG RECOVERED ENV", readFileSync(`/proc/${recovered.owner}/environ`, "utf8").split("\0").filter(v => v.startsWith("HC_") || v.startsWith("HERDR_") || v.startsWith("PI_HERDR_")).join(" | ")); } catch (e) { console.log("ENVERR", String(e)); }
      throw error;
    });
    expect(stable.recovery?.command.slice(0, 6)).toEqual([...prefix, process.execPath, join(root, "src/rpc-pane-runtime.ts"), "recover"]);
    expect(readFileSync(loginReport, "utf8")).toBe("login\nlogin\n");
    await assertRawInputFenced();
    const tty = readlinkSync(`/proc/${recovered.owner}/fd/0`);
    expect(tty).toMatch(/^\/dev\/pts\/\d+$/);
    expect(performance.now() - lostAt).toBeLessThan(oldStabilizationMs);
    process.kill(recovered.owner, signal);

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
