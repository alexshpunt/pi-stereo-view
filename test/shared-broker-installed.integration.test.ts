import { execFile } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { connectOrStartSharedBroker } from "../src/shared-broker-discovery.ts";
import { brokerDirectory, processIncarnation, serviceKey } from "../src/shared-broker-election.mjs";
import { withSocketCore } from "../src/rpc-pane-keep.ts";

const exec = promisify(execFile);
const root = resolve(".");
const core = process.env.HERDR_TEST_CORE;

// This is the production installer layout: the GUI graph is installed with
// peers omitted and Pi's SDK belongs to the separate, real Pi runtime.
test.skipIf(!core || process.platform !== "linux")("starts the installed shared broker using the selected Pi runtime's peers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stereo-installed-peer-"));
  const agent = join(dir, "agent"), work = join(dir, "work"), run = join(dir, "run");
  const config = join(dir, "config"), state = join(dir, "state");
  const revision = "a".repeat(40);
  const packageRoot = join(agent, "pierdr-packages/pi-stereo-view");
  const snapshot = join(packageRoot, "revisions", revision);
  const env = { ...process.env, HOME: dir, USER: process.env.USER, LOGNAME: process.env.LOGNAME,
    HC_SESSION: `stereo-peers-${process.pid}`, HC_SOCKET: join(run, "core.sock"), HC_BIN: core!,
    XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: run, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" };
  const hc = async (...args: string[]) => (await exec(core!, args, { cwd: work, env })).stdout;
  let started = false, runtimeDirectory: string | undefined, ownerFile: string | undefined;
  try {
    await Promise.all([work, agent, run, join(config, "herdr-core"), state, snapshot].map(path => mkdir(path, { recursive: true })));
    await writeFile(join(config, "herdr-core/config.toml"), "sleep_after = 0\nnotes = false\n");
    await Promise.all(["src", "scripts", "herdr", "gui-dependencies"].map(name => cp(join(root, name), join(snapshot, name), { recursive: true })));
    await cp(join(root, "package.json"), join(snapshot, "package.json"));
    await exec("npm", ["ci", "--global=false", "--omit=dev", "--omit=peer", "--include=optional", "--ignore-scripts", "--no-bin-links", "--no-audit", "--no-fund"],
      { cwd: join(snapshot, "gui-dependencies"), env, timeout: 180_000 });
    await rename(join(snapshot, "gui-dependencies/node_modules"), join(snapshot, "node_modules"));
    await expect(access(join(snapshot, "node_modules/@earendil-works/pi-tui"))).rejects.toThrow();
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({ pierdrManaged: { owner: "pierdr/curated-package-v1", revision } }));
    const pi = await realpath(join(root, "node_modules/.bin/pi"));
    expect((await exec(process.execPath, [pi, "--version"], { cwd: work, env })).stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    await hc("server", "start"); started = true;
    const status = await withSocketCore(env.HC_SOCKET, call => call<{ pid: number }>("server.status", {}));
    const key = serviceKey({ coreEndpoint: env.HC_SOCKET, corePid: status.pid, runtime: pi });
    runtimeDirectory = brokerDirectory(env.HC_SOCKET);
    ownerFile = join(runtimeDirectory, `${key}.lock.owner`);
    const deadline = new AbortController();
    const connected = await connectOrStartSharedBroker({ coreEndpoint: env.HC_SOCKET, runtime: pi, agentDir: agent, signal: deadline.signal });
    expect(connected.core.generation.startsWith(`${status.pid}:`)).toBe(true);
    const errors: Error[] = [];
    connected.socket.on("error", error => errors.push(error));
    deadline.abort();
    await new Promise(resolve => setImmediate(resolve));
    expect(connected.socket.destroyed).toBe(false);
    expect(errors).toEqual([]);
    connected.socket.destroy();
    await expect(connectOrStartSharedBroker({ coreEndpoint: env.HC_SOCKET, runtime: pi, agentDir: agent, signal: deadline.signal })).rejects.toThrow();
  } finally {
    if (ownerFile) {
      try {
        const owner = JSON.parse(await readFile(ownerFile, "utf8")) as { pid: number; starttime: string };
        if (processIncarnation(owner.pid) === `${owner.pid}:${owner.starttime}`) {
          process.kill(owner.pid, "SIGTERM");
          for (let i = 0; i < 200; i++) {
            try { if (processIncarnation(owner.pid) !== `${owner.pid}:${owner.starttime}`) break; }
            catch { break; }
            await new Promise(resolve => setTimeout(resolve, 25));
            if (i === 199) throw new Error("Private watchdog did not stop");
          }
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    if (started) await hc("server", "stop").catch(() => {});
    if (runtimeDirectory) await rm(runtimeDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 240_000);
