import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { expect, test, vi } from "vitest";
import { stagedSupervisorSource } from "../src/rpc-pane-runtime.ts";

// Move the supervisor's startup clock without changing the worker's timers.
const storageReason = "fixture-storage-wait";
const fakeClock = `
const nativeSetTimeout = globalThis.setTimeout;
const nativeClearTimeout = globalThis.clearTimeout;
let now = 0;
const timers = new Set();
globalThis.setTimeout = (fn, delay, ...args) => {
  if (delay !== 60000) return nativeSetTimeout(fn, delay, ...args);
  const timer = { at: now + delay, fn: () => fn(...args), unref() { return this; }, ref() { return this; } };
  timers.add(timer);
  return timer;
};
globalThis.clearTimeout = timer => { if (!timers.delete(timer)) nativeClearTimeout(timer); };
process.on("SIGUSR1", () => {
  now += 20000;
  for (const timer of [...timers]) if (timer.at <= now && timers.delete(timer)) timer.fn();
  process.stdout.write("CLOCK\\n");
});
`;

async function request(escape: string, value: object) {
  const socket = connect(escape);
  const lines = createInterface({ input: socket });
  try {
    await once(socket, "connect");
    socket.write(JSON.stringify(value) + "\n");
    const result = await lines[Symbol.asyncIterator]().next();
    if (result.done) throw new Error("Pane control socket closed without a response");
    return JSON.parse(result.value);
  } finally {
    lines.close();
    socket.destroy();
  }
}

