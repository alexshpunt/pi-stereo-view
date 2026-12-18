import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import {
  archiveExtension, connectRoute, coreBinary, diagnosticLines, hooksExtension, modelExtension,
  orchestrationExtension, pasteExtension, realCoreAvailable, recordedArgv, sessionFileById, startRealCore, until,
  type PiLabel, type RealCore, type Route,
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

const PROMPT_PREFIX = "QUOTA_RESUME_LPT2793";
const PROMPT_SUFFIX = "END_QUOTA_RESUME_LPT2793";
const QUOTA_PAUSE_BYTES = 256 * 1024;
const QUOTA_RESUMED_BYTES = 4 * 1024 * 1024;

function processStart(pid: number): string {
  const content = readFileSync(`/proc/${pid}/stat`, "utf8");
  const end = content.lastIndexOf(")");
  const fields = content.slice(end + 2).trim().split(/\s+/);
  if (end < 0 || !/^\d+$/.test(fields[19] ?? "")) throw new Error("Invalid process identity");
  return fields[19]!;
}

function completeLines(text: string): string[] {
  const end = text.lastIndexOf("\n");
  return end < 0 ? [] : text.slice(0, end).split("\n").filter(Boolean);
}

type SessionEntry = { type?: string; message?: { role?: string; content?: unknown } };

function sessionEntries(text: string): SessionEntry[] {
  return completeLines(text).map(line => JSON.parse(line) as SessionEntry);
}

function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(block => block && typeof block === "object" && (block as { type?: unknown }).type === "text" &&
    typeof (block as { text?: unknown }).text === "string" ? (block as { text: string }).text : "").join("");
}

function readObserver(agentDir: string): Array<{ text?: string; source?: string; streamingBehavior?: string }> {
  const path = join(agentDir, "pane-input-observer.jsonl");
  if (!existsSync(path)) return [];
  return completeLines(readFileSync(path, "utf8")).map(line => JSON.parse(line) as { text?: string; source?: string });
}

