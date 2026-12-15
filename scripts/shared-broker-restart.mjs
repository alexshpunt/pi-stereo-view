#!/usr/bin/env node
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { brokerDirectory, privateDirectory, processIncarnation } from "../src/shared-broker-election.mjs";

const GRACE_MS = 3000;
const CHECK_MS = 50;

function readOwner(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error(`Unsafe owner file: ${path}`);
    const text = readFileSync(fd, "utf8");
    const owner = JSON.parse(text);
    if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || typeof owner.starttime !== "string" || !/^\d+$/.test(owner.starttime) || typeof owner.revision !== "string") {
      throw new Error(`Invalid owner file: ${path}`);
    }
    return { ...owner, text };
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isLive(owner) {
  try { return processIncarnation(owner.pid) === `${owner.pid}:${owner.starttime}`; }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH" || error.message === "Process is not live or has no start time") return false;
    throw error;
  }
}

function isWatchdog(owner, lock) {
  const proc = `/proc/${owner.pid}`;
  try {
    if (statSync(proc).uid !== process.getuid()) return false;
    const args = readFileSync(`${proc}/cmdline`, "utf8").split("\0");
    if (!args[1]?.endsWith("/shared-broker-watchdog.mjs") || args[2] !== lock) return false;
    const expected = lstatSync(lock);
    if (!expected.isFile() || expected.uid !== process.getuid()) return false;
    return readdirSync(`${proc}/fd`).some(fd => {
      try {
        const actual = statSync(`${proc}/fd/${fd}`);
        return actual.dev === expected.dev && actual.ino === expected.ino;
      } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
      }
    });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return false;
    throw error;
  }
}

function signalOwner(path, lock, owner, signal) {
  if (!isLive(owner)) return false;
  if (readOwner(path)?.text !== owner.text) return false;
  if (!isWatchdog(owner, lock)) {
    if (!isLive(owner)) return false;
    throw new Error(`Owner is not the elected watchdog: ${path}`);
  }
  if (!isLive(owner)) return false;
  try { process.kill(owner.pid, signal); }
  catch (error) { if (error.code !== "ESRCH") throw error; }
  return true;
}

async function retireOwner(path) {
  const owner = readOwner(path);
  if (!owner) return;
  const lock = path.slice(0, -".owner".length);
  if (!signalOwner(path, lock, owner, "SIGTERM")) return;
  const deadline = Date.now() + GRACE_MS;
  while (isLive(owner) && Date.now() < deadline) await delay(CHECK_MS);
  if (isLive(owner) && signalOwner(path, lock, owner, "SIGKILL")) {
    const killDeadline = Date.now() + GRACE_MS;
    while (isLive(owner) && Date.now() < killDeadline) await delay(CHECK_MS);
    if (isLive(owner)) throw new Error(`Watchdog did not exit: ${owner.pid}`);
  }
}

/** Retire elected watchdogs in a private runtime directory without starting replacements. */
export async function restartSharedBrokers(directory) {
  try { lstatSync(directory); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  privateDirectory(directory);
  const owners = readdirSync(directory).filter(name => /^[a-f0-9]{64}\.lock\.owner$/.test(name));
  await Promise.all(owners.map(name => retireOwner(join(directory, name))));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const endpoint = process.argv[2] ?? process.env.HC_TERMINAL_SOCKET;
  if (!endpoint || process.argv.length > 3) throw new Error("Usage: shared-broker-restart.mjs <Core endpoint> (or set HC_TERMINAL_SOCKET)");
  await restartSharedBrokers(brokerDirectory(endpoint));
}
