import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const exec = promisify(execFile);
const core = process.env.HERDR_TEST_CORE;
const root = resolve(".");
const supervisorModule = join(root, "src/rpc-pane-runtime.ts");
type Descriptor = { version: number; plan: string; owner: number; session: string; escape: string; attempt: string };

type TerminalRecord = { address: string; pid: number; state: string; labels: Record<string, string> };

async function until<T>(probe: () => Promise<T | undefined>, description: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  let cause: unknown;
  while (Date.now() < deadline) {
    try { const result = await probe(); if (result !== undefined) return result; } catch (error) { cause = error; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${description}`, { cause });
}

async function request(path: string, value: object): Promise<unknown> {
  const socket = createConnection(path);
  socket.setEncoding("utf8");
  return await new Promise((resolve, reject) => {
    let data = "";
    socket.setTimeout(3000, () => socket.destroy(new Error("No supervisor reply")));
    socket.on("error", reject);
    socket.on("connect", () => socket.write(JSON.stringify(value) + "\n"));
    socket.on("data", part => { data += part; });
    socket.on("end", () => { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } });
  }).finally(() => socket.destroy());
}

test.skipIf(process.platform !== "linux" || !core).each(["normal", "headless", "unarmed", "core-unavailable"] as const)(
  "startup discovery and cancellation respect the %s pane contract", async mode => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "stereo-startup-contract-")));
  const work = join(dir, "work"), run = join(dir, "run"), config = join(dir, "config"), state = join(dir, "state");
  const env = { PATH: process.env.PATH, USER: process.env.USER, LOGNAME: process.env.LOGNAME, LANG: "C.UTF-8", TERM: "xterm-256color",
    HOME: dir, HC_SOCKET: join(run, "core.sock"), HC_SESSION: `startup-contract-${process.pid}`,
    XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: run };
  const hc = async (...args: string[]) => (await exec(core!, args, { cwd: work, env })).stdout;
  const terminal = async () => JSON.parse(await hc("get", "startup-contract", "--json")) as TerminalRecord;
  let started = false;
  try {
    for (const path of [work, run, join(config, "herdr-core"), state]) await mkdir(path, { recursive: true });
    await writeFile(join(config, "herdr-core/config.toml"), "sleep_after = 0\nnotes = false\n");
    const planId = randomUUID(), session = randomUUID();
    const broker = join(dir, "broker.mjs"), tui = join(dir, "tui.mjs"), wrapper = join(dir, "wrapper.mjs");
    const planInfo = join(dir, "plan-info"), proceed = join(dir, "proceed"), workerStarted = join(dir, "worker-started"), returned = join(dir, "returned");
    const supervisorHc = mode === "core-unavailable" ? "/usr/bin/false" : core;
    await writeFile(broker, `import { execFileSync } from 'node:child_process'; import { writeFileSync } from 'node:fs';
export function serveStagedPane(_file, _view, directory, port) {
  const record=JSON.parse(execFileSync(process.env.HC_BIN, ['get',process.env.HC_TERMINAL_ID,'--json'], {encoding:'utf8'}));
  port.on('message', message => { if (message.type === 'pi-spawned') writeFileSync(${JSON.stringify(workerStarted)}, JSON.stringify({ label:record.labels['herdr.rpc.startup'], directory, child:message.pid })); });
  port.postMessage({type:'pi-launch', childId:1, program:process.execPath, args:['-e', 'process.stdin.on("end",()=>setTimeout(()=>process.exit(0),1000));process.stdin.resume()'], env:process.env, cwd:process.cwd()});
}`);
    await writeFile(tui, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(returned)}, 'returned'); setInterval(()=>{},1000);`);
    await writeFile(wrapper, `import { writeFileSync, existsSync } from 'node:fs'; import { pathToFileURL } from 'node:url';
import { stagedSupervisorSource } from ${JSON.stringify(supervisorModule)};
const terminal=process.env.HC_TERMINAL_ID;
const file=${JSON.stringify(dir)}+'/'+terminal+'-'+${JSON.stringify(planId)}+'.json';
const plan={version:2, terminal, cwd:${JSON.stringify(work)}, lock:${JSON.stringify(join(dir,"session.lock"))}, entry:${JSON.stringify(tui)}, sessionFile:${JSON.stringify(join(dir,"session"))}, args:[], hc:${JSON.stringify(supervisorHc)}, fence:'', sessionId:${JSON.stringify(session)}, headless:${mode === 'headless'}};
writeFileSync(file, JSON.stringify(plan), {mode:0o600}); writeFileSync(${JSON.stringify(planInfo)}, JSON.stringify({terminal,file}));
while (!existsSync(${JSON.stringify(proceed)})) await new Promise(resolve=>setTimeout(resolve,10));
process.execve(process.execPath,[process.execPath,'--input-type=module','--eval',stagedSupervisorSource(),'--',JSON.stringify({...plan,file,view:'tui',runtime:pathToFileURL(${JSON.stringify(broker)}).href})],{...process.env,HC_BIN:${JSON.stringify(core)}});`);
    await hc("server", "start"); started = true;
    await hc("run", "--bg", "--keep", "--no-parent", "--no-notify", "--name", "startup-contract", "--cwd", work, process.execPath, wrapper);
    const info = await until(async () => JSON.parse(await readFile(planInfo, "utf8")) as { terminal: string; file: string }, "saved plan");
    if (mode !== "unarmed") await hc("keep", "startup-contract", "--", process.execPath, supervisorModule, "recover", info.file, "tui", "{}");
    await writeFile(proceed, "go");
    // The existing supervisor must actually start the worker; otherwise a missing label is not a valid red.
    const brokerStart = JSON.parse(await until(async () => readFile(workerStarted, "utf8"), "worker start"));
    if (mode !== "normal") {
      expect(brokerStart.label).toBeUndefined();
      const address = `${brokerStart.directory}/e`;
      const current = await terminal();
      expect(await request(address, { op: "cancel-startup", terminal: info.terminal, plan: planId,
        owner: current.pid, session, attempt: randomUUID() })).toHaveProperty("error");
      const legacy = await request(address, { op: "return-tui", owner: current.pid, session });
      if (mode === "headless") expect(legacy).toHaveProperty("error");
      else {
        expect(legacy).toEqual({ outcome: "switching" });
        expect(await until(async () => readFile(returned, "utf8"), "terminal Pi")).toBe("returned");
      }
      return;
    }
    expect(brokerStart.label).toBeTypeOf("string");
    const descriptor = await until(async () => {
      const record = await terminal();
      return record.labels["herdr.rpc.startup"] ? JSON.parse(record.labels["herdr.rpc.startup"]) as Descriptor : undefined;
    }, "startup descriptor");
    const owner = await terminal();
    expect(descriptor).toEqual({ version: 1, plan: planId, owner: owner.pid, session, escape: expect.stringMatching(/^\/tmp\/pi-rpc-preview-[A-Za-z0-9]{6}\/e$/), attempt: expect.any(String) });
    expect(descriptor.attempt).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(descriptor.attempt).not.toBe(planId);
    expect(JSON.parse(brokerStart.label)).toEqual(descriptor);
    expect(`${brokerStart.directory}/e`).toBe(descriptor.escape);
    expect((await lstat(brokerStart.directory)).mode & 0o777).toBe(0o700);
    const socketInfo = await lstat(descriptor.escape);
    expect(socketInfo.isSocket()).toBe(true);
    expect(socketInfo.mode & 0o777).toBe(0o600);
    expect(socketInfo.uid).toBe(process.getuid!());

    const command = { op: "cancel-startup", terminal: info.terminal, plan: planId, owner: descriptor.owner, session, attempt: descriptor.attempt };
    for (const invalid of [{ ...command, attempt: randomUUID() }, { ...command, plan: randomUUID() },
      { ...command, terminal: "other" }, { ...command, owner: descriptor.owner + 1 }, { ...command, session: randomUUID() }]) {
      expect(await request(descriptor.escape, invalid)).toHaveProperty("error");
    }
    await hc("label", "startup-contract", "--json", `herdr.rpc=${JSON.stringify({ owner: descriptor.owner, session })}`);
    expect(await request(descriptor.escape, command)).toHaveProperty("error");
    await hc("label", "startup-contract", "--json", "herdr.rpc=");
    await hc("keep", "startup-contract", "--", process.execPath, supervisorModule, "recover", join(dir, "other.json"), "tui", "{}");
    expect(await request(descriptor.escape, command)).toHaveProperty("error");
    await hc("keep", "startup-contract", "--", process.execPath, supervisorModule, "recover", info.file, "tui", "{}");
    expect(await request(descriptor.escape, command)).toEqual({ outcome: "switching" });
    // A repeated startup cancellation must not take the legacy force-kill branch.
    expect(await request(descriptor.escape, command)).toHaveProperty("error");
    expect(() => process.kill(brokerStart.child, 0)).not.toThrow();
    expect(await until(async () => readFile(returned, "utf8"), "terminal Pi")).toBe("returned");
  } finally {
    if (started) { await hc("kill", "startup-contract").catch(() => {}); await hc("server", "stop").catch(() => {}); }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 40_000);
