import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { brokerDirectory, serviceKey } from "../src/shared-broker-election.mjs";
import { withSocketCore } from "../src/rpc-pane-keep.ts";

const exec = promisify(execFile);
const root = resolve(".");
const core = process.env.HERDR_TEST_CORE;
const paste = process.env.PI_STEREO_TEST_PASTE;
const orchestration = process.env.PI_STEREO_TEST_ORCHESTRATION;
const teleport = process.env.PI_STEREO_TEST_TELEPORT;
const provider = join(root, "test/fixtures/lpt-2818-teleport-provider.ts");
const delay = join(root, "test/fixtures/lpt-2793-teleport-delay.ts");
const pi = join(root, "node_modules/.bin/pi");

type Labels = { pid: number; state?: string; labels: Record<string, string> };
type Operation = { id: string; state: "prepared" | "committed" | "failed"; source: { cwd: string; session: string };
  target: { cwd: string; session: string }; error?: string };
type Plan = { terminal: string; cwd: string; sessionId: string; sessionFile: string; model: string; thinking: string; entry: string; node?: string; teleport?: string };

async function until<T>(probe: () => Promise<T | undefined>, what: string, timeout = 60_000): Promise<T> {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try { const result = await probe(); if (result !== undefined) return result; }
    catch (error) {
      if (error instanceof Error && "fatal" in error) throw error;
      last = error;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${what}`, { cause: last });
}

/** A genuine App-side JSONL client, with its own writable subscription. */
async function composer(path: string) {
  const socket = createConnection(path);
  const lines = createInterface({ input: socket });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let nextId = 1;
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  // Readline forwards input errors independently of the socket's error event.
  lines.on("error", error => rejectReady(error));
  lines.on("line", line => {
    const value = JSON.parse(line) as { type?: string; rq?: number; result?: unknown; composer?: { writable?: boolean } };
    if (value.type === "ready" && value.composer?.writable) resolveReady();
    if (value.type !== "response" || value.rq === undefined) return;
    pending.get(value.rq)?.resolve(value.result);
    pending.delete(value.rq);
  });
  socket.on("error", error => { rejectReady(error); for (const item of pending.values()) item.reject(error); pending.clear(); });
  socket.on("close", () => {
    const error = new Error("Composer disconnected");
    rejectReady(error);
    for (const item of pending.values()) item.reject(error);
    pending.clear();
  });
  const timer = setTimeout(() => rejectReady(new Error("Timed out waiting for writable composer")), 2_000);
  try {
    socket.once("connect", () => socket.write(JSON.stringify({ op: "subscribe", writable: true }) + "\n"));
    await ready;
  } catch (error) {
    lines.close();
    socket.destroy();
    throw error;
  } finally { clearTimeout(timer); }
  return {
    async request(op: string, fields: Record<string, unknown>) {
      const rq = nextId++;
      let timer: ReturnType<typeof setTimeout>;
      const response = new Promise<unknown>((resolve, reject) => {
        pending.set(rq, { resolve, reject });
        timer = setTimeout(() => { pending.delete(rq); reject(new Error(`Composer ${op} did not reply`)); }, 30_000);
      });
      try {
        socket.write(JSON.stringify({ op, rq, ...fields }) + "\n");
        const value = await response as { error?: string };
        if (value?.error) throw new Error(value.error);
        return value;
      } finally { clearTimeout(timer!); pending.delete(rq); }
    },
    close() { lines.close(); socket.destroy(); },
  };
}

async function readPlan(agent: string, sessionId: string): Promise<Plan | undefined> {
  const dir = join(agent, "herdr-orchestration/pane-recovery");
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".json")) continue;
    const value = JSON.parse(await readFile(join(dir, name), "utf8")) as Partial<Plan>;
    if (value.sessionId === sessionId && value.sessionFile && value.cwd) return value as Plan;
  }
}

async function exercise(mode: "roundtrip" | "target-fails" | "target-abort" | "missing-arrival" | "lost-retirement" | "deploy-restart" | "initial-ack-lost" | "registration-rejected" | "installed-update" | "installed-broken") {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "stereo-shared-teleport-")));
  const source = join(dir, "source"), target = join(dir, "target"), work = source;
  const agent = join(dir, "agent"), run = join(dir, "run"), config = join(dir, "config"), state = join(dir, "state"), runtime = join(dir, "runtime");
  const install = join(dir, "install"), bin = join(install, "bin");
  const packageDir = join(install, "node_modules/@earendil-works/pi-coding-agent");
  const firstEntry = join(packageDir, "dist/bundle/cli.js"), nextEntry = join(packageDir, "dist/bundle/cli-next.js");
  const nextNode = join(bin, "node");
  const installedCase = mode === "installed-update" || mode === "installed-broken";
  const env = { PATH: `${installedCase ? bin : join(root, "node_modules/.bin")}:/usr/bin:/bin`, HOME: dir, USER: process.env.USER,
    LOGNAME: process.env.LOGNAME, LANG: "C.UTF-8", TERM: "xterm-256color", HC_SESSION: `teleport-fixture-${process.pid}`,
    HC_SOCKET: join(run, "core.sock"), HC_BIN: core!, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: run,
    PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_STEREO_SHARED_BROKER: "1", PI_STEREO_SHARED_RECOVERY_MS: "30000",
    PI_STEREO_TEST_RECORD_ARGV: "1" };
  const hc = async (...args: string[]) => (await exec(core!, args, { cwd: work, env })).stdout;
  const labels = async () => JSON.parse(await hc("get", "teleport-fixture", "--json")) as Labels;
  let runtimeDirectory: string | undefined;
  let watchdogPid: number | undefined;
  let ownerPath: string | undefined;
  let client: Awaited<ReturnType<typeof composer>> | undefined;
  let started = false;
  try {
    for (const path of [source, target, agent, run, join(config, "herdr-core"), state, runtime]) await mkdir(path, { recursive: true });
    if (installedCase) {
      await mkdir(bin, { recursive: true });
      await mkdir(join(install, "node_modules/@earendil-works"), { recursive: true });
      await cp(join(root, "node_modules/@earendil-works/pi-coding-agent"), packageDir, { recursive: true });
      await symlink(join(root, "node_modules"), join(packageDir, "node_modules"));
      await cp(firstEntry, nextEntry);
      await symlink(firstEntry, join(bin, "pi"));
      await symlink(process.execPath, nextNode);
    }
    await writeFile(join(config, "herdr-core/config.toml"), "sleep_after = 0\nnotes = false\n");
    await writeFile(join(agent, "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
    await cp(join(root, "src"), join(runtime, "src"), { recursive: true });
    await cp(join(root, "herdr"), join(runtime, "herdr"), { recursive: true });
    await cp(join(root, "scripts"), join(runtime, "scripts"), { recursive: true });
    await cp(join(root, "package.json"), join(runtime, "package.json"));
    await symlink(join(root, "node_modules"), join(runtime, "node_modules"));
    const faultMarker = join(dir, "registration-fault");
    if (mode === "initial-ack-lost" || mode === "registration-rejected") {
      const service = join(runtime, "src/shared-broker-service.ts");
      const text = await readFile(service, "utf8");
      const anchor = '          directory = await mkdtemp(join("/tmp", controllerPrefix));';
      if (text.split(anchor).length !== 2) throw new Error("Registration fault-injection anchor changed");
      const fault = mode === "initial-ack-lost"
        ? `          if (message.attachment === "initial" && !(await import("node:fs")).existsSync(${JSON.stringify(faultMarker)})) {
            await (await import("node:fs/promises")).writeFile(${JSON.stringify(faultMarker)}, JSON.stringify({ pid: message.childPid, session: message.sessionId, root: message.rootPid }));
            process.exit(91);
          }\n`
        : `          if (message.attachment === "reattach" && (await import("node:fs")).existsSync(${JSON.stringify(faultMarker)})) {
            await (await import("node:fs/promises")).unlink(${JSON.stringify(faultMarker)});
            await io.send({ type: "registration-rejected", reason: "Synthetic transient rejection" });
            break;
          }\n`;
      await writeFile(service, text.replace(anchor, fault + anchor));
    }
    if (mode === "target-fails") await writeFile(join(dir, "fail-target"), "1");
    if (mode === "target-abort") await writeFile(join(dir, "abort-target"), "1");
    if (mode === "missing-arrival") await writeFile(join(dir, "hold-arrival"), "1");
    if (mode === "lost-retirement") {
      // Drop the reply after the real broker has retired the old registration.
      const service = join(runtime, "src/shared-broker-service.ts");
      const text = await readFile(service, "utf8");
      const old = 'await io.send({ type: "pane-retired", ...fence });';
      if (text.split(old).length !== 2) throw new Error("Retirement fault-injection anchor changed");
      await writeFile(service, text.replace(old, "socket.destroy();"));
    }
    await hc("server", "start");
    started = true;
    const status = await withSocketCore(env.HC_SOCKET, call => call<{ pid: number }>("server.status", {}));
    const key = serviceKey({ coreEndpoint: env.HC_SOCKET, corePid: status.pid, runtime: await realpath(installedCase ? join(bin, "pi") : pi) });
    runtimeDirectory = brokerDirectory(env.HC_SOCKET);
    ownerPath = join(runtimeDirectory, `${key}.lock.owner`);
    await hc("run", "--bg", "--keep", "--no-parent", "--no-notify", "--name", "teleport-fixture", "--cwd", source,
      process.execPath, join(runtime, "src/rpc-pane-runtime.ts"), "launch", "-ne", "-ns", "-np",
      "-e", join(runtime, "src/index.ts"), "-e", provider, "-e", paste!, "-e", orchestration!, "-e", delay,
      ...(process.env.PI_STEREO_TEST_PROCESSES ? ["-e", process.env.PI_STEREO_TEST_PROCESSES] : []),
      ...(["deploy-restart", "initial-ack-lost", "registration-rejected"].includes(mode) ? [] : ["-e", teleport!]),
      "--provider", "teleport-fixture", "--model", "base");
    const before = await until(async () => {
      const record = await labels();
      if (record.state === "finished") throw Object.assign(new Error(`The isolated pane exited during startup: ${record.labels["herdr.rpc.error"] ?? "no error label"}`), { fatal: true });
      if (!record.labels["herdr.pi"] || !record.labels["herdr.rpc"]) return;
      const child = JSON.parse(record.labels["herdr.pi"]) as { pid: number; session: string };
      const route = JSON.parse(record.labels["herdr.rpc"]) as { pid: number; owner: number; socket: string };
      if (route.pid !== child.pid) return;
      return { root: record.pid, child, route };
    }, "original shared Pi route");
    const originalPlan = await until(() => readPlan(agent, before.child.session), "original recovery plan");
    expect(originalPlan.terminal).toBeTruthy();
    const childEnvironment = (await readFile(`/proc/${before.child.pid}/environ`, "utf8")).split("\0");
    expect(childEnvironment).toContain("PI_STEREO_SHARED_PANE=1");
    const owner = JSON.parse(await readFile(ownerPath, "utf8")) as { pid: number };
    watchdogPid = owner.pid;
    client = await composer(before.route.socket);
    if (mode === "initial-ack-lost") {
      const injected = JSON.parse(await readFile(faultMarker, "utf8")) as { pid: number; session: string; root: number };
      expect(before.root).toBe(injected.root);
      expect(before.child.pid).toBe(injected.pid);
      expect(before.child.session).toBe(injected.session);
      const plan = await until(() => readPlan(agent, before.child.session), "original recovery plan");
      await client.request("prompt", { message: "INITIAL_ACK_LOST_PROBE" });
      await until(async () => {
        const text = await readFile(plan.sessionFile, "utf8");
        return text.includes("INITIAL_ACK_LOST_PROBE") && text.includes("Synthetic continuation completed.") ? true : undefined;
      }, "post-recovery response in original session");
      return;
    }
    if (mode === "deploy-restart" || mode === "registration-rejected") {
      const plan = await until(() => readPlan(agent, before.child.session), "original recovery plan");
      if (mode === "registration-rejected") await writeFile(faultMarker, "1");
      client.close(); client = undefined;
      // Restrict the real deploy helper to this test's socket and copied package.
      await exec(process.execPath, [join(runtime, "scripts/shared-broker-restart.mjs"),
        "--endpoint", env.HC_SOCKET, "--package-root", runtime], { cwd: work, env });
      watchdogPid = undefined; // The deploy helper retired the original owner.
      const after = await until(async () => {
        const replacement = JSON.parse(await readFile(ownerPath!, "utf8")) as { pid: number };
        if (replacement.pid === owner.pid) return;
        const record = await labels();
        if (record.state !== "live" || record.pid !== before.root || record.labels["herdr.rpc.wait"] ||
            !record.labels["herdr.pi"] || !record.labels["herdr.rpc"]) return;
        const child = JSON.parse(record.labels["herdr.pi"]) as { pid: number; session: string };
        const route = JSON.parse(record.labels["herdr.rpc"]) as { pid: number; owner: number; session: string; socket: string };
        if (child.pid !== before.child.pid || child.session !== before.child.session ||
            route.pid !== child.pid || route.owner !== before.root || route.session !== child.session) return;
        const connection = await composer(route.socket);
        return { child, route, connection };
      }, "reattached original Pi and writable composer");
      client = after.connection;
      if (mode === "registration-rejected") {
        await expect(readFile(faultMarker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(() => process.kill(after.child.pid, 0)).not.toThrow();
      await client.request("prompt", { message: "DEPLOY_RESTART_PROBE" });
      await until(async () => {
        const text = await readFile(plan.sessionFile, "utf8");
        return text.includes("DEPLOY_RESTART_PROBE") && text.includes("Synthetic continuation completed.") ? true : undefined;
      }, "post-restart response in original session");
      return;
    }
    if (installedCase) {
      expect((await until(() => readPlan(agent, before.child.session), "initial plan")).entry).toBe(firstEntry);
      await unlink(join(bin, "pi"));
      await symlink(nextEntry, join(bin, "pi"));
      await unlink(nextNode);
      await cp(process.execPath, nextNode);
      if (mode === "installed-broken") await writeFile(nextEntry, "this is not valid JavaScript!\n");
    }
    const catalogue = await client.request("model-catalogue", { session: before.child.session }) as { generation: string };
    await client.request("control", { request: { action: "scoped-model", model: "teleport-fixture/thinking", sessionId: before.child.session, generation: catalogue.generation } });
    await client.request("control", { request: { action: "thinking", level: "medium" } });
    await client.request("prompt", { message: "TELEPORT_TO_TARGET" });
    const operation = await until(async () => {
      const plan = await readPlan(agent, before.child.session);
      if (!plan?.teleport) return;
      return { path: plan.teleport, record: JSON.parse(await readFile(plan.teleport, "utf8")) as Operation };
    }, "durable Teleport operation");
    expect(operation.record.source.cwd).toBe(source);
    expect(operation.record.target.cwd).toBe(target);
    client.close(); client = undefined;
    if (mode === "lost-retirement") {
      await until(async () => {
        const record = await labels();
        if (record.state !== "live") return true;
        return record.labels["herdr.rpc.error"] || record.labels["herdr.rpc.wait"]?.includes("waiting for the writer lock") ? true : undefined;
      }, "unsafe retirement being fenced", 90_000);
      const record = JSON.parse(await readFile(operation.path, "utf8")) as Operation;
      expect(record.state).toBe("prepared");
      const plan = await readPlan(agent, before.child.session);
      expect(plan?.sessionFile).toBe(record.source.session);
      expect(plan?.cwd).toBe(source);
      const info = await labels();
      const current = info.labels["herdr.pi"] && JSON.parse(info.labels["herdr.pi"]) as { pid: number };
      expect(!current || current.pid === before.child.pid).toBe(true);
      // Labels can be stale during shutdown. Inspect the actual Pi processes,
      // and the on-disk conversation on both sides, before releasing the fence.
      const writers: number[] = [];
      for (const name of await readdir("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        try {
          const [args, environment] = await Promise.all([
            readFile(`/proc/${name}/cmdline`, "utf8"), readFile(`/proc/${name}/environ`, "utf8"),
          ]);
          if (environment.split("\0").includes(`PI_CODING_AGENT_DIR=${agent}`) &&
              args.includes("--session\0") && (args.includes(record.source.session) || args.includes(record.target.session))) writers.push(Number(name));
        } catch (error) {
          if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        }
      }
      expect(writers.length).toBeLessThanOrEqual(1);
      if (writers.length) expect(writers[0]).toBe(before.child.pid);
      const sourceText = await readFile(record.source.session, "utf8");
      const targetText = await readFile(record.target.session, "utf8");
      for (const text of [sourceText, targetText]) {
        expect(text).not.toContain('"customType":"pi-agent-teleport-continuation"');
        expect(text).not.toContain('"customType":"pi-agent-teleport-failure"');
        expect(text).not.toContain("Synthetic continuation completed.");
      }
      if (process.env.LPT2818_TELEPORT_EVIDENCE) {
        const output = join(process.env.LPT2818_TELEPORT_EVIDENCE, mode);
        await mkdir(output, { recursive: true });
        await writeFile(join(output, "fence.json"), JSON.stringify({ state: info.state, labels: info.labels, operation: record, writers }, null, 2));
      }
      return;
    }
    const expectedState = mode === "target-fails" || mode === "target-abort" || mode === "missing-arrival" || mode === "installed-broken" ? "failed" : "committed";
    let observed: unknown = "unread";
    const settled = await until(async () => {
      const record = JSON.parse(await readFile(operation.path, "utf8")) as Operation;
      observed = { state: record.state, error: record.error };
      if (record.state !== expectedState) return;
      const plan = await readPlan(agent, before.child.session);
      const endpoint = record.state === "committed" ? record.target : record.source;
      observed = { state: record.state, error: record.error, plan: plan?.sessionFile, endpoint: endpoint.session };
      if (plan?.sessionFile !== endpoint.session) return;
      const current = await labels();
      if (!current.labels["herdr.pi"] || !current.labels["herdr.rpc"]) {
        observed = { state: record.state, error: record.error, plan: plan.sessionFile, endpoint: endpoint.session, current, before: before.child };
        return;
      }
      const child = JSON.parse(current.labels["herdr.pi"]) as { pid: number; session: string };
      const route = JSON.parse(current.labels["herdr.rpc"]) as { pid: number; owner: number; socket: string };
      observed = { state: record.state, error: record.error, plan: plan.sessionFile, endpoint: endpoint.session, current,
        before: before.child, child, route };
      if (child.pid === before.child.pid || route.pid !== child.pid || route.owner !== before.root) return;
      const text = await readFile(endpoint.session, "utf8");
      observed = { ...(observed as object), hasContinuation: text.includes("Synthetic continuation completed."), tail: text.slice(-1500) };
      if (!text.includes("Synthetic continuation completed.")) return;
      return { record, plan, child, route, text };
    }, `${expectedState} target and continuation`, mode === "missing-arrival" ? 120_000 : 60_000)
      .catch(error => { throw new Error(`${(error as Error).message}; observed=${JSON.stringify(observed)}`, { cause: error }); });
    expect(settled.child.session).toBe(before.child.session);
    expect(settled.plan.model).toBe("teleport-fixture/thinking");
    expect(settled.plan.thinking).toBe("medium");
    if (mode === "installed-update") {
      expect(settled.plan.entry).toBe(nextEntry);
      expect(settled.plan.node).toBe(nextNode);
      const argv = JSON.parse(await readFile(join(dir, `argv-${settled.child.pid}.json`), "utf8")) as string[];
      expect(argv.slice(0, 2)).toEqual([nextNode, nextEntry]);
    }
    if (mode === "installed-update") {
      const coreRecord = JSON.parse(await hc("get", "teleport-fixture", "--json")) as { recovery: { command: string[] } };
      expect(coreRecord.recovery.command[0]).toBe(nextNode);
      const recoveryPlan = JSON.parse(await readFile(coreRecord.recovery.command[3]!, "utf8")) as Plan;
      expect(recoveryPlan).toMatchObject({ entry: nextEntry, node: nextNode });
      // A crash recovery uses the committed plan, even if the installation changes again.
      await unlink(join(bin, "pi"));
      await symlink(firstEntry, join(bin, "pi"));
      const status = JSON.parse(await hc("server", "status", "--json")) as { holder: { pid: number } };
      process.kill(status.holder.pid, "SIGKILL");
      const recovered = await until(async () => {
        const info = await labels();
        if (info.state !== "live" || info.pid === before.root || !info.labels["herdr.pi"] || !info.labels["herdr.rpc"]) return;
        const child = JSON.parse(info.labels["herdr.pi"]) as { pid: number; session: string };
        const route = JSON.parse(info.labels["herdr.rpc"]) as { pid: number; owner: number; socket: string };
        if (child.pid === settled.child.pid || route.pid !== child.pid || route.owner !== info.pid) return;
        return { child, route };
      }, "recovered Pi after holder loss");
      expect(recovered.child.session).toBe(before.child.session);
      const argv = JSON.parse(await readFile(join(dir, `argv-${recovered.child.pid}.json`), "utf8")) as string[];
      expect(argv.slice(0, 2)).toEqual([nextNode, nextEntry]);
      expect(await readPlan(agent, before.child.session)).toMatchObject({ entry: nextEntry, node: nextNode, cwd: target });
      client = await composer(recovered.route.socket);
      await client.request("prompt", { message: "INSTALLED_RECOVERY_PROBE" });
      await until(async () => (await readFile(settled.plan.sessionFile, "utf8")).includes("INSTALLED_RECOVERY_PROBE") ? true : undefined,
        "recovered Pi continuing its session");
      return;
    }
    const entries = settled.text.trim().split("\n").map(line => JSON.parse(line) as { type?: string; details?: { brokerOperationId?: string } });
    expect(entries.filter(entry => entry.type === "custom_message" && entry.details?.brokerOperationId === operation.record.id)).toHaveLength(1);
    if (mode === "target-fails" || mode === "target-abort" || mode === "missing-arrival" || mode === "installed-broken") {
      expect(settled.plan.cwd).toBe(source);
      expect(settled.plan.terminal).toBe(originalPlan.terminal);
      expect(settled.route.owner).toBe(before.root);
      expect(settled.route.pid).toBe(settled.child.pid);
      expect(settled.record.error).toBeTruthy();
      if (mode === "installed-broken") {
        expect(settled.plan.entry).toBe(firstEntry);
        const argv = JSON.parse(await readFile(join(dir, `argv-${settled.child.pid}.json`), "utf8")) as string[];
        expect(argv[1]).toBe(firstEntry);
      }
      if (mode === "target-abort") {
        expect(settled.record.error).toMatch(/Authentication is unavailable for teleport-fixture\/thinking/);
        const destination = await readFile(settled.record.target.session, "utf8");
        expect(destination).not.toContain('"customType":"pi-agent-teleport-continuation"');
        expect(destination).not.toContain('"customType":"pi-agent-teleport-failure"');
        expect(destination).not.toContain("Synthetic continuation completed.");
      }
      if (mode === "missing-arrival") {
        expect(settled.record.error).toMatch(/did not complete within 60 seconds/);
        const destination = await readFile(settled.record.target.session, "utf8");
        expect(destination).not.toContain('"customType":"pi-agent-teleport-continuation"');
        expect(destination).not.toContain('"customType":"pi-agent-teleport-failure"');
        expect(destination).not.toContain("Synthetic continuation completed.");
      }
      if (mode === "target-abort" || mode === "missing-arrival") {
        const lifecycle = (await readFile(join(dir, "teleport-lifecycle.jsonl"), "utf8")).trim().split("\n")
          .map(line => JSON.parse(line) as { event: string; pid: number; code?: number });
        const targetExit = lifecycle.findIndex(entry => entry.event === "target-exit" && entry.code === 0);
        const sourceStart = lifecycle.findIndex(entry => entry.event === "source-start" && entry.pid === settled.child.pid);
        expect(targetExit).toBeGreaterThanOrEqual(0);
        expect(sourceStart).toBeGreaterThan(targetExit);
        expect(() => process.kill(lifecycle[targetExit]!.pid, 0)).toThrow();
        const writers: number[] = [];
        for (const name of await readdir("/proc")) {
          if (!/^\d+$/.test(name)) continue;
          try {
            const [args, environment] = await Promise.all([
              readFile(`/proc/${name}/cmdline`, "utf8"), readFile(`/proc/${name}/environ`, "utf8"),
            ]);
            if (environment.split("\0").includes(`PI_CODING_AGENT_DIR=${agent}`) &&
                args.includes("--session\0") &&
                (args.includes(settled.record.source.session) || args.includes(settled.record.target.session))) writers.push(Number(name));
          } catch (error) {
            if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          }
        }
        expect(writers).toEqual([settled.child.pid]);
      }
      return;
    }
    expect(settled.plan.cwd).toBe(target);
    client = await composer(settled.route.socket);
    await client.request("prompt", { message: "TELEPORT_BACK" });
    const back = await until(async () => {
      const plan = await readPlan(agent, before.child.session);
      if (!plan?.teleport || plan.teleport === operation.path) return;
      const record = JSON.parse(await readFile(plan.teleport, "utf8")) as Operation;
      if (record.state !== "committed" || record.target.cwd !== source || plan.cwd !== source) return;
      const text = await readFile(plan.sessionFile, "utf8");
      if (!text.includes(record.id) || !text.includes("Synthetic continuation completed.")) return;
      return { plan, record, text };
    }, "return Teleport and continuation");
    expect(back.plan.sessionId).toBe(before.child.session);
    expect(back.plan.model).toBe("teleport-fixture/thinking");
    expect(back.plan.thinking).toBe("medium");
    const backEntries = back.text.trim().split("\n").map(line => JSON.parse(line) as { type?: string; details?: { brokerOperationId?: string } });
    expect(backEntries.filter(entry => entry.type === "custom_message" && entry.details?.brokerOperationId === back.record.id)).toHaveLength(1);
  } catch (error) {
    const evidence = process.env.LPT2818_TELEPORT_EVIDENCE;
    if (evidence) {
      const output = join(evidence, mode);
      await mkdir(output, { recursive: true });
      await writeFile(join(output, "error.txt"), error instanceof Error ? error.stack ?? error.message : String(error));
      if (started) {
        await hc("get", "teleport-fixture", "--json").then(value => writeFile(join(output, "terminal.json"), value)).catch(() => {});
        await hc("read", "teleport-fixture").then(value => writeFile(join(output, "terminal.txt"), value)).catch(() => {});
      }
      await cp(join(agent, "herdr-orchestration"), join(output, "agent-orchestration"), { recursive: true }).catch(() => {});
      await cp(join(agent, "sessions"), join(output, "sessions"), { recursive: true }).catch(() => {});
      await cp(join(agent, "teleport"), join(output, "teleport"), { recursive: true }).catch(() => {});
      await cp(state, join(output, "state"), { recursive: true }).catch(() => {});
    }
    throw error;
  } finally {
    client?.close();
    if (started) {
      await hc("kill", "teleport-fixture").catch(() => {});
      await hc("server", "stop").catch(() => {});
    }
    const watchdogs = new Set<number>(watchdogPid ? [watchdogPid] : []);
    if (runtimeDirectory) {
      for (const name of await readdir(runtimeDirectory).catch(() => [] as string[])) {
        if (!name.endsWith(".lock.owner")) continue;
        try { watchdogs.add((JSON.parse(await readFile(join(runtimeDirectory, name), "utf8")) as { pid: number }).pid); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
    }
    for (const pid of watchdogs) {
      try { process.kill(pid, "SIGTERM"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      await until(async () => {
        try { const stat = await readFile(`/proc/${pid}/stat`, "utf8");
          return /^[ZX]$/.test(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[0]!) ? true : undefined;
        } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
      }, "broker watchdog shutdown");
    }
    if (runtimeDirectory) await rm(runtimeDirectory, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const unavailable = !core || !paste || !orchestration || !teleport || process.platform !== "linux";
const recoveryUnavailable = !core || !paste || !orchestration || process.platform !== "linux";
test.skipIf(unavailable)("real Core and Pi restart onto the currently installed Pi and recover it", async () => {
  await exercise("installed-update");
}, 180_000);
test.skipIf(unavailable)("real Core and Pi return to the source if the newly installed Pi cannot start", async () => {
  await exercise("installed-broken");
}, 180_000);
test.skipIf(recoveryUnavailable)("real Core and Pi recover when initial registration is persisted but acknowledgement is lost", async () => {
  await exercise("initial-ack-lost");
}, 180_000);
test.skipIf(recoveryUnavailable)("real Core and Pi retry a transient registration rejection without replacing Pi", async () => {
  await exercise("registration-rejected");
}, 180_000);
test.skipIf(recoveryUnavailable)("real Core and Pi reattach the same writable session after a deploy broker restart", async () => {
  await exercise("deploy-restart");
}, 180_000);
test.skipIf(unavailable)("real Core and Pi preserve selection and continue exactly once across shared-broker local round trip", async () => {
  await exercise("roundtrip");
}, 180_000);
test.skipIf(unavailable)("real Core and Pi restore the source after a target arrival fails", async () => {
  await exercise("target-fails");
}, 180_000);
test.skipIf(unavailable)("real Core and Pi restore and continue the source when destination validation aborts", async () => {
  await exercise("target-abort");
}, 180_000);
test.skipIf(unavailable)("real Core and Pi restore the source after a missing arrival times out", async () => {
  await exercise("missing-arrival");
}, 180_000);
test.skipIf(unavailable)("lost retirement acknowledgement never starts another Pi writer", async () => {
  await exercise("lost-retirement");
}, 180_000);