async function readSpoolRecords(spool: string): Promise<Array<{ sequence: number; record: Record<string, unknown> }>> {
  const names = (await readdir(spool)).filter(name => /^[1-9]\d*$/.test(name)).sort((a, b) => Number(a) - Number(b));
  const records: Array<{ sequence: number; record: Record<string, unknown> }> = [];
  for (const name of names) {
    let text: string;
    try { text = await readFile(join(spool, name), "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    records.push({ sequence: Number(name), record: JSON.parse(text) as Record<string, unknown> });
  }
  return records;
}

function routeRows(packets: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const packet of packets) {
    if (packet.type === "ready" && typeof packet.count === "number" && rows.length > packet.count) rows.length = packet.count;
    if (packet.type !== "rows" || typeof packet.at !== "number" || !Array.isArray(packet.rows)) continue;
    const at = packet.at as number;
    (packet.rows as Array<Record<string, unknown>>).forEach((row, index) => { rows[at + index] = row; });
  }
  return rows.filter(row => row !== undefined);
}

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

  it("pauses a real headless turn on the spool quota after prompt admission and resumes the same turn after a live quota increase", async () => {
    const app = await startRealCore({ prefix: "storage", shared: true,
      env: { HERDR_HEADLESS: "1", PI_STEREO_SHARED_SPOOL_BYTES: String(QUOTA_PAUSE_BYTES), PANE_TEST_OBSERVE: "1" } });
    current = app;
    await app.start();
    const name = await launch(app);
    const { route } = await app.waitRoute(name);
    const client = await connectRoute(route.socket);
    let clientOpen = true;
    try {
      const initial = await app.waitTerminal(name, record => record.state === "live" &&
        record.pid === route.owner && !record.labels["herdr.rpc.wait"] && !!record.labels["herdr.pi"],
        "headless real Pi ready");
      const initialPi = JSON.parse(initial.labels["herdr.pi"]!) as PiLabel;
      expect(initial.labels["herdr.rpc.wait"] ?? "").toBe("");
      expect(route).toMatchObject({ owner: initial.pid, session: initialPi.session });
      expect(initialPi).toMatchObject({ pid: route.pid, session: route.session, rpcOwner: initial.pid, inspect: 1 });
      const session = sessionFileById(app.agent, route.session);
      expect(session).toBeDefined();

      const attachmentBefore = await until(() => {
        const lines = diagnosticLines(app.agent, initial.address).filter(line => line.source === "shared-attachment");
        return lines.some(line => String(line.message).includes("initial-begun")) ? lines : undefined;
      }, "initial shared attachment fence", 10_000);
      expect(attachmentBefore.some(line => String(line.message).includes("initial-registered"))).toBe(true);
      const supervisorStart = processStart(initial.pid);
      const piStart = processStart(route.pid);
      const piArgv = recordedArgv(app.agent, route.pid);
      expect(() => process.kill(initial.pid, 0)).not.toThrow();
      expect(() => process.kill(route.pid, 0)).not.toThrow();

      const spool = await waitSpool(app);
      await until(async () => (await readdir(spool)).length === 0 ? true : undefined, "startup spool release", 20_000);
      expect(readObserver(app.agent)).toEqual([]);

      const prompt = `${PROMPT_PREFIX} ${"x".repeat(99_900)} ${PROMPT_SUFFIX}`;
      const promptStartedAt = Date.now();
      const promptResponse = await client.request("prompt", { message: prompt }, 30_000);
      const promptResponseAt = new Date().toISOString();
      expect(promptResponse).toEqual({ ok: true });
      const afterPromptObserver = readObserver(app.agent);
      expect(afterPromptObserver).toHaveLength(1);
      expect(afterPromptObserver[0]).toMatchObject({ text: prompt, source: "rpc" });

      const paused = await app.waitTerminal(name, record =>
        record.state === "live" && (record.labels["herdr.rpc.wait"] ?? "").includes("spool quota is full"),
      "quota-paused headless turn", 30_000);
      const pauseAt = new Date().toISOString();
      expect(paused.labels["herdr.rpc.wait"]).toContain("spool quota is full");
      expect(paused.pid).toBe(initial.pid);
      expect(JSON.parse(paused.labels["herdr.rpc"]!) as Route).toEqual(route);
      expect(JSON.parse(paused.labels["herdr.pi"]!) as PiLabel).toMatchObject(
        { pid: route.pid, session: route.session, rpcOwner: initial.pid, inspect: 1 });
      expect(processStart(paused.pid)).toBe(supervisorStart);
      expect(processStart(route.pid)).toBe(piStart);
      expect(recordedArgv(app.agent, route.pid)).toEqual(piArgv);
      expect(() => process.kill(route.pid, 0)).not.toThrow();

      const pauseEntries = sessionEntries(await readFile(session!, "utf8"));
      const pauseUsers = pauseEntries.filter(entry => entry.type === "message" && entry.message?.role === "user");
      expect(pauseUsers).toHaveLength(1);
      expect(messageText(pauseUsers[0]!.message)).toBe(prompt);

      const pauseRecords = await readSpoolRecords(spool);
      const pauseTypes = pauseRecords.map(item => String(item.record.type));
      expect(pauseRecords.some(item => item.record.type === "agent_start")).toBe(true);
      const userStarts = pauseRecords.filter(item => item.record.type === "message_start" &&
        (item.record.message as { role?: unknown } | undefined)?.role === "user");
      const userEnds = pauseRecords.filter(item => item.record.type === "message_end" &&
        (item.record.message as { role?: unknown } | undefined)?.role === "user");
      expect(userStarts).toHaveLength(1);
      expect(userEnds).toHaveLength(1);
      expect(messageText(userStarts[0]!.record.message)).toBe(prompt);
      expect(messageText(userEnds[0]!.record.message)).toBe(prompt);
      expect(pauseTypes).not.toContain("agent_end");
      expect(pauseRecords.some(item => item.record.type === "message_end" &&
        (item.record.message as { role?: unknown } | undefined)?.role === "assistant")).toBe(false);

      const pauseDiagnostics = diagnosticLines(app.agent, initial.address);
      expect(pauseDiagnostics).toContainEqual(expect.objectContaining({ source: "shared-spool",
        message: "Pi output is paused because its spool quota is full; increase the quota to resume." }));
      expect(pauseDiagnostics.filter(line => line.source === "shared-attachment")).toEqual(attachmentBefore);
      console.log("LPT2793_QUOTA_RECEIPT " + JSON.stringify({
        event: "quota-pause", at: pauseAt, elapsedMs: Date.now() - promptStartedAt,
        prompt: { bytes: Buffer.byteLength(prompt), marker: PROMPT_PREFIX, responseAt: promptResponseAt,
          inputHookRecords: afterPromptObserver.length, sessionUserRecords: pauseUsers.length },
        route: { owner: route.owner, pid: route.pid, session: route.session, socket: route.socket },
        waitLabel: paused.labels["herdr.rpc.wait"],
        spool: { acceptedRecords: pauseRecords.length, types: pauseTypes },
        process: { supervisorPid: paused.pid, piPid: route.pid, supervisorStart, piStart },
      }));

      const increaseStartedAt = Date.now();
      const increaseReply = await request(join(dirname(route.socket), "e"),
        { op: "increase-spool-quota", owner: paused.pid, session: route.session, bytes: QUOTA_RESUMED_BYTES });
      expect(increaseReply).toEqual({ outcome: "ok" });
      const increaseReplyAt = new Date().toISOString();
      const resumed = await app.waitTerminal(name, record => record.state === "live" &&
        (record.labels["herdr.rpc.wait"] ?? "") === "", "resumed storage wait", 30_000);

      const completed = await until(() => {
        const rows = routeRows(client.packets);
        const users = rows.filter(row => row.kind === "user" && typeof row.text === "string" && row.text.includes(PROMPT_PREFIX));
        const assistants = rows.filter(row => row.kind === "assistant" && typeof row.text === "string" && row.text.includes(PROMPT_PREFIX));
        if (users.length !== 1 || assistants.length !== 1 || assistants[0]!.saved !== true || assistants[0]!.streaming) return undefined;
        const lastReady = [...client.packets].reverse().find(packet => packet.type === "ready");
        if (!lastReady || lastReady.busy !== false || lastReady.failure) return undefined;
        const userAt = rows.indexOf(users[0]!);
        const assistantAt = rows.indexOf(assistants[0]!);
        return userAt >= 0 && assistantAt > userAt ? { rows, users, assistants, lastReady, userAt, assistantAt } : undefined;
      }, "ordered live completion through the same route", 30_000);
      expect(completed.users[0]!.text).toMatch(/^QUOTA_RESUME_LPT2793 /);
      expect(completed.assistants[0]!.text).toMatch(/^Synthetic response to QUOTA_RESUME_LPT2793 /);
      expect(completed.rows.filter(row => typeof row.text === "string" && row.text.includes(PROMPT_PREFIX))).toHaveLength(2);

      const finalEntries = sessionEntries(await readFile(session!, "utf8"));
      const finalUsers = finalEntries.filter(entry => entry.type === "message" && entry.message?.role === "user");
      const finalAssistants = finalEntries.filter(entry => entry.type === "message" && entry.message?.role === "assistant");
      expect(finalUsers).toHaveLength(1);
      expect(finalAssistants).toHaveLength(1);
      expect(messageText(finalUsers[0]!.message)).toBe(prompt);
      expect(messageText(finalAssistants[0]!.message)).toBe(`Synthetic response to ${prompt}`);
      expect(finalEntries.indexOf(finalUsers[0]!)).toBeLessThan(finalEntries.indexOf(finalAssistants[0]!));
      const finalObserver = readObserver(app.agent);
      expect(finalObserver).toHaveLength(1);
      expect(finalObserver[0]).toMatchObject({ text: prompt, source: "rpc" });

      await until(async () => (await readdir(spool)).length === 0 ? true : undefined, "released quota turn spool", 20_000);
      const finalPane = await app.get(name);
      expect(finalPane).toBeDefined();
      expect(finalPane!.state).toBe("live");
      expect(finalPane!.pid).toBe(initial.pid);
      expect(JSON.parse(finalPane!.labels["herdr.rpc"]!) as Route).toEqual(route);
      expect(JSON.parse(finalPane!.labels["herdr.pi"]!) as PiLabel).toMatchObject(
        { pid: route.pid, session: route.session, rpcOwner: initial.pid, inspect: 1 });
      expect(processStart(finalPane!.pid)).toBe(supervisorStart);
      expect(processStart(route.pid)).toBe(piStart);
      expect(recordedArgv(app.agent, route.pid)).toEqual(piArgv);
      expect(() => process.kill(finalPane!.pid, 0)).not.toThrow();
      expect(() => process.kill(route.pid, 0)).not.toThrow();
      const finalDiagnostics = diagnosticLines(app.agent, initial.address);
      expect(finalDiagnostics).toContainEqual(expect.objectContaining({ source: "shared-spool",
        message: "Headless storage recovered." }));
      expect(finalDiagnostics.filter(line => line.source === "shared-attachment")).toEqual(attachmentBefore);
      expect(resumed.labels["herdr.rpc.wait"] ?? "").toBe("");
      console.log("LPT2793_QUOTA_RECEIPT " + JSON.stringify({
        event: "quota-resumed", at: increaseReplyAt, elapsedMs: Date.now() - increaseStartedAt,
        totalMs: Date.now() - promptStartedAt,
        quota: { requestedBytes: QUOTA_RESUMED_BYTES, outcome: "ok" },
        route: { owner: route.owner, pid: route.pid, session: route.session, socket: route.socket, unchanged: true },
        waitLabelAfter: finalPane!.labels["herdr.rpc.wait"] ?? "",
        process: { supervisorPid: finalPane!.pid, piPid: route.pid, supervisorStart, piStart, unchanged: true },
        rows: { userAt: completed.userAt, assistantAt: completed.assistantAt,
          userSaved: completed.users[0]!.saved, assistantSaved: completed.assistants[0]!.saved,
          assistantStreaming: completed.assistants[0]!.streaming ?? false },
        prompt: { inputHookRecords: finalObserver.length, userMessages: finalUsers.length, assistantMessages: finalAssistants.length },
        spool: { released: true },
        attachmentEventsUnchanged: true,
      }));
      client.close();
      clientOpen = false;
    } finally {
      if (clientOpen) client.close();
    }
  }, 90_000);
});
