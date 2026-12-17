import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { stagedSupervisorSource } from "../src/rpc-pane-runtime.ts";

const runtime = fileURLToPath(new URL("../src/rpc-pane-runtime.ts", import.meta.url));
const session = "storage-test-session";

type ChildInfo = { pid: number; escape: string };

async function until<T>(probe: () => Promise<T | undefined>, root: ChildProcess): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (root.exitCode !== null || root.signalCode !== null) throw new Error("The supervisor exited before the expected state");
    const value = await probe();
    if (value !== undefined) return value;
    await sleep(25);
  }
  throw new Error("Timed out waiting for the storage fixture");
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function request(path: string, value: object): Promise<unknown> {
  const socket = createConnection(path);
  const lines = createInterface({ input: socket });
  try {
    await once(socket, "connect");
    socket.write(JSON.stringify(value) + "\n");
    const response = await lines[Symbol.asyncIterator]().next();
    if (response.done) throw new Error("The supervisor closed its control socket");
    return JSON.parse(response.value);
  } finally { lines.close(); socket.destroy(); }
}

/** A real staged supervisor, shared worker, journal and OS child, without an attached broker.
 * The fixture Pi writes RPC records in response to signals; a separate fake hc records Core labels.
 * Holding the Core label unavailable exercises storage wait during startup, not broker replay. */
