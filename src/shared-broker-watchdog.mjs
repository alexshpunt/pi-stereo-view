import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fstatSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, basename } from "node:path";
import { performance } from "node:perf_hooks";
import { processIncarnation } from "./shared-broker-election.mjs";

// flock -F passes the open file description to this process. Give the same
// description to the broker: after watchdog death, election stays fenced until
// the old broker actually dies, including while it is stopped by SIGSTOP.
function inheritedLock(path) {
  const expected = statSync(path);
  for (const name of readdirSync("/proc/self/fd")) {
    const fd = Number(name);
    if (fd < 3) continue;
    try {
      const actual = fstatSync(fd);
      if (actual.dev === expected.dev && actual.ino === expected.ino) return fd;
    } catch { /* The descriptor may have closed while enumerating it. */ }
  }
  throw new Error("Watchdog did not inherit the election lock");
}

function registerOwner(lock, brokerModule) {
  const ownerFile = `${lock}.owner`;
  const modulePath = fileURLToPath(brokerModule);
  const revision = /\/revisions\/([^/]+)\//.exec(modulePath)?.[1] ?? modulePath;
  const revisionRoot = dirname(dirname(modulePath));
  const revisions = dirname(revisionRoot);
  const packageRoot = basename(revisions) === "revisions" && /^[a-f0-9]{40}$/.test(basename(revisionRoot))
    ? dirname(revisions) : revisionRoot;
  const owner = JSON.stringify({ pid: process.pid, starttime: processIncarnation(process.pid).split(":")[1], revision, packageRoot });
  const temporary = `${ownerFile}.${randomUUID()}.tmp`;
  writeFileSync(temporary, owner, { mode: 0o600, flag: "wx" });
  try { renameSync(temporary, ownerFile); }
  catch (error) { unlinkSync(temporary); throw error; }
  return () => {
    try {
      if (readFileSync(ownerFile, "utf8") === owner) unlinkSync(ownerFile);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  };
}

/** Run only under an elected flock -F. Resolves when stopped, never bypasses the lock. */
export function runWatchdog({ lock, brokerModule, brokerArgs = [], coreGeneration = "", heartbeatMs, timeoutMs, restartMs }) {
  if (![heartbeatMs, timeoutMs, restartMs].every(n => Number.isSafeInteger(n) && n > 0) || timeoutMs <= heartbeatMs) {
    throw new Error("Invalid watchdog intervals");
  }
  const lockFd = inheritedLock(lock);
  const removeOwner = registerOwner(lock, brokerModule);
  let child;
  let timer;
  let restart;
  let stopping = false;
  let lastPong = 0;
  let sequence = 0;
  let pending = 0;
  let resolveStopped;
  const stopped = new Promise(resolve => { resolveStopped = resolve; });
  function finish() {
    removeOwner();
    resolveStopped();
  }

  function coreAlive() {
    if (!coreGeneration) return true;
    const match = /^(\d+):\d+$/.exec(coreGeneration);
    if (!match) return false;
    try { return processIncarnation(Number(match[1])) === coreGeneration; }
    catch { return false; }
  }
  function stop() {
    if (stopping) return stopped;
    stopping = true;
    clearTimeout(restart);
    clearInterval(timer);
    if (child) child.kill("SIGKILL");
    else finish();
    return stopped;
  }
  function start() {
    if (stopping) return finish();
    if (!coreAlive()) return void stop();
    const processChild = spawn("/usr/bin/setpriv", ["--pdeathsig", "KILL", process.execPath,
      fileURLToPath(new URL("./shared-broker-watchdog-child.mjs", import.meta.url)),
      String(process.pid), brokerModule, ...brokerArgs], { stdio: ["ignore", "ignore", "ignore", lockFd, "ipc"] });
    child = processChild;
    lastPong = performance.now();
    pending = 0;
    processChild.on("message", message => {
      if (message?.type === "broker-idle") {
        void stop();
      } else if (message?.type === "watchdog-pong" && message.sequence === pending) {
        lastPong = performance.now();
        pending = 0;
      }
    });
    processChild.on("error", () => { /* close is authoritative and schedules restart. */ });
    processChild.once("close", () => {
      clearInterval(timer);
      if (child === processChild) child = undefined;
      if (stopping) finish();
      else restart = setTimeout(start, restartMs);
    });
    timer = setInterval(() => {
      if (!coreAlive()) return void stop();
      if (performance.now() - lastPong >= timeoutMs) {
        processChild.kill("SIGKILL");
        return;
      }
      if (!pending && processChild.connected) {
        pending = ++sequence;
        processChild.send({ type: "watchdog-ping", sequence: pending }, error => {
          if (error) processChild.kill("SIGKILL");
        });
      }
    }, heartbeatMs);
  }
  start();
  return { stopped, stop };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [lock, brokerModule, heartbeat, timeout, restart, coreGeneration, ...brokerArgs] = process.argv.slice(2);
  const watchdog = runWatchdog({ lock, brokerModule, brokerArgs, coreGeneration, heartbeatMs: Number(heartbeat), timeoutMs: Number(timeout), restartMs: Number(restart) });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => { void watchdog.stop(); });
}