async function withHeadlessSupervisor(ready: boolean, check: (fixture: {
  root: ChildProcess; child: number; escape: string; tick(): Promise<void>; next(): Promise<string>; waitLabels(): Promise<string[]>;
}) => Promise<void>, storageWait = true, mode: "headless" | "headless-ordinary" | "shared" | "ordinary" = "headless") {
  // Shared spool admission intentionally rejects tmpfs. The checkout filesystem is used instead of /tmp.
  const dir = await mkdtemp(join(process.cwd(), ".stereo-storage-test-"));
  let root: ChildProcess | undefined;
  try {
    const labels = join(dir, "labels.jsonl");
    const hc = join(dir, "hc.mjs");
    await writeFile(hc, `#!/usr/bin/env node\nimport { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(labels)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`, { mode: 0o700 });
    const broker = join(dir, "broker.mjs");
    await writeFile(broker, `
export function serveStagedPane(file, _view, directory, port) { serveSharedPane(file, directory, null, port); }
export function serveSharedPane(_file, directory, _spool, port) {
  port.postMessage({ type: "shared-started" });
  if (${JSON.stringify(storageWait)}) port.postMessage({ type: "storage-wait", reason: ${JSON.stringify(storageReason)} });
  port.postMessage({ type: "startup-phase", phase: 1, label: "starting the test worker", writer: true });
  if (${JSON.stringify(mode === "headless-ordinary")}) port.postMessage({ type: "route-published" });
  if (${JSON.stringify(ready)}) port.postMessage({ type: "ready" });
  port.on("message", message => {
    if (message.type === "pi-spawned") process.stdout.write(JSON.stringify({ child: message.pid, escape: directory + "/e" }) + "\\n");
    if (message.type === "shared-close") port.postMessage({ type: "shared-closed" });
    if (message.type === "shared-quota") {
      if (message.bytes === 102) { process.stdout.write("QUOTA\\n"); return; }
      if (message.bytes === 100) port.postMessage({ type: "storage-resumed" });
      port.postMessage({ type: "shared-quota-result", id: "wrong-id", ok: false });
      port.postMessage({ type: "shared-quota-result", id: message.id, ok: message.bytes !== 101 });
    }
  });
  port.postMessage({ type: "pi-launch", program: process.execPath,
    args: ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); setInterval(() => {}, 1000)"], env: process.env });
}
`);
    const planFile = join(dir, "plan.json");
    const plan = { version: 2, cwd: dir, lock: join(dir, "lock"), entry: broker, sessionFile: join(dir, "session"),
      args: [], hc, terminal: "isolated", headless: mode === "headless" || mode === "headless-ordinary" };
    await writeFile(planFile, JSON.stringify(plan), { mode: 0o600 });
    root = spawn(process.execPath, ["--input-type=module", "--eval", fakeClock + stagedSupervisorSource(), "--", JSON.stringify({
      ...plan, runtime: pathToFileURL(broker).href, sharedRuntime: pathToFileURL(broker).href,
      file: planFile, view: plan.headless ? "headless" : "gui-v2", fence: "", sessionId: "session",
      sharedBroker: mode !== "ordinary" && mode !== "headless-ordinary",
    })], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PI_STEREO_SHARED_BROKER: mode === "ordinary" || mode === "headless-ordinary" ? "0" : "1" } });
    let stderr = "";
    root.stderr!.on("data", chunk => { stderr += String(chunk); });
    const lines = createInterface({ input: root.stdout! })[Symbol.asyncIterator]();
    const next = async () => {
      const line = await lines.next();
      if (line.done) throw new Error(`Supervisor exited before the expected event: ${stderr}`);
      return line.value;
    };
    const record = JSON.parse(await next()) as { child: number; escape: string };
    const tick = async () => {
      root!.kill("SIGUSR1");
      expect(await next()).toBe("CLOCK");
    };
    const waitLabels = async () => {
      const text = await readFile(labels, "utf8").catch(() => "");
      return text.split("\n").filter(Boolean).map(line => JSON.parse(line) as string[])
        .flatMap(args => args.filter(arg => arg.startsWith("herdr.rpc.wait=")));
    };
    await check({ root, child: record.child, escape: record.escape, tick, next, waitLabels });
  } finally {
    if (root && root.exitCode === null && root.signalCode === null) {
      const exited = once(root, "exit");
      root.kill("SIGTERM");
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

test("a ready headless pane surfaces a storage wait and keeps Pi alive past the startup limit", async () => {
  await withHeadlessSupervisor(true, async ({ root, child, escape, tick, waitLabels }) => {
    await vi.waitFor(async () => expect((await waitLabels()).at(-1)).toContain(storageReason));
    await tick();
    await tick();
    await tick();
    expect(() => process.kill(child, 0)).not.toThrow();
    expect(root.exitCode).toBeNull();
    expect(await request(escape, { op: "increase-spool-quota", owner: root.pid, session: "session", bytes: 100 }))
      .toEqual({ outcome: "ok" });
    await vi.waitFor(async () => expect((await waitLabels()).at(-1)).toBe("herdr.rpc.wait="));
    expect(() => process.kill(child, 0)).not.toThrow();
  });
}, 15_000);

test("quota control validates identity and input, and reports a worker rejection", async () => {
  await withHeadlessSupervisor(true, async ({ root, escape }) => {
    const control = { op: "increase-spool-quota", owner: root.pid, session: "session" };
    expect(await request(escape, { ...control, owner: -1, bytes: 100 })).toHaveProperty("error");
    expect(await request(escape, { ...control, session: "other", bytes: 100 })).toHaveProperty("error");
    for (const bytes of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "100"]) {
      expect(await request(escape, { ...control, bytes })).toMatchObject({ outcome: "error" });
    }
    expect(await request(escape, { ...control, bytes: 101 })).toMatchObject({ outcome: "error" });
    expect(await request(escape, { ...control, bytes: 100 })).toEqual({ outcome: "ok" });
  });
}, 15_000);

test("a lost quota acknowledgement reports an unknown outcome rather than success", async () => {
  await withHeadlessSupervisor(true, async ({ root, child, escape, tick, next }) => {
    const result = request(escape, { op: "increase-spool-quota", owner: root.pid, session: "session", bytes: 102 });
    expect(await next()).toBe("QUOTA");
    await tick();
    await tick();
    await tick();
    expect(await result).toMatchObject({ outcome: "unknown" });
    expect(() => process.kill(child, 0)).not.toThrow();
  });
}, 15_000);

test("resuming storage before readiness keeps the headless child alive while the broker is unavailable", async () => {
  await withHeadlessSupervisor(false, async ({ root, child, escape, tick, waitLabels }) => {
    await vi.waitFor(async () => expect((await waitLabels()).at(-1)).toContain(storageReason));
    await tick();
    await tick();
    await tick();
    expect(() => process.kill(child, 0)).not.toThrow();
    expect(await request(escape, { op: "increase-spool-quota", owner: root.pid, session: "session", bytes: 100 }))
      .toEqual({ outcome: "ok" });
    await tick();
    await tick();
    expect(() => process.kill(child, 0)).not.toThrow();
    await tick();
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(() => process.kill(child, 0)).not.toThrow();
    expect(root.exitCode).toBeNull();
  });
}, 15_000);

test("a headless child waits beyond the startup limit when the broker never becomes ready", async () => {
  await withHeadlessSupervisor(false, async ({ root, child, tick }) => {
    await tick();
    await tick();
    await tick();
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(() => process.kill(child, 0)).not.toThrow();
    expect(root.exitCode).toBeNull();
  }, false);
}, 15_000);
test("non-shared headless startup retains its watchdog after route publication", async () => {
  await withHeadlessSupervisor(false, async ({ root, child, tick }) => {
    await tick(); await tick(); await tick();
    await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow());
    expect(root.exitCode !== null || root.signalCode !== null).toBe(true);
  }, false, "headless-ordinary");
}, 15_000);

test.each(["ordinary", "shared"] as const)("a %s GUI startup remains alive beyond the previous deadline", async mode => {
  await withHeadlessSupervisor(false, async ({ root, child, tick }) => {
    await tick();
    await tick();
    await tick();
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(() => process.kill(child, 0)).not.toThrow();
    expect(root.exitCode).toBeNull();
  }, false, mode);
}, 15_000);
