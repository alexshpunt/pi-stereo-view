import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processIncarnation, serviceKey, startWatchdog } from "../src/shared-broker-election.mjs";

const owned = new Set<number>();
const directories: string[] = [];
function track(pid: number | undefined) { if (pid !== undefined) owned.add(pid); }
async function until<T>(predicate: () => T, timeout = 6000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = predicate();
    if (result) return result as NonNullable<T>;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error("Timed out waiting for watchdog state");
}
function alive(pid: number | undefined) {
  if (pid === undefined) return false;
  try { return !["Z", "X"].includes(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1][0]); }
  catch { return false; }
}
function rows(path: string): Array<{ pid: number; parent: number }> {
  try { return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)); }
  catch { return []; }
}
afterEach(async () => {
  for (const pid of owned) { try { process.kill(pid, "SIGKILL"); } catch {} }
  await Promise.all([...owned].map(pid => until(() => !alive(pid)).catch(() => {})));
  owned.clear();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("shared broker election and watchdog", () => {
  it("keys a service by the Core incarnation and canonical runtime", () => {
    const directory = mkdtempSync(join(tmpdir(), "broker-key-"));
    directories.push(directory);
    const options = { coreEndpoint: directory, corePid: process.pid, runtime: process.execPath };
    expect(serviceKey(options)).toBe(serviceKey(options));
    expect(processIncarnation(process.pid)).toMatch(new RegExp(`^${process.pid}:\\d+$`));
    expect(() => processIncarnation(-1)).toThrow();
    expect(serviceKey({ ...options, runtime: directory })).not.toBe(serviceKey(options));
  });

  it("retires the service when its Core incarnation exits", async () => {
    const directory = mkdtempSync(join(tmpdir(), "broker-core-lifetime-"));
    directories.push(directory);
    const log = join(directory, "started.jsonl");
    const brokerModule = join(directory, "broker.mjs");
    writeFileSync(brokerModule, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({pid:process.pid})+'\\n');\nsetInterval(()=>{},1000);\n`);
    const core = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    track(core.pid);
    await once(core, "spawn");
    if (core.pid === undefined) throw new Error("Core process failed to start");
    const candidate = startWatchdog({ directory, key: "b".repeat(64), brokerModule,
      coreGeneration: processIncarnation(core.pid), heartbeatMs: 50, timeoutMs: 500, restartMs: 50 });
    track(candidate.pid);
    const broker = await until(() => rows(log)[0]);
    owned.add(broker.pid);
    const coreExit = once(core, "exit");
    core.kill("SIGKILL");
    await coreExit;
    await until(() => !alive(candidate.pid) && !alive(broker.pid));
  });

  it("elects one watchdog, replaces a hung broker, and fences a stopped broker when the watchdog dies", async () => {
    const directory = mkdtempSync(join(tmpdir(), "broker-watchdog-"));
    directories.push(directory);
    const log = join(directory, "started.jsonl");
    const brokerModule = join(directory, "broker.mjs");
    writeFileSync(brokerModule, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({pid:process.pid, parent:process.ppid})+'\\n');\nsetInterval(()=>{},1000);\n`);
    const options = { directory, key: "a".repeat(64), brokerModule, heartbeatMs: 50, timeoutMs: 500, restartMs: 50 };
    const first = startWatchdog(options);
    const second = startWatchdog(options);
    track(first.pid); track(second.pid);
    const initial = await until(() => rows(log)[0]);
    owned.add(initial.pid); owned.add(initial.parent);
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(rows(log)).toHaveLength(1);
    process.kill(initial.pid, "SIGSTOP");
    const replacement = await until(() => rows(log)[1]);
    owned.add(replacement.pid);
    expect(replacement.parent).toBe(initial.parent);
    expect(alive(initial.pid)).toBe(false);
    process.kill(replacement.pid, "SIGSTOP");
    process.kill(initial.parent, "SIGKILL");
    await until(() => !alive(replacement.pid));
    const next = startWatchdog(options);
    track(next.pid);
    const successor = await until(() => rows(log)[2]);
    owned.add(successor.pid); owned.add(successor.parent);
    expect(successor.parent).not.toBe(initial.parent);
  }, 12000);
});
