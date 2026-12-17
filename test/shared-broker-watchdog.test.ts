import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brokerDirectory, processIncarnation, serviceKey, startWatchdog } from "../src/shared-broker-election.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);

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
    const runtime = join(directory, "pi-v1.js");
    const otherRuntime = join(directory, "pi-v2.js");
    const runtimeAlias = join(directory, "pi-alias.js");
    writeFileSync(runtime, "");
    writeFileSync(otherRuntime, "");
    symlinkSync(runtime, runtimeAlias);
    const options = { coreEndpoint: directory, corePid: process.pid, runtime };
    expect(serviceKey({ ...options, runtime: runtimeAlias })).toBe(serviceKey(options));
    expect(processIncarnation(process.pid)).toMatch(new RegExp(`^${process.pid}:\\d+$`));
    expect(() => processIncarnation(-1)).toThrow();
    expect(serviceKey({ ...options, runtime: otherRuntime })).not.toBe(serviceKey(options));
  });

  it("retires an elected watchdog without starting a replacement", async () => {
    const directory = mkdtempSync(join(tmpdir(), "broker-restart-"));
    directories.push(directory);
    const log = join(directory, "started.jsonl");
    const brokerModule = join(directory, "broker.mjs");
    writeFileSync(brokerModule, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({pid:process.pid,parent:process.ppid})+'\\n');\nsetInterval(()=>{},1000);\n`);
    const key = "d".repeat(64);
    const watchdog = startWatchdog({ directory, key, brokerModule, heartbeatMs: 50, timeoutMs: 500, restartMs: 50 });
    track(watchdog.pid);
    const broker = await until(() => rows(log)[0]);
    owned.add(broker.pid);
    const ownerFile = join(directory, `${key}.lock.owner`);
    const owner = JSON.parse(readFileSync(ownerFile, "utf8"));
    expect(owner).toMatchObject({ pid: broker.parent, starttime: processIncarnation(broker.parent).split(":")[1] });
    expect((await import("node:fs")).statSync(ownerFile).mode & 0o777).toBe(0o600);
    // The restart entrypoint uses the same operation against the private runtime directory.
    // @ts-expect-error This script is also used directly by Node.
    const { restartSharedBrokers } = await import("../scripts/shared-broker-restart.mjs");
    await restartSharedBrokers(directory);
    await until(() => !alive(broker.parent) && !alive(broker.pid));
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(rows(log)).toHaveLength(1);
    expect((await import("node:fs")).existsSync(ownerFile)).toBe(false);
  });

  it("restarts only the watchdogs belonging to the requested Core endpoint", async () => {
    const root = mkdtempSync(join(tmpdir(), "broker-core-scope-"));
    directories.push(root);
    const endpoints = [join(root, "stable.sock"), join(root, "dev.sock")];
    for (const endpoint of endpoints) writeFileSync(endpoint, "");
    const runtimeDirectories = endpoints.map(brokerDirectory);
    expect(runtimeDirectories[0]).not.toBe(runtimeDirectories[1]);
    directories.push(...runtimeDirectories);
    const log = join(root, "started.jsonl");
    const brokerModule = join(root, "broker.mjs");
    writeFileSync(brokerModule, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({pid:process.pid,parent:process.ppid})+'\\n');\nsetInterval(()=>{},1000);\n`);
    for (const directory of runtimeDirectories) {
      const watchdog = startWatchdog({ directory, key: "a".repeat(64), brokerModule, heartbeatMs: 50, timeoutMs: 500, restartMs: 50 });
      track(watchdog.pid);
    }
    await until(() => rows(log).length === 2);
    const watchdogs = runtimeDirectories.map(directory => JSON.parse(readFileSync(join(directory, `${"a".repeat(64)}.lock.owner`), "utf8")).pid as number);
    for (const row of rows(log)) { owned.add(row.pid); owned.add(row.parent); }
    const script = fileURLToPath(new URL("../scripts/shared-broker-restart.mjs", import.meta.url));
    // The test broker is directly under root, so its package root is root's parent.
    const packageRoot = dirname(root);
    await exec(process.execPath, [script, "--package-root", root, "--endpoint", endpoints[1]]);
    expect(alive(watchdogs[1])).toBe(true);
    await exec(process.execPath, [script, "--package-root", packageRoot, "--endpoint", endpoints[1]]);
    await until(() => !alive(watchdogs[1]));
    expect(alive(watchdogs[0])).toBe(true);
    expect(rows(log).filter(row => row.parent === watchdogs[0]).every(row => alive(row.pid))).toBe(true);
  });

  it("finds every Core for the installed package and leaves other packages alone", async () => {
    const root = mkdtempSync(join(tmpdir(), "broker-package-scope-"));
    directories.push(root);
    const packages = [join(root, "stable"), join(root, "dev")];
    const log = join(root, "started.jsonl");
    const modules = packages.map((packageRoot, i) => {
      const source = i === 1 ? join(packageRoot, "revisions", "a".repeat(40), "src") : join(packageRoot, "src");
      mkdirSync(source, { recursive: true });
      const module = join(source, "broker.mjs");
      writeFileSync(module, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({pid:process.pid,parent:process.ppid})+"\\n");\nsetInterval(()=>{},1000);\n`);
      return module;
    });
    const endpoints = [0, 1, 2].map(i => join(root, `core-${i}`));
    endpoints.forEach(endpoint => writeFileSync(endpoint, ""));
    const runtimeDirectories = endpoints.map(brokerDirectory);
    directories.push(...runtimeDirectories);
    const watchdogs = runtimeDirectories.map((directory, i) => {
      const watchdog = startWatchdog({ directory, key: "b".repeat(64), brokerModule: modules[i === 0 ? 0 : 1], heartbeatMs: 50, timeoutMs: 500, restartMs: 50 });
      track(watchdog.pid);
      return watchdog;
    });
    const owners = await Promise.all(runtimeDirectories.map(directory => until(() => {
      try { return JSON.parse(readFileSync(join(directory, `${"b".repeat(64)}.lock.owner`), "utf8")); }
      catch { return undefined; }
    })));
    expect(owners.map(owner => owner.packageRoot)).toEqual([packages[0], packages[1], packages[1]]);
    await until(() => rows(log).length === 3);
    for (const row of rows(log)) owned.add(row.pid);
    const script = fileURLToPath(new URL("../scripts/shared-broker-restart.mjs", import.meta.url));
    await exec(process.execPath, [script, "--package-root", packages[1]]);
    await until(() => !alive(watchdogs[1].pid) && !alive(watchdogs[2].pid));
    expect(alive(watchdogs[0].pid)).toBe(true);
  });

  it("retires only stale revisions of the requested package, including missing revision metadata", async () => {
    const root = mkdtempSync(join(tmpdir(), "broker-revision-scope-"));
    directories.push(root);
    const packageRoot = join(root, "package");
    const revisions = ["a".repeat(40), "b".repeat(40), "b".repeat(40), "b".repeat(40), "b".repeat(40)];
    const log = join(root, "started.jsonl");
    const modules = revisions.map(revision => {
      const source = join(packageRoot, "revisions", revision, "src");
      mkdirSync(source, { recursive: true });
      const module = join(source, "broker.mjs");
      writeFileSync(module, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({pid:process.pid,parent:process.ppid})+"\\n");\nsetInterval(()=>{},1000);\n`);
      return module;
    });
    const endpoints = revisions.map((_, i) => join(root, `core-${i}`));
    endpoints.forEach(endpoint => writeFileSync(endpoint, ""));
    const runtimeDirectories = endpoints.map(brokerDirectory);
    directories.push(...runtimeDirectories);
    const watchdogs = runtimeDirectories.map((directory, i) => {
      const watchdog = startWatchdog({ directory, key: "c".repeat(64), brokerModule: modules[i], heartbeatMs: 50, timeoutMs: 500, restartMs: 50 });
      track(watchdog.pid);
      return watchdog;
    });
    const ownerFiles = runtimeDirectories.map(directory => join(directory, `${"c".repeat(64)}.lock.owner`));
    const owners = await Promise.all(ownerFiles.map(path => until(() => {
      try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
    })));
    await until(() => rows(log).length === 5);
    for (const row of rows(log)) owned.add(row.pid);
    delete owners[2].revision;
    delete owners[3].packageRoot;
    owners[4].revision = 42;
    for (const index of [2, 3, 4]) writeFileSync(ownerFiles[index], JSON.stringify(owners[index]));
    const script = fileURLToPath(new URL("../scripts/shared-broker-restart.mjs", import.meta.url));
    await exec(process.execPath, [script, "--package-root", packageRoot, "--except-revision", revisions[0]]);
    await until(() => !alive(watchdogs[1].pid) && !alive(watchdogs[2].pid) && !alive(watchdogs[4].pid));
    expect(alive(watchdogs[0].pid)).toBe(true);
    expect(alive(watchdogs[3].pid)).toBe(true);
  });

  it("keeps bounded private diagnostics from a crashing broker", async () => {
    const directory = mkdtempSync(join(tmpdir(), "broker-stderr-"));
    directories.push(directory);
    const key = "9".repeat(64);
    const brokerModule = join(directory, "broker.mjs");
    const marker = "fixture-broker-crash-unique";
    writeFileSync(brokerModule, `throw new Error(${JSON.stringify(marker)});\n`);
    const watchdog = startWatchdog({ directory, key, brokerModule, heartbeatMs: 50, timeoutMs: 500, restartMs: 50 });
    track(watchdog.pid);
    const diagnostic = join(directory, `${key}.diagnostic.log`);
    const output = await until(() => {
      try { const text = readFileSync(diagnostic, "utf8"); return text.includes(marker) ? text : undefined; }
      catch { return undefined; }
    });
    expect(output).toContain(marker);
    expect((await import("node:fs")).statSync(diagnostic).mode & 0o777).toBe(0o600);
    expect(alive(watchdog.pid)).toBe(true);
  });

  it("bounds diagnostic files when a broker floods stderr", async () => {
    const directory = mkdtempSync(join(tmpdir(), "broker-stderr-cap-"));
    directories.push(directory);
    const key = "8".repeat(64);
    const brokerModule = join(directory, "broker.mjs");
    const marker = "fixture-flood-complete";
    writeFileSync(brokerModule, `process.stderr.write("x".repeat(3 * 1024 * 1024) + ${JSON.stringify(marker)}); setInterval(()=>{},1000);\n`);
    const watchdog = startWatchdog({ directory, key, brokerModule, heartbeatMs: 50, timeoutMs: 10000, restartMs: 50 });
    track(watchdog.pid);
    const diagnostic = join(directory, `${key}.diagnostic.log`);
    await until(() => {
      try { return readFileSync(diagnostic, "utf8").includes(marker); }
      catch { return false; }
    }, 12000);
    const fs = await import("node:fs");
    const limit = 1024 * 1024 + 16 * 1024;
    expect(fs.statSync(diagnostic).size).toBeLessThanOrEqual(limit);
    expect(fs.statSync(`${diagnostic}.1`).size).toBeLessThanOrEqual(limit);
    expect(fs.statSync(`${diagnostic}.1`).mode & 0o777).toBe(0o600);
  }, 15000);

  it("kills an unresponsive watchdog after the grace period", async () => {
    const directory = mkdtempSync(join(tmpdir(), "broker-restart-hung-"));
    directories.push(directory);
    const log = join(directory, "started.jsonl");
    const brokerModule = join(directory, "broker.mjs");
    writeFileSync(brokerModule, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({pid:process.pid,parent:process.ppid})+'\\n');\nsetInterval(()=>{},1000);\n`);
    const watchdog = startWatchdog({ directory, key: "f".repeat(64), brokerModule, heartbeatMs: 50, timeoutMs: 500, restartMs: 50 });
    track(watchdog.pid);
    const broker = await until(() => rows(log)[0]);
    owned.add(broker.pid);
    process.kill(broker.parent, "SIGSTOP");
    // @ts-expect-error This script is also used directly by Node.
    const { restartSharedBrokers } = await import("../scripts/shared-broker-restart.mjs");
    await restartSharedBrokers(directory);
    await until(() => !alive(broker.parent) && !alive(broker.pid));
    expect(rows(log)).toHaveLength(1);
  }, 10000);

  it("ignores stale owner files and refuses to signal an unrelated live process", async () => {
    const directory = mkdtempSync(join(tmpdir(), "broker-stale-owner-"));
    directories.push(directory);
    const key = "e".repeat(64);
    const lock = join(directory, `${key}.lock`);
    writeFileSync(lock, "", { mode: 0o600 });
    const ownerFile = `${lock}.owner`;
    writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, starttime: processIncarnation(process.pid).split(":")[1], revision: "test" }), { mode: 0o600 });
    // @ts-expect-error This script is also used directly by Node.
    const { restartSharedBrokers } = await import("../scripts/shared-broker-restart.mjs");
    await expect(restartSharedBrokers(directory)).rejects.toThrow();
    writeFileSync(ownerFile, JSON.stringify({ pid: 2147483647, starttime: "1", revision: "test" }));
    await expect(restartSharedBrokers(directory)).resolves.toBeUndefined();
  });

  it("releases election after the idle broker requests retirement", async () => {
    const directory = mkdtempSync(join(tmpdir(), "broker-idle-watchdog-"));
    directories.push(directory);
    const log = join(directory, "started.jsonl");
    const brokerModule = join(directory, "broker.mjs");
    writeFileSync(brokerModule, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({pid:process.pid,parent:process.ppid})+'\\n');\nsetTimeout(()=>process.send({type:'broker-idle'}),100);\nsetInterval(()=>{},1000);\n`);
    const options = { directory, key: "c".repeat(64), brokerModule, heartbeatMs: 50, timeoutMs: 500, restartMs: 50 };
    const first = startWatchdog(options);
    track(first.pid);
    const broker = await until(() => rows(log)[0]);
    owned.add(broker.pid);
    await until(() => !alive(first.pid) && !alive(broker.pid));
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(rows(log)).toHaveLength(1);
    const next = startWatchdog(options);
    track(next.pid);
    const successor = await until(() => rows(log)[1]);
    owned.add(successor.pid);
    expect(successor.parent).not.toBe(broker.parent);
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
    // A nonblocking candidate can race the dying broker's final lock release.
    let successor: { pid: number; parent: number } | undefined;
    const deadline = Date.now() + 6000;
    while (!successor && Date.now() < deadline) {
      const next = startWatchdog(options);
      track(next.pid);
      await new Promise(resolve => setTimeout(resolve, 100));
      successor = rows(log)[2];
    }
    expect(successor).toBeDefined();
    if (!successor) throw new Error("No successor acquired the lock");
    owned.add(successor.pid); owned.add(successor.parent);
    expect(successor.parent).not.toBe(initial.parent);
  }, 12000);
});
