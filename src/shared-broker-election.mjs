import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Linux process incarnation, not a PID alone. The caller must independently verify the Core PID. */
export function processIncarnation(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid Core PID");
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const end = stat.lastIndexOf(")");
  if (end < 0 || !stat.startsWith(`${pid} (`)) throw new Error("Invalid process stat");
  const fields = stat.slice(end + 1).trim().split(/\s+/);
  const start = fields[19]; // Field 22, after the pid and parenthesized comm.
  if (!/^\d+$/.test(start ?? "") || /^(Z|X|x)$/.test(fields[0] ?? "")) throw new Error("Process is not live or has no start time");
  return `${pid}:${start}`;
}

/** Private namespace for one stable Core endpoint, independent of its process generation. */
export function brokerDirectory(coreEndpoint) {
  if (typeof process.getuid !== "function" || typeof coreEndpoint !== "string" || !coreEndpoint.startsWith("/")) {
    throw new Error("An absolute Core endpoint is required");
  }
  const endpoint = realpathSync(coreEndpoint);
  const hash = createHash("sha256").update(endpoint).digest("hex").slice(0, 12);
  return `/tmp/pi-stereo-${process.getuid()}-${hash}`;
}

/** One service for one Core incarnation, Unix uid and canonical Pi runtime. */
export function serviceKey({ coreEndpoint, corePid, runtime }) {
  if (typeof process.getuid !== "function") throw new Error("Unix uid is required");
  const identity = [realpathSync(coreEndpoint), processIncarnation(corePid), process.getuid(), realpathSync(runtime)];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

export function privateDirectory(path) {
  try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) || realpathSync(path) !== path) {
    throw new Error("Unsafe shared broker directory");
  }
}

/**
 * Start a detached candidate. flock elects exactly one watchdog; losers exit.
 * Starting a candidate is not readiness: the caller must await the service socket.
 * The private directory must be on the local filesystem and owned by this uid.
 */
export function startWatchdog({ directory, key, brokerModule, watchdogModule = fileURLToPath(new URL("./shared-broker-watchdog.mjs", import.meta.url)), brokerArgs = [], coreGeneration = "", heartbeatMs = 1000, timeoutMs = 5000, restartMs = 250 }) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid service key");
  privateDirectory(directory);
  const lock = join(directory, `${key}.lock`);
  const fd = openSync(lock, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  closeSync(fd);
  const moduleUrl = pathToFileURL(realpathSync(brokerModule)).href;
  const candidate = spawn("/usr/bin/flock", ["-x", "-n", "-F", lock, process.execPath, realpathSync(watchdogModule), lock, moduleUrl,
    String(heartbeatMs), String(timeoutMs), String(restartMs), coreGeneration, ...brokerArgs], { detached: true, stdio: "ignore" });
  candidate.on("error", () => { /* The caller detects failure while waiting for the service. */ });
  candidate.unref();
  return candidate;
}