async function withPane(quota: number, check: (fixture: {
  root: ChildProcess; info: ChildInfo; spool: string; labels: string; events: string; labelHistory: string;
}) => Promise<void>, diskFullOnce = false): Promise<void> {
  const tempRoot = resolve(".tmp");
  await mkdir(tempRoot, { recursive: true });
  const dir = await mkdtemp(join(tempRoot, "shared-storage-"));
  const infoPath = join(dir, "child.json");
  const labels = join(dir, "labels.json");
  const events = join(dir, "space-events");
  const labelHistory = join(dir, "label-history");
  const diskHook = join(dir, "disk-hook.cjs");
  const isolationHook = join(dir, "isolation-hook.cjs");
  const hc = join(dir, "hc.cjs");
  const entry = join(dir, "fixture-pi.mjs");
  const planFile = join(dir, "plan.json");
  const sessionFile = join(dir, "session.jsonl");
  const agentDir = join(dir, "agent");
  await mkdir(agentDir);
  await writeFile(labels, JSON.stringify({}));
  await writeFile(sessionFile, JSON.stringify({ type: "session", id: session, cwd: dir }) + "\n");
  // A shared pane must remain usable without loading the per-pane broker or its UI hubs.
  await writeFile(isolationHook, `
if (require('node:worker_threads').threadId !== 0) {
  require('node:module').registerHooks({ resolve(specifier, context, nextResolve) {
    if (/\\/(rpc-pane-runtime|terminal-bridge-hub|ask-bridge-hub)\\.ts$/.test(specifier)) {
      throw new Error('Shared stub loaded a broker module: ' + specifier);
    }
    return nextResolve(specifier, context);
  }});
}
`);
  // Fault-inject the OS write once in the actual worker; all other I/O is real.
  await writeFile(diskHook, `
const fs = require('node:fs');
if (require('node:worker_threads').threadId !== 0) {
  const original = fs.writeFileSync;
  let injected = false;
  fs.writeFileSync = function (fd, bytes, ...rest) {
    let target = '';
    if (typeof fd === 'number') { try { target = fs.readlinkSync('/proc/self/fd/' + fd); } catch {} }
    if (target.includes('/spool-')) {
      if (!injected) {
        injected = true;
        fs.writeSync(fd, bytes.subarray(0, 3));
        fs.appendFileSync(process.env.TEST_SPACE_EVENTS, 'full\\n');
        throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
      }
      fs.appendFileSync(process.env.TEST_SPACE_EVENTS, 'retry\\n');
    }
    return original.call(this, fd, bytes, ...rest);
  };
  require('node:module').syncBuiltinESMExports();
}
`);
  await writeFile(hc, `#!${process.execPath}
const fs = require('node:fs');
const [operation, terminal, , ...fields] = process.argv.slice(2);
const path = process.env.TEST_LABELS;
if (operation === 'label') {
  const labels = JSON.parse(fs.readFileSync(path, 'utf8'));
  for (const field of fields) { const i = field.indexOf('='); labels[field.slice(0, i)] = field.slice(i + 1); }
  fs.appendFileSync(process.env.TEST_LABEL_HISTORY, JSON.stringify(labels) + '\\n');
  const next = path + '.' + process.pid;
  fs.writeFileSync(next, JSON.stringify(labels));
  fs.renameSync(next, path);
}
// Do not complete Pi label publication: storage can fill before initial readiness.
console.log(JSON.stringify({ labels: {} }));
`, { mode: 0o700 });
  await writeFile(entry, `
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const socket = process.env.PI_STEREO_PROCESS_SOCKET;
writeFileSync(process.env.TEST_CHILD_INFO, JSON.stringify({ pid: process.pid, escape: join(dirname(socket), 'e') }));
let step = 0;
process.on('SIGUSR1', () => {
  const type = step++ === 0 ? 'message_update' : 'agent_end';
  process.stdout.write(JSON.stringify({ type }) + '\\n');
});
process.stdout.write(JSON.stringify({ type: 'agent_start' }) + '\\n');
setInterval(() => {}, 1000);
`);
  const plan = { version: 2, cwd: dir, lock: join(dir, "lock"), entry, sessionFile, sessionId: session, args: [],
    hc, terminal: "storage-fixture", headless: true, model: "offline/fixture", thinking: "off", leafId: null,
    agentDir, sessionBoundary: { dev: 1, ino: 1, size: 1 }, env: {}, fence: "" };
  await writeFile(planFile, JSON.stringify(plan), { mode: 0o600 });
  const root = spawn(process.execPath, ["--input-type=module", "--eval", stagedSupervisorSource(), "--", JSON.stringify({
    ...plan, runtime: pathToFileURL(runtime).href, file: planFile, view: "headless",
  })], { cwd: dir, env: { ...process.env, HC_TERMINAL_ID: plan.terminal, HC_TERMINAL_SOCKET: join(dir, "unavailable-core"),
    PI_STEREO_SHARED_BROKER: "1", PI_STEREO_SHARED_SPOOL_BYTES: String(quota), TEST_LABELS: labels, TEST_CHILD_INFO: infoPath,
    TEST_SPACE_EVENTS: events, TEST_LABEL_HISTORY: labelHistory,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require=${JSON.stringify(isolationHook)}${diskFullOnce ? ` --require=${JSON.stringify(diskHook)}` : ""}`, },
    stdio: ["ignore", "pipe", "pipe"] });
  root.stdout!.resume();
  let stderr = "";
  root.stderr!.on("data", chunk => { stderr += String(chunk); });
  let info: ChildInfo | undefined;
  try {
    info = await until(() => readJson<ChildInfo>(infoPath), root);
    const spool = await until(async () => {
      const live = (await readdir(dir)).find(name => name.startsWith("live-"));
      if (!live) return undefined;
      const parent = join(dir, live);
      const name = (await readdir(parent)).find(value => value.startsWith("spool-"));
      return name ? join(parent, name) : undefined;
    }, root);
    await until(async () => (await readdir(spool)).includes("1") ? true : undefined, root);
    await check({ root, info, spool, labels, events, labelHistory });
  } catch (error) {
    throw new Error(`Storage fixture failed: ${stderr}`, { cause: error });
  } finally {
    if (root.exitCode === null && root.signalCode === null) {
      const exit = once(root, "exit");
      root.kill("SIGTERM");
      const stopped = await Promise.race([exit.then(() => true), sleep(5000, undefined, { ref: false }).then(() => false)]);
      if (!stopped) { root.kill("SIGKILL"); await exit; }
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function waitLabelChange(path: string, root: ChildProcess, previous: string | undefined) {
  return await until(async () => {
    const labels = await readJson<Record<string, string>>(path);
    const current = labels?.["herdr.rpc.wait"];
    return current && current !== previous ? current : undefined;
  }, root);
}

test.skipIf(process.platform !== "linux")("a quota-paused headless child resumes the same ordered turn after a live quota increase", async () => {
  await withPane(35, async ({ root, info, spool, labels }) => {
    const previous = (await readJson<Record<string, string>>(labels))?.["herdr.rpc.wait"];
    process.kill(info.pid, "SIGUSR1");
    await waitLabelChange(labels, root, previous);
    expect(await readdir(spool)).toEqual(["1"]);
    expect(() => process.kill(info.pid, 0)).not.toThrow();
    const reply = await request(info.escape, { op: "increase-spool-quota", owner: root.pid, session, bytes: 128 });
    expect(reply).toMatchObject({ outcome: "ok" });
    await until(async () => (await readdir(spool)).includes("2") ? true : undefined, root);
    process.kill(info.pid, "SIGUSR1");
    await until(async () => (await readdir(spool)).includes("3") ? true : undefined, root);
    const records = await Promise.all(["1", "2", "3"].map(name => readJson<{ type: string }>(join(spool, name))));
    expect(records.map(record => record?.type)).toEqual(["agent_start", "message_update", "agent_end"]);
    expect(() => process.kill(info.pid, 0)).not.toThrow();
  });
}, 30_000);

test.skipIf(process.platform !== "linux")("a disk-full write is retried in the same headless process after storage returns", async () => {
  await withPane(1024, async ({ root, info, spool, events, labelHistory }) => {
    await until(async () => {
      try { return (await readFile(events, "utf8")).includes("retry\n") ? true : undefined; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    }, root);
    await until(async () => {
      try { return (await readJson<{ type: string }>(join(spool, "1")))?.type === "agent_start" ? true : undefined; }
      catch (error) { if (error instanceof SyntaxError) return undefined; throw error; }
    }, root);
    expect(await readFile(events, "utf8")).toBe("full\nretry\n");
    expect(await readFile(labelHistory, "utf8")).toContain("spool disk is full");
    expect(() => process.kill(info.pid, 0)).not.toThrow();
  }, true);
}, 30_000);

test.skipIf(process.platform !== "linux")("a spool I/O failure leaves the headless child alive and refuses unsafe resumption", async () => {
  await withPane(1024, async ({ root, info, spool, labels }) => {
    const previous = (await readJson<Record<string, string>>(labels))?.["herdr.rpc.wait"];
    await rename(spool, spool + "-unavailable");
    process.kill(info.pid, "SIGUSR1");
    await waitLabelChange(labels, root, previous);
    expect(() => process.kill(info.pid, 0)).not.toThrow();
    const reply = await request(info.escape, { op: "increase-spool-quota", owner: root.pid, session, bytes: 2048 });
    expect(reply).toMatchObject({ outcome: "error" });
    expect(() => process.kill(info.pid, 0)).not.toThrow();
  });
}, 30_000);
