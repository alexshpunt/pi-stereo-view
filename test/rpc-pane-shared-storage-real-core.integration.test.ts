import { once } from "node:events";
import { readFileSync } from "node:fs";
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import {
  archiveExtension, connectRoute, coreBinary, diagnosticLines, hooksExtension, modelExtension,
  orchestrationExtension, pasteExtension, realCoreAvailable, sessionFileById, startRealCore, until,
  type RealCore,
} from "./real-core-support.ts";

const available = realCoreAvailable(coreBinary, pasteExtension, orchestrationExtension);
let current: RealCore | undefined;
let counter = 0;

afterEach(async () => {
  await current?.cleanup();
  current = undefined;
});

async function request(path: string, value: object): Promise<unknown> {
  const socket = createConnection(path);
  const lines = createInterface({ input: socket });
  try {
    await once(socket, "connect");
    socket.write(JSON.stringify(value) + "\n");
    const response = await lines[Symbol.asyncIterator]().next();
    if (response.done) throw new Error("The pane control socket closed without a response");
    return JSON.parse(response.value);
  } finally { lines.close(); socket.destroy(); }
}

async function readOptional(path: string): Promise<string | undefined> {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function setup(env: Record<string, string> = {}) {
  current = await startRealCore({ prefix: "storage", shared: true,
    env: { HERDR_HEADLESS: "1", PI_STEREO_SHARED_SPOOL_BYTES: String(1024 * 1024), ...env } });
  await current.start();
  return current;
}

async function launch(app: RealCore) {
  const name = `storage-${++counter}`;
  await app.run(name, [process.execPath, app.runtime(), "launch", "-ne", "-ns", "-np",
    "-e", archiveExtension, "-e", modelExtension, "-e", pasteExtension!, "-e", orchestrationExtension!, "-e", hooksExtension,
    "--no-tools", "--provider", "offline", "--model", "fixture", "--thinking", "off"]);
  return name;
}

async function waitSpool(app: RealCore): Promise<string> {
  const recovery = join(app.agent, "herdr-orchestration", "pane-recovery");
  return await until(async () => {
    for (const live of await readdir(recovery).catch(() => [] as string[])) {
      if (!live.startsWith("live-")) continue;
      for (const name of await readdir(join(recovery, live)).catch(() => [] as string[])) {
        if (name.startsWith("spool-")) return join(recovery, live, name);
      }
    }
    return undefined;
  }, "shared spool directory");
}

/** Fault-inject the first spool record write once in the actual shared worker; all other I/O is real. */
const diskHook = `
const fs = require('node:fs');
if (require('node:worker_threads').threadId !== 0) {
  const original = fs.writeFileSync;
  let faulted = false;
  let retried = false;
  fs.writeFileSync = function (fd, bytes, ...rest) {
    let target = '';
    if (typeof fd === 'number') { try { target = fs.readlinkSync('/proc/self/fd/' + fd); } catch {} }
    if (target.includes('/spool-')) {
      if (!faulted) {
        faulted = true;
        fs.writeSync(fd, Buffer.from(bytes).subarray(0, 3));
        fs.appendFileSync(process.env.TEST_SPACE_EVENTS, 'full\\n');
        throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
      }
      if (!retried) {
        retried = true;
        fs.writeFileSync(process.env.TEST_RETRIED_RECORD, bytes);
        fs.appendFileSync(process.env.TEST_SPACE_EVENTS, 'retry\\n');
      }
    }
    return original.call(this, fd, bytes, ...rest);
  };
  require('node:module').syncBuiltinESMExports();
}
`;

describe.skipIf(!available)("shared pane storage on real Core and Pi", () => {
  it("retries a disk-full spool write in the same headless real Pi process", async () => {
    const app = await startRealCore({ prefix: "storage", shared: true,
      env: { HERDR_HEADLESS: "1", PI_STEREO_SHARED_SPOOL_BYTES: String(1024 * 1024) } });
    current = app;
    const events = join(app.dir, "space-events");
    const retriedRecord = join(app.dir, "retried-record");
    const hook = join(app.dir, "disk-hook.cjs");
    await writeFile(hook, diskHook, { mode: 0o600 });
    Object.assign(app.env, {
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require=${JSON.stringify(hook)}`.trim(),
      TEST_SPACE_EVENTS: events, TEST_RETRIED_RECORD: retriedRecord,
    });
    await app.start();
    const name = await launch(app);
    const { pi } = await app.waitPi(name);
    expect(pi.pid).toBeGreaterThan(0);
    const spool = await waitSpool(app);
    const paused = await until(async () => {
      const record = await app.get(name);
      return record?.labels["herdr.rpc.wait"]?.includes("spool disk is full") ? record : undefined;
    }, "disk-full wait label", 30_000);
    expect(paused.state).toBe("live");
    await until(async () => await readOptional(events) === "full\n" ? true : undefined, "ENOSPC fault event");
    // The incomplete record was unlinked before the pane reported the storage wait.
    expect(await readdir(spool)).toEqual([]);
    expect(() => process.kill(pi.pid, 0)).not.toThrow();

    await until(async () => await readOptional(events) === "full\nretry\n" ? true : undefined, "ENOSPC retry", 20_000);
    const record = await readFile(retriedRecord, "utf8");
    expect(record.endsWith("\n")).toBe(true);
    expect(JSON.parse(record)).toMatchObject({ type: expect.any(String) });

    const { record: ready, route } = await app.waitRoute(name);
    await app.waitTerminal(name, value => !value.labels["herdr.rpc.wait"], "headless pane ready");
    expect((JSON.parse(ready.labels["herdr.pi"]!) as { pid: number }).pid).toBe(pi.pid);
    const session = sessionFileById(app.agent, route.session);
    expect(session).toBeDefined();
    const client = await connectRoute(route.socket);
    try { await client.request("prompt", { message: "ENOSPC_RETRY_PROBE" }); }
    finally { client.close(); }
    await until(() => readFileSync(session!, "utf8").includes("Synthetic response to ENOSPC_RETRY_PROBE") ? true : undefined,
      "real Pi turn after retry", 30_000);
    expect(() => process.kill(pi.pid, 0)).not.toThrow();
    expect((JSON.parse((await app.get(name))!.labels["herdr.pi"]!) as { pid: number }).pid).toBe(pi.pid);
    const log = diagnosticLines(app.agent, ready.address);
    expect(log.some(line => line.source === "shared-spool" && line.message.includes("spool disk is full"))).toBe(true);
    expect(log.some(line => line.source === "shared-spool" && line.message.includes("Headless storage recovered."))).toBe(true);
  }, 90_000);

  it("a spool I/O failure leaves the headless real Pi child alive and refuses unsafe resumption", async () => {
    const app = await setup();
    const name = await launch(app);
    const { route } = await app.waitRoute(name);
    const ready = await app.waitTerminal(name, record => !record.labels["herdr.rpc.wait"], "headless pane ready");
    const previous = ready.labels["herdr.rpc.wait"] ?? "";
    const childPid = (JSON.parse(ready.labels["herdr.pi"]!) as { pid: number }).pid;
    const spool = await waitSpool(app);
    await rename(spool, spool + "-unavailable");
    const client = await connectRoute(route.socket);
    try {
      client.send({ op: "prompt", rq: 1, message: "SPOOL_RENAME_PROBE" });
      const paused = await app.waitTerminal(name, record => {
        const wait = record.labels["herdr.rpc.wait"] ?? "";
        return wait !== "" && wait !== previous;
      }, "spool failure wait label", 30_000);
      expect(paused.state).toBe("live");
      expect((JSON.parse(paused.labels["herdr.pi"]!) as { pid: number }).pid).toBe(childPid);
      expect(() => process.kill(childPid, 0)).not.toThrow();
      const reply = await request(join(dirname(route.socket), "e"),
        { op: "increase-spool-quota", owner: ready.pid, session: route.session, bytes: 2048 });
      expect(reply).toMatchObject({ outcome: "error" });
      expect(() => process.kill(childPid, 0)).not.toThrow();
    } finally { client.close(); }
  }, 90_000);
});
