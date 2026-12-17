import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { brokerDirectory, serviceKey } from "../src/shared-broker-election.mjs";
import { withSocketCore } from "../src/rpc-pane-keep.ts";

const exec = promisify(execFile);
const root = resolve(".");
const core = process.env.HERDR_TEST_CORE;
const paste = process.env.PI_STEREO_TEST_PASTE;
const orchestration = process.env.PI_STEREO_TEST_ORCHESTRATION;
const pi = join(root, "node_modules/.bin/pi");
const provider = join(root, "test/fixtures/rpc-preview-provider.ts");

async function routeReady(socketPath: string): Promise<boolean> {
  const socket = createConnection(socketPath);
  const lines = createInterface({ input: socket });
  const timer = setTimeout(() => socket.destroy(), 5_000);
  try {
    socket.on("connect", () => socket.write(JSON.stringify({ op: "subscribe", writable: true }) + "\n"));
    for await (const line of lines) {
      const packet = JSON.parse(line);
      if (packet.type === "ready" && packet.composer?.writable === true) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    lines.close();
    socket.destroy();
  }
}

// Core and Pi are real. Only the broker's reply at reattachment is fault-injected.
// The separate copy allows the watchdog to restart that broker without changing the checkout.
async function exerciseIncompatible(retirementFails: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "stereo-incompatible-"));
  const work = join(dir, "work"), agent = join(dir, "agent"), run = join(dir, "run");
  const config = join(dir, "config"), state = join(dir, "state"), runtime = join(dir, "runtime");
  const marker = join(dir, "incompatible"), injected = join(dir, "injected");
  let started = false;
  let runtimeDirectory: string | undefined;
  let registrationDir: string | undefined;
  let watchdogPid: number | undefined;
  const env = { PATH: `${join(root, "node_modules/.bin")}:/usr/bin:/bin`, HOME: dir, USER: process.env.USER,
    LOGNAME: process.env.LOGNAME, LANG: "C.UTF-8", TERM: "xterm-256color", HC_SESSION: `stereo-incompatible-${process.pid}`,
    HC_SOCKET: join(run, "core.sock"), HC_BIN: core!, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: run,
    PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_STEREO_SHARED_BROKER: "1" };
  const hc = async (...args: string[]) => (await exec(core!, args, { cwd: work, env })).stdout;
  const labels = async () => {
    const record = JSON.parse(await hc("get", "replacement-fixture", "--json")) as { pid: number; labels: Record<string, string> };
    return record;
  };
  async function until<T>(probe: () => Promise<T | undefined>): Promise<T> {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try { const result = await probe(); if (result !== undefined) return result; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Timed out waiting for isolated incompatible-broker fixture");
  }
  try {
    for (const path of [work, agent, run, join(config, "herdr-core"), state, runtime]) await mkdir(path, { recursive: true });
    await writeFile(join(config, "herdr-core/config.toml"), "sleep_after = 0\nnotes = false\n");
    await cp(join(root, "src"), join(runtime, "src"), { recursive: true });
    await cp(join(root, "herdr"), join(runtime, "herdr"), { recursive: true });
    await cp(join(root, "scripts"), join(runtime, "scripts"), { recursive: true });
    await cp(join(root, "package.json"), join(runtime, "package.json"));
    await symlink(join(root, "node_modules"), join(runtime, "node_modules"));
    const service = join(runtime, "src/shared-broker-service.ts");
    const original = await readFile(service, "utf8");
    const anchor = '          registration = message;';
    if (original.split(anchor).length !== 2) throw new Error("Broker fault-injection anchor changed");
    const fault = `          if (message.headless && message.attachment === "reattach" && (await import("node:fs")).existsSync(${JSON.stringify(marker)})) {
            await unlink(${JSON.stringify(marker)});
            ${retirementFails ? "await (await import('node:fs/promises')).chmod(registrationDir, 0o755);" : ""}
            await (await import("node:fs/promises")).writeFile(${JSON.stringify(injected)}, "incompatible");
            await io.send({ type: "incompatible", supportedVersion: 999 });
            break;
          }
`;
    await writeFile(service, original.replace(anchor, fault + anchor));
    await writeFile(join(agent, "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
    await hc("server", "start");
    started = true;
    const status = await withSocketCore(env.HC_SOCKET, call => call<{ pid: number }>("server.status", {}));
    const entry = await realpath(pi);
    const key = serviceKey({ coreEndpoint: env.HC_SOCKET, corePid: status.pid, runtime: entry });
    runtimeDirectory = brokerDirectory(env.HC_SOCKET);
    registrationDir = join(runtimeDirectory, key);
    await hc("run", "--bg", "--keep", "--no-parent", "--no-notify", "--name", "replacement-fixture", "--cwd", work,
      process.execPath, join(runtime, "src/rpc-pane-runtime.ts"), "launch", "-ne", "-ns", "-np",
      "-e", join(runtime, "src/index.ts"), "-e", provider, "-e", paste!, "-e", orchestration!, "--provider", "rpc-preview-fixture", "--model", "fixture");
    const before = await until(async () => {
      const record = await labels();
      if (!record.labels["herdr.pi"] || !record.labels["herdr.rpc"] || record.labels["herdr.rpc.wait"]) return;
      const pi = JSON.parse(record.labels["herdr.pi"]), route = JSON.parse(record.labels["herdr.rpc"]);
      if (route.pid !== pi.pid || route.owner !== record.pid || route.session !== pi.session) return;
      // A route label can precede a usable controller.
      if (!await routeReady(route.socket)) return;
      return { root: record.pid, pi, route };
    });
    const names = await readdir(registrationDir);
    expect(names.filter(name => /^pane-.*\.json$/.test(name))).toHaveLength(1);
    const owner = JSON.parse(await readFile(join(runtimeDirectory, `${key}.lock.owner`), "utf8")) as { pid: number };
    watchdogPid = owner.pid;
    const children = (await readFile(`/proc/${owner.pid}/task/${owner.pid}/children`, "utf8")).trim().split(/\s+/).filter(Boolean).map(Number);
    expect(children).toHaveLength(1);
    await writeFile(marker, "1");
    process.kill(children[0]!, "SIGKILL");
    await until(async () => { await readFile(injected); return true; });
    if (retirementFails) {
      // A wait label can predate the injected response. Require the diagnostic
      // emitted only after the attempted retirement actually fails.
      const diagnostics = join(agent, "herdr-orchestration", "pane-recovery");
      await until(async () => {
        for (const name of await readdir(diagnostics)) {
          if (!name.endsWith(".diagnostic.log")) continue;
          const entries = (await readFile(join(diagnostics, name), "utf8")).split("\n").filter(Boolean);
          if (entries.some(line => {
            const entry = JSON.parse(line) as { source?: string; message?: string };
            return entry.source === "shared-spool" && entry.message?.includes("Pane registration could not be retired");
          })) return true;
        }
      });
      const failed = await labels();
      const current = JSON.parse(failed.labels["herdr.pi"]);
      expect(failed.pid).toBe(before.root);
      expect(current.pid).toBe(before.pi.pid);
      expect(current.session).toBe(before.pi.session);
      expect(() => process.kill(current.pid, 0)).not.toThrow();
    } else {
      const after = await until(async () => {
        const record = await labels();
        if (!record.labels["herdr.pi"] || !record.labels["herdr.rpc"]) return;
        const current = JSON.parse(record.labels["herdr.pi"]), route = JSON.parse(record.labels["herdr.rpc"]);
        if (current.pid === before.pi.pid || route.pid !== current.pid || route.owner !== record.pid) return;
        return { root: record.pid, pi: current, route };
      });
      expect(after.root).toBe(before.root);
      expect(after.pi.session).toBe(before.pi.session);
      expect(after.route.session).toBe(before.pi.session);
    }
  } catch (error) {
    const evidence = process.env.LPT2818_REGRESSION_EVIDENCE;
    if (evidence) {
      const target = join(evidence, retirementFails ? "retirement-fails" : "replacement");
      await mkdir(target, { recursive: true });
      await writeFile(join(target, "error.txt"), error instanceof Error ? error.stack ?? error.message : String(error));
      if (started) {
        await hc("get", "replacement-fixture", "--json").then(text => writeFile(join(target, "terminal.json"), text)).catch(() => {});
        await hc("read", "replacement-fixture").then(text => writeFile(join(target, "terminal-output.txt"), text)).catch(() => {});
      }
      await cp(join(agent, "herdr-orchestration", "pane-recovery"), join(target, "pane-recovery"), { recursive: true }).catch(() => {});
      if (registrationDir) await cp(registrationDir, join(target, "registrations"), { recursive: true }).catch(() => {});
    }
    throw error;
  } finally {
    if (registrationDir) await (await import("node:fs/promises")).chmod(registrationDir, 0o700).catch(() => {});
    if (started) {
      await hc("kill", "replacement-fixture").catch(() => {});
      await hc("server", "stop").catch(() => {});
    }
    if (watchdogPid) {
      try { process.kill(watchdogPid, "SIGTERM"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      await until(async () => {
        try {
          const stat = await readFile(`/proc/${watchdogPid}/stat`, "utf8");
          return /^[ZX]$/.test(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[0]!) ? true : undefined;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
          throw error;
        }
      });
    }
    if (runtimeDirectory) await rm(runtimeDirectory, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test.skipIf(!core || !paste || !orchestration)("an incompatible broker retires the old headless registration before replacing Pi", async () => {
  await exerciseIncompatible(false);
}, 90_000);

test.skipIf(!core || !paste || !orchestration)("a failed incompatible-registration retirement does not launch a replacement Pi", async () => {
  await exerciseIncompatible(true);
}, 90_000);
