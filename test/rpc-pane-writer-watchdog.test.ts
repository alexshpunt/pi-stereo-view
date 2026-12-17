import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { stagedSupervisorSource } from "../src/rpc-pane-runtime.ts";

// Advance the supervisor's 60-second waits without slowing the test or changing the worker's timers.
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

async function request(path: string, owner: number, op = "return-tui") {
  const socket = connect(path);
  const lines = createInterface({ input: socket });
  try {
    await once(socket, "connect");
    socket.write(JSON.stringify({ op, owner, session: "session" }) + "\n");
    const result = await lines[Symbol.asyncIterator]().next();
    if (result.done) throw new Error("Supervisor closed the escape socket without a response");
    return JSON.parse(result.value);
  } finally {
    lines.close();
    socket.destroy();
  }
}

async function withSupervisor(phase: "writer" | "label" | "ready", check: (fixture: {
  root: ChildProcess; child: number; escape: string; tick(): Promise<void>; next(): Promise<string>;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "stereo-supervisor-limit-"));
  let root: ChildProcess | undefined;
  let child: number | undefined;
  try {
    const broker = join(dir, "broker.mjs");
    await writeFile(broker, `
export function serveStagedPane(_file, _view, directory, port) {
  port.postMessage({ type: "startup-phase", phase: 1, label: "opening the test writer", writer: true });
  if (${JSON.stringify(phase)} === "label") port.postMessage({ type: "label-wait", waiting: true });
  if (${JSON.stringify(phase)} === "ready") port.postMessage({ type: "ready" });
  port.on("message", message => {
    if (message.type === "pi-spawned") process.stdout.write(JSON.stringify({ child: message.pid, escape: directory + "/e" }) + "\\n");
  });
  port.postMessage({ type: "pi-launch", program: process.execPath, args: ["-e", "process.stdin.resume(); setInterval(() => {}, 1000)"], env: process.env });
}
`);
    const tui = join(dir, "tui.mjs");
    await writeFile(tui, 'process.stdout.write(JSON.stringify({ returned: true, reason: process.env.PI_HERDR_PANE_ERROR }) + "\\n");');
    const planFile = join(dir, "plan.json");
    const plan = { version: 2, cwd: dir, lock: join(dir, "lock"), entry: tui, sessionFile: join(dir, "session"),
      args: [], hc: "/usr/bin/true", terminal: "isolated" };
    await writeFile(planFile, JSON.stringify(plan), { mode: 0o600 });
    root = spawn(process.execPath, ["--input-type=module", "--eval", fakeClock + stagedSupervisorSource(), "--", JSON.stringify({
      ...plan, runtime: pathToFileURL(broker).href, file: planFile, view: "tui", fence: "", sessionId: "session",
    })], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    root.stderr!.on("data", chunk => { stderr += String(chunk); });
    const lines = createInterface({ input: root.stdout! })[Symbol.asyncIterator]();
    const next = async () => {
      const line = await lines.next();
      if (line.done) throw new Error(`Supervisor exited before the expected event: ${stderr}`);
      return line.value;
    };
    const record = JSON.parse(await next()) as { child: number; escape: string };
    child = record.child;
    const tick = async () => {
      root!.kill("SIGUSR1");
      expect(await next()).toBe("CLOCK");
    };
    await check({ root, child, escape: record.escape, tick, next });
  } finally {
    if (root && root.exitCode === null && root.signalCode === null) {
      const exited = once(root, "exit");
      root.kill("SIGTERM");
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

test.each(["writer", "label"] as const)("%s wait remains open beyond the old startup limit", async phase => {
  await withSupervisor(phase, async ({ root, child, escape, tick, next }) => {
    await tick();
    await tick();
    await tick();
    expect(() => process.kill(child, 0)).not.toThrow();
    expect(await request(escape, root.pid!)).toEqual({ outcome: "switching" });
    expect(await request(escape, root.pid!)).toEqual({ outcome: "switching" });
    expect(JSON.parse(await next()).returned).toBe(true);
  });
}, 15_000);

test("a second explicit close kills a Pi that outlives the old shutdown grace period", async () => {
  await withSupervisor("ready", async ({ root, child, escape, tick, next }) => {
    expect(await request(escape, root.pid!)).toEqual({ outcome: "switching" });
    await tick();
    await tick();
    expect(() => process.kill(child, 0)).not.toThrow();
    expect(await request(escape, root.pid!)).toEqual({ outcome: "switching" });
    expect(JSON.parse(await next()).returned).toBe(true);
  });
}, 15_000);
test("a non-forcing loading return cannot kill a Pi while another close is in progress", async () => {
  await withSupervisor("ready", async ({ root, child, escape, next }) => {
    expect(await request(escape, root.pid!, "return-tui-if-open")).toEqual({ outcome: "switching" });
    expect(await request(escape, root.pid!, "return-tui-if-open")).toEqual({ outcome: "busy" });
    expect(() => process.kill(child, 0)).not.toThrow();
    // The existing explicit force operation remains available.
    expect(await request(escape, root.pid!)).toEqual({ outcome: "switching" });
    expect(JSON.parse(await next()).returned).toBe(true);
  });
}, 15_000);

test("a close kills an unresponsive Pi when the shared limit expires", async () => {
  await withSupervisor("ready", async ({ root, child, escape, tick, next }) => {
    expect(await request(escape, root.pid!)).toEqual({ outcome: "switching" });
    await tick();
    await tick();
    expect(() => process.kill(child, 0)).not.toThrow();
    await tick();
    expect(JSON.parse(await next()).returned).toBe(true);
  });
}, 15_000);
