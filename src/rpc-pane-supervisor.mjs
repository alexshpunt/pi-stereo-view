// Staged before Pi shuts down and passed to Node as source, not a file to load after exec.
// This process must be able to reopen the TUI even when the GUI package cannot be loaded.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statfsSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import * as diagnosticFs from "node:fs";
import * as diagnosticPath from "node:path";
import { StringDecoder } from "node:string_decoder";

const ESCAPE_REQUEST_BYTES = 1024;
const FALLBACK_NOTICE = "Pi stopped. Opened the saved session in TUI.";
// Discovery is optional: an unavailable Core must not hold up the ordinary handoff.
const STARTUP_DISCOVERY_TIMEOUT_MS = 2_000;
const launch = JSON.parse(process.argv[1]);
let diagnosticLog;
let diagnosticWarning = false;
try { diagnosticLog = createPaneDiagnosticLog(diagnosticFs, diagnosticPath, launch.file, launch.terminal, process.getuid?.()); }
catch { process.stderr.write("GUI v2 diagnostic log is unavailable.\n"); }
function diagnostic(source, message, rowId) {
  try { diagnosticLog?.write(source, message, rowId); }
  catch {
    if (!diagnosticWarning) process.stderr.write("GUI v2 diagnostic log could not be written.\n");
    diagnosticWarning = true;
  }
}
function captureStderr(stream, source) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const flush = final => {
    let newline;
    while ((newline = pending.indexOf("\n")) >= 0) {
      diagnostic(source, pending.slice(0, newline));
      pending = pending.slice(newline + 1);
    }
    if (pending.length > 8192 || (final && pending)) {
      diagnostic(source, pending.slice(0, 8192));
      pending = "";
    }
  };
  stream.on("data", chunk => { process.stderr.write(chunk); pending += decoder.write(chunk); flush(false); });
  stream.on("end", () => { pending += decoder.end(); flush(true); });
  stream.on("error", error => diagnostic(`${source}-stream`, error.stack ?? error.message));
}
process.on("uncaughtExceptionMonitor", error => diagnostic("supervisor-uncaught", error.stack ?? error.message));
let args = launch.args;
let attempt = launch.attempt;
let worker;
let sharedStarted = false;
let sharedRegistrationRetired = false;
let workerExited = false;
let sharedMode = launch.sharedBroker ?? (process.env.PI_STEREO_SHARED_BROKER === "1");
let spoolDirectory;
let child;
let childId;
let childClosed;
let directory;
let escape;
let timer;
let ready = false;
let routePublished = false;
let returning = false;
let closing = false;
let brokerLost = false;
let startPhase = 0;
let labelWaiting = false;
let workerStopped;
let startLabel = "starting the GUI v2 broker";
const cancellation = new AbortController();
const brokerLabel = new AbortController();
let waitLabel;
let storageWaiting = false;
let startupTimerGeneration = 0;
let startupDescriptor;
let startupRecovery;
let startupCancelPending = false;

function clearStartupTimer() {
  startupTimerGeneration++;
  clearTimeout(timer);
  timer = undefined;
}

function publishWait(label) {
  waitLabel?.abort();
  waitLabel = new AbortController();
  const since = new Date().toISOString();
  const value = label ? `Waiting: ${label} (since ${since})` : "";
  // transition is an ownership fence, not a progress indicator: keeping it set
  // after route publication prevents other agents from reading this session.
  execFile(launch.hc, ["label", launch.terminal, "--json", `herdr.rpc.transition=${value}`],
    { timeout: WAIT_LIMIT_MS, signal: waitLabel.signal, killSignal: "SIGKILL" }, () => { /* Core may be unavailable. */ });
}

function startTimer(label) {
  clearStartupTimer();
  if (storageWaiting || (routePublished && !returning && (!launch.headless || sharedMode))) return;
  publishWait(label);
  // GUI startup can include an arbitrarily slow Pi or history load. Keep the
  // existing headless policy and the deadline for an explicit return to TUI.
  if (!returning && (!launch.headless || sharedMode)) return;
  const generation = startupTimerGeneration;
  timer = setTimeout(() => {
    if (!storageWaiting && generation === startupTimerGeneration) failed(`Timed out while ${label}.`);
  }, WAIT_LIMIT_MS);
}

function run(program, args, label) {
  return new Promise((resolve, reject) => {
    execFile(program, args, { timeout: WAIT_LIMIT_MS, signal: cancellation.signal, killSignal: "SIGKILL" }, error => {
      if (error) reject(new Error(error.killed ? `Timed out waiting for ${label}.` : `Could not finish ${label}.`, { cause: error }));
      else resolve();
    });
  });
}

// Names include the kernel start time so PID reuse cannot identify a live owner as stale.
function processStart(pid) {
  let stat;
  try { stat = readFileSync(`/proc/${pid}/stat`, "utf8"); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  const end = stat.lastIndexOf(")");
  const fields = stat.slice(end + 2).trim().split(/\s+/);
  if (end < 0 || !/^\d+$/.test(fields[19] ?? "")) throw new Error("Invalid stub process identity");
  return fields[19];
}

function prepareSpoolDirectory() {
  const parent = realpathSync(dirname(launch.file));
  const info = lstatSync(parent);
  if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid?.()) throw new Error("Unsafe pane spool directory");
  const type = statfsSync(parent).type >>> 0;
  // RAM-backed state directories must keep using the old path rather than pinning spool data in memory.
  if (type === 0x01021994 || type === 0x858458f6) return false;
  for (const name of readdirSync(parent)) {
    const match = /^live-([1-9]\d*)-(\d+)-[A-Za-z0-9]{6}$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    const dir = join(parent, name);
    let stat;
    try { stat = lstatSync(dir); }
    catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) continue;
    if (processStart(pid) !== match[2]) rmSync(dir, { recursive: true, force: true });
  }
  const start = processStart(process.pid);
  if (start === null) throw new Error("Cannot identify pane stub");
  spoolDirectory = mkdtempSync(join(parent, `live-${process.pid}-${start}-`));
  return true;
}
function cleanSocketDirectory() {
  escape?.close();
  if (directory) {
    try { rmSync(directory, { recursive: true, force: true }); }
    catch { /* Stale socket files must not prevent the pane from reopening. */ }
  }
  if (spoolDirectory) {
    try { rmSync(spoolDirectory, { recursive: true, force: true }); }
    catch { /* A later stub sweeps storage owned by dead incarnations. */ }
    spoolDirectory = undefined;
  }
}

function toBroker(message) {
  if (!brokerLost && !closing) worker.postMessage(message);
}

function spawnPi(message) {
  if (child) {
    toBroker({ type: "pi-error", childId: message.childId, error: "A Pi RPC child is already running." });
    toBroker({ type: "pi-closed", childId: message.childId, code: null, signal: null });
    return;
  }
  const id = message.childId;
  const launched = spawn(message.program, message.args, { stdio: ["pipe", "pipe", "pipe"], env: message.env, cwd: message.cwd });
  captureStderr(launched.stderr, "pi-stderr");
  child = launched;
  childId = id;
  launched.on("spawn", () => toBroker({ type: "pi-spawned", childId: id, pid: launched.pid }));
  launched.on("error", error => toBroker({ type: "pi-error", childId: id, error: error.message }));
  launched.stdin.on("error", () => { /* The write callback reports errors to the broker. */ });
  launched.stdout.on("error", error => failed(`Could not read Pi RPC output: ${error.message}.`));
  launched.stdout.on("data", chunk => {
    if (brokerLost || closing) return;
    // At most one read is queued for the broker. When the broker goes away the
    // kept root resumes and drains stdout itself, without closing Pi's pipe.
    launched.stdout.pause();
    toBroker({ type: "pi-output", childId: id, chunk });
  });
  childClosed = new Promise(resolve => launched.once("close", (code, signal) => {
    if (child === launched) {
      child = undefined;
      childId = undefined;
    }
    toBroker({ type: "pi-closed", childId: id, code, signal });
    resolve();
    if (brokerLost && !closing) failed("Pi RPC exited after losing its broker.");
  }));
}

async function closeSharedRegistration(force = false) {
  if (!worker || !sharedStarted || sharedRegistrationRetired || workerExited) return;
  await new Promise(resolve => {
    const timer = setTimeout(done, force ? 1_000 : WAIT_LIMIT_MS);
    function done() {
      clearTimeout(timer);
      worker?.off("message", onMessage);
      worker?.off("exit", done);
      resolve();
    }
    function onMessage(message) { if (message?.type === "shared-closed") done(); }
    worker.on("message", onMessage);
    worker.once("exit", done);
    try { worker.postMessage({ type: "shared-close" }); }
    catch { done(); }
  });
}
async function stop(force = false, abortTurn = false, waitForStartupShutdown = false) {
  child?.stdout.resume();
  brokerLabel.abort();
  if (waitForStartupShutdown) {
    // Pi may be inside an arbitrary startup hook. EOF is queued until RPC is ready;
    // forcing it after a timeout would skip that extension's shutdown cleanup.
    publishWait("waiting for Pi to exit");
    child?.stdin.end();
    if (child) await childClosed;
  }
  await closeSharedRegistration(force);
  workerStopped = worker ? worker.terminate().then(() => true, () => false) : Promise.resolve(true);
  if (sharedStarted && workerStopped) await waitForStoppedWorker();
  if (waitForStartupShutdown || !child) return;
  const stopping = child;
  if (!force) publishWait("waiting for Pi to exit");
  if (force) stopping.kill("SIGKILL");
  else {
    if (abortTurn) stopping.stdin.write('{"type":"abort"}\n');
    stopping.stdin.end();
  }
  let timedOut = false;
  const kill = setTimeout(() => { timedOut = true; stopping.kill("SIGKILL"); }, WAIT_LIMIT_MS);
  await childClosed;
  clearTimeout(kill);
  return timedOut;
}

function readPrivateJson(file, checkDirectory = false) {
  if (typeof file !== "string" || !isAbsolute(file) || resolve(file) !== file) throw new Error("Invalid private file path");
  if (checkDirectory) {
    const directory = dirname(file);
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.() || realpathSync(directory) !== directory) {
      throw new Error("Unsafe operation directory");
    }
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid?.() || stat.size > 1024 * 1024) {
      throw new Error("Unsafe recovery file");
    }
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

// The normal RPC route authenticates a running Pi. This separate capability is
// available only while that route is still being established.
function makeStartupDescriptor() {
  if (launch.headless || typeof launch.terminal !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(launch.terminal) ||
      typeof launch.file !== "string" || !isAbsolute(launch.file) || resolve(launch.file) !== launch.file ||
      typeof launch.sessionId !== "string" || !launch.sessionId) return;
  const prefix = `${launch.terminal}-`;
  const name = basename(launch.file);
  if (!name.startsWith(prefix) || !name.endsWith(".json")) return;
  const plan = name.slice(prefix.length, -5);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(plan)) return;
  const descriptor = { version: 2, plan, owner: process.pid, session: launch.sessionId, escape: join(directory, "e"), attempt: randomUUID() };
  return sameSavedStartup(descriptor) ? descriptor : undefined;
}

function sameSavedStartup(descriptor) {
  try {
    const saved = readPrivateJson(launch.file);
    return [1, 2].includes(saved?.version) && saved.terminal === launch.terminal &&
      saved.sessionId === descriptor.session && !saved.headless;
  } catch { return false; }
}
function ownsStartupPlan(record) {
  if (record?.address !== launch.terminal || record.state !== "live" || record.keep !== true || record.pid !== process.pid) return false;
  const recovery = record.recovery;
  if (!recovery || !["armed", "launching", "running"].includes(recovery.state) ||
      !Number.isSafeInteger(recovery.revision) || recovery.revision < 0 ||
      !Object.hasOwn(recovery, "last_attempt_ms") ||
      (recovery.last_attempt_ms !== null && (!Number.isSafeInteger(recovery.last_attempt_ms) || recovery.last_attempt_ms < 0))) return false;
  const command = recovery.command;
  if (!Array.isArray(command)) return false;
  const { HERDR_PI_LOGIN_EXEC: script, HERDR_PI_LOGIN_SHELL: shell } = process.env;
  const prefix = script && shell && isAbsolute(script) && basename(script) === "login-exec.sh" && isAbsolute(shell)
    ? ["/bin/sh", script, shell] : undefined;
  let offset = 0;
  if (prefix && command.length === prefix.length + 6 && prefix.every((part, index) => command[index] === part) &&
      record.exit_fallback?.env_policy === "login" && Array.isArray(record.argv) && prefix.every((part, index) => record.argv[index] === part)) {
    offset = prefix.length;
  }
  try {
    return command.length === offset + 6 && command[offset] === (launch.node ?? process.execPath) &&
      command[offset + 1] === fileURLToPath(launch.runtime) && command[offset + 2] === "recover" &&
      command[offset + 3] === launch.file && command[offset + 4] === launch.view && typeof command[offset + 5] === "string";
  } catch { return false; }
}

function sameStartupRecovery(record) {
  return ownsStartupPlan(record) && record.recovery?.revision === startupRecovery?.revision &&
    record.recovery?.last_attempt_ms === startupRecovery?.lastAttemptMs &&
    JSON.stringify(record.recovery?.command) === JSON.stringify(startupRecovery?.command);
}

function sameStartupRoute(record, descriptor) {
  const raw = record?.labels?.["herdr.rpc"];
  if (raw === undefined || raw === "") return true;
  if (typeof raw !== "string") return false;
  try {
    const route = JSON.parse(raw);
    if (!route || typeof route !== "object" || Array.isArray(route) || route.version !== 1 ||
        !Number.isSafeInteger(route.owner) || route.owner <= 0 || !Number.isSafeInteger(route.pid) ||
        route.pid <= 0 || route.pid === route.owner || typeof route.session !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\s\S])/.test(route.session) ||
        typeof route.socket !== "string" || !/^\/tmp\/pi-rpc-preview-[A-Za-z0-9]{6}\/s(?![\s\S])/.test(route.socket)) return false;
    // A previous root's valid route is ignored, never used to connect to its worker.
    if (route.owner !== descriptor.owner) return true;
    return Number.isSafeInteger(child?.pid) && child.pid > 0 && route.session === descriptor.session &&
      route.socket === join(directory, "s") && route.pid === child.pid;
  } catch { return false; }
}
function startupCore(args, signal) {
  return new Promise((resolve, reject) => {
    execFile(launch.hc, args, { encoding: "utf8", signal, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else {
        try { resolve(stdout ? JSON.parse(stdout) : undefined); }
        catch (cause) { reject(new Error("Invalid Core response", { cause })); }
      }
    });
  });
}

function startupSignal() {
  return AbortSignal.any([cancellation.signal, AbortSignal.timeout(STARTUP_DISCOVERY_TIMEOUT_MS)]);
}

async function publishStartupDescriptor() {
  startupDescriptor = makeStartupDescriptor();
  if (!startupDescriptor) return;
  try {
    const signal = startupSignal();
    const before = await startupCore(["get", launch.terminal, "--json"], signal);
    if (!ownsStartupPlan(before) || closing) return;
    startupRecovery = { revision: before.recovery.revision, lastAttemptMs: before.recovery.last_attempt_ms,
      command: [...before.recovery.command] };
    await startupCore(["label", launch.terminal, "--json", `herdr.rpc.startup=${JSON.stringify(startupDescriptor)}`], signal);
    const after = await startupCore(["get", launch.terminal, "--json"], signal);
    if (!sameStartupRecovery(after) || after.labels?.["herdr.rpc.startup"] !== JSON.stringify(startupDescriptor)) {
      throw new Error("Core did not confirm the startup descriptor");
    }
  } catch (error) {
    if (!closing) diagnostic("startup-discovery", error instanceof Error ? error.message : String(error));
  }
}

async function cancelStartup(socket, request) {
  const unavailable = () => socket.end('{"error":"The current Pi startup changed."}\n');
  const descriptor = startupDescriptor;
  if (!descriptor || !startupRecovery || launch.headless || closing || returning || brokerLost || startupCancelPending ||
      request.terminal !== launch.terminal || request.plan !== descriptor.plan || request.owner !== descriptor.owner ||
      request.session !== descriptor.session || request.attempt !== descriptor.attempt) return unavailable();
  startupCancelPending = true;
  let record;
  try { record = await startupCore(["get", launch.terminal, "--json"], startupSignal()); }
  catch { startupCancelPending = false; return unavailable(); }
  if (!sameStartupRecovery(record) || record.labels?.["herdr.rpc.startup"] !== JSON.stringify(descriptor) ||
      !sameStartupRoute(record, descriptor) || closing || returning || brokerLost ||
      launch.sessionId !== descriptor.session || !sameSavedStartup(descriptor)) {
    startupCancelPending = false;
    return unavailable();
  }
  // Claim synchronously after the last Core check, before acknowledging the request.
  void reopen("tui", "", undefined, false, true);
  startupCancelPending = false;
  socket.end('{"outcome":"switching"}\n');
}
// Pi reopens the last persisted entry as its leaf. Only an entry on that
// branch proves that the operation's continuation will be visible.
function hasContinuation(file, sessionId, operationId, customType) {
  const text = readFileSync(file, "utf8");
  if (!text.endsWith("\n")) return false;
  const lines = text.slice(0, -1).split("\n");
  const header = JSON.parse(lines.shift());
  if (header?.type !== "session" || header.id !== sessionId) return false;
  const entries = new Map();
  let leaf = null;
  for (const line of lines) {
    const entry = JSON.parse(line);
    if (!entry || typeof entry.id !== "string" || !entry.id || entries.has(entry.id) ||
        (entry.parentId !== null && (typeof entry.parentId !== "string" || !entries.has(entry.parentId)))) return false;
    entries.set(entry.id, entry);
    leaf = entry.id;
  }
  let found = false;
  while (leaf !== null) {
    const entry = entries.get(leaf);
    if (!entry) return false;
    if (entry.type === "custom_message" && entry.customType === customType &&
        entry.details?.brokerOperationId === operationId) found = true;
    leaf = entry.parentId;
  }
  return found;
}
// The link is persisted before a Teleport begins. A settled operation and its
// durable plan must agree before the saved side can be reopened; a crash can
// happen after commit but before the broker sends its in-memory notice.
function reconcileFallback() {
  const plan = readPrivateJson(launch.file);
  if (!plan || ![1, 2].includes(plan.version) || plan.terminal !== launch.terminal ||
      typeof plan.entry !== "string" || !isAbsolute(plan.entry) ||
      (plan.node !== undefined && (typeof plan.node !== "string" || !isAbsolute(plan.node))) ||
      (!Object.hasOwn(plan, "teleport") && plan.entry !== launch.entry) ||
      plan.lock !== launch.lock || dirname(plan.lock) !== dirname(launch.file) ||
      !isAbsolute(plan.cwd) || !isAbsolute(plan.sessionFile) || !isAbsolute(plan.hc) ||
      !Array.isArray(plan.args) || !plan.args.every(arg => typeof arg === "string")) {
    throw new Error("Invalid recovery plan");
  }
  if (!Object.hasOwn(plan, "teleport")) return;
  const op = readPrivateJson(plan.teleport, true);
  const location = value => value && typeof value === "object" &&
    typeof value.cwd === "string" && isAbsolute(value.cwd) && !value.cwd.includes("\0") &&
    typeof value.session === "string" && isAbsolute(value.session) && !value.session.includes("\0");
  if (!op || op.version !== 1 || typeof op.id !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(op.id) ||
      !location(op.source) || !location(op.target) || !["committed", "failed"].includes(op.state)) {
    throw new Error("Unsettled or invalid Teleport operation");
  }
  const selected = op.state === "committed" ? op.target : op.source;
  if (plan.cwd !== selected.cwd || plan.sessionFile !== selected.session || plan.sessionId !== launch.sessionId ||
      plan.args[0] !== "--session" || plan.args[1] !== selected.session ||
      plan.args.slice(2).some(arg => arg === "--session" || arg.startsWith("--session=") ||
        arg === "--resume" || arg === "-r" || arg === "--continue" || arg === "-c")) {
    throw new Error("Teleport recovery plan does not match the settled operation");
  }
  const continuation = op.state === "failed" ? "pi-agent-teleport-failure" : "pi-agent-teleport-continuation";
  if (!hasContinuation(selected.session, plan.sessionId, op.id, continuation)) {
    throw new Error("Teleport continuation is not in the active session branch");
  }
  launch.cwd = plan.cwd;
  launch.entry = plan.entry;
  launch.node = plan.node;
  // A normal view switch carries the live model and thinking selection. Keep
  // those arguments only when they still identify the reconciled session;
  // after broker failure, the durable plan is the only trusted fallback.
  if (returning) {
    if (args[0] !== "--session" || args[1] !== selected.session ||
        args.slice(2).some(arg => arg === "--session" || arg.startsWith("--session=") ||
          arg === "--resume" || arg === "-r" || arg === "--continue" || arg === "-c")) {
      throw new Error("Return arguments do not match the settled operation");
    }
  } else {
    args = plan.args;
  }
}

async function waitForStoppedWorker() {
  if (!workerStopped) throw new Error("Broker termination is unknown");
  let timer;
  const timedOut = new Promise(resolve => { timer = setTimeout(() => resolve(false), WAIT_LIMIT_MS); });
  try {
    if (!await Promise.race([workerStopped, timedOut])) throw new Error("Broker termination is unknown");
  } finally {
    clearTimeout(timer);
  }
}

async function reopen(mode, reason = "", runtime, continueTurn = false, waitForStartupShutdown = false) {
  if (closing) return;
  closing = true;
  clearStartupTimer();
  try {
    if (await stop(false, continueTurn, waitForStartupShutdown)) {
      const stopped = "Timed out waiting for Pi to exit; it was killed.";
      diagnostic("pane-failure", stopped);
      if (launch.headless || reason !== FALLBACK_NOTICE) reason = `${reason} ${stopped}`.trim();
    }
    cleanSocketDirectory();
    if (!launch.headless) {
      await waitForStoppedWorker();
      reconcileFallback();
    }
    publishWait("waiting for the writer lock");
    await run("/usr/bin/flock", ["-x", launch.lock, "/usr/bin/true"], "the writer lock");
    waitLabel?.abort();
    if (mode === "restart" && typeof runtime === "string" && runtime.startsWith("file://")) {
      process.chdir(launch.cwd);
      const fallback = JSON.stringify({ hc: launch.hc, cwd: launch.cwd, entry: launch.entry, args, env: {} });
      process.execve(process.execPath, [process.execPath, fileURLToPath(runtime), "refresh", launch.file, launch.view, fallback,
        ...(continueTurn ? ["--continue"] : [])], process.env);
      throw new Error("Could not restart GUI v2.");
    }
    if (launch.headless) {
      // A headless pane has no terminal Pi to return to. Say why and end; the Core decides about another recovery.
      try {
        await run(launch.hc, ["label", launch.terminal, "--json", "herdr.rpc=", "herdr.pi=", "herdr.rpc.transition=", "herdr.rpc.wait=",
          `herdr.rpc.error=${reason || "The headless Pi pane stopped."}`], "the Core label update");
      } catch { /* Core may be restarting. */ }
      cleanSocketDirectory();
      process.exit(1);
    }
    try {
      const openingNotice = reason === FALLBACK_NOTICE
        ? "Pi stopped. Opening the saved session in TUI…" : reason;
      await run(launch.hc, ["label", launch.terminal, "--json", "herdr.rpc=", "herdr.pi=",
        "herdr.rpc.transition=", "herdr.rpc.wait=", `herdr.view=${mode}`, `herdr.rpc.error=${openingNotice}`, `herdr.rpc.attempt=${attempt ?? ""}`], "the Core label update");
    } catch { /* The returning Pi publishes its own labels and acknowledges the fence. */ }
    cleanSocketDirectory();
    process.chdir(launch.cwd);
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env, PI_HERDR_PANE_FENCE: launch.fence, PI_HERDR_PANE_VIEW: mode, PI_HERDR_PANE_ERROR: reason };
    delete env.PI_HERDR_RPC_OWNER;
    if (mode === "gui") env.PI_HERDR_PANE_RECOVERY = launch.file;
    else delete env.PI_HERDR_PANE_RECOVERY;
    process.execve(launch.node ?? process.execPath, [launch.node ?? process.execPath, launch.entry, ...args, ...(continueTurn ? ["--herdr-workflow-recovery"] : [])], env);
  } catch (error) {
    if (cancellation.signal.aborted) return;
    console.error(error instanceof Error ? error.message : "Could not reopen the saved Pi terminal safely.");
    process.exit(1);
  }
}

function failed(reason) {
  const note = launch.recovery?.note;
  // A headless pane has no terminal to reopen: it reports the reason and ends.
  const shared = sharedMode;
  diagnostic("pane-failure", `${reason}${note ? ` ${note}` : ""}`);
  const message = launch.headless ? `${reason}${note ? ` ${note}` : ""}` : FALLBACK_NOTICE;
  if (shared && launch.headless) void reopen("restart", message, launch.runtime, true);
  else void reopen("tui", message, undefined, shared);
}

function lostBroker(reason) {
  if (closing || brokerLost) return;
  brokerLost = true;
  // Shared worker failure is not a broker restart: its volatile stub state is gone.
  if (sharedStarted || !ready || returning || child?.exitCode !== null || child?.signalCode !== null) {
    failed(reason);
    return;
  }
  child.stdout.resume();
  execFile(launch.hc, ["label", launch.terminal, "--json", `herdr.rpc.error=${reason} Switch to TUI to recover.`],
    { timeout: WAIT_LIMIT_MS, signal: brokerLabel.signal, killSignal: "SIGKILL" }, () => { /* Core may be restarting. */ });
}

function handle(message) {
  if (closing) return;
  switch (message.type) {
    case "shared-started":
      sharedStarted = true;
      sharedRegistrationRetired = false;
      break;
    case "shared-registration-retired":
      sharedRegistrationRetired = true;
      break;
    case "startup-phase":
      if (!ready && !returning && Number.isSafeInteger(message.phase) && message.phase > startPhase) {
        startPhase = message.phase;
        startLabel = message.label;
        if (!labelWaiting) startTimer(startLabel);
      }
      break;
    case "label-wait":
      if (ready || returning) break;
      labelWaiting = message.waiting;
      startTimer(labelWaiting ? "waiting for the authenticated Pi label" : startLabel);
      break;
    case "pi-launch":
      spawnPi(message);
      break;
    case "pi-input":
      if (child && message.childId === childId) {
        const id = childId;
        const target = child;
        target.stdin.write(message.chunk, error => toBroker({ type: "pi-written", childId: id, error: error?.message,
          ...(error ? { code: target.exitCode, signal: target.signalCode } : {}) }));
      }
      break;
    case "pi-drained":
      if (child && message.childId === childId) child.stdout.resume();
      break;
    case "pi-end":
      if (child && message.childId === childId) child.stdin.end();
      break;
    case "pi-kill":
      if (child && message.childId === childId) child.kill(message.signal);
      break;
    case "fallback":
      if (typeof message.cwd === "string" && isAbsolute(message.cwd) &&
          Array.isArray(message.args) && message.args.every(arg => typeof arg === "string") &&
          typeof message.sessionId === "string" && message.sessionId) {
        launch.cwd = message.cwd;
        launch.sessionId = message.sessionId;
        args = message.args;
      }
      break;
    case "route-published":
      routePublished = true;
      if (!launch.headless || sharedMode) {
        clearStartupTimer();
        if (!storageWaiting) waitLabel?.abort();
      }
      break;
    case "ready":
      ready = true;
      clearStartupTimer();
      if (!storageWaiting) waitLabel?.abort();
      break;
    case "storage-wait":
      if (!sharedMode || !launch.headless || typeof message.reason !== "string" || !message.reason) break;
      storageWaiting = true;
      clearStartupTimer();
      diagnostic("shared-spool", message.reason);
      publishWait(message.reason.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 256));
      break;
    case "storage-resumed":
      if (!storageWaiting) break;
      storageWaiting = false;
      diagnostic("shared-spool", "Headless storage recovered.");
      if (ready) publishWait("");
      else startTimer(labelWaiting ? "waiting for the authenticated Pi label" : startLabel);
      break;
    case "returning":
      args = message.args;
      attempt = message.attempt;
      returning = true;
      startTimer("waiting for GUI v2 to return to Pi");
      break;
    case "exit":
      args = message.args;
      if (message.reason) failed(message.reason);
      else void reopen(message.mode, "", message.runtime);
      break;
    case "diagnostic":
      diagnostic(message.source, message.message, message.rowId);
      break;
    case "failed":
      lostBroker(message.reason);
      break;
  }
}

// Private /e JSONL request: {op:"increase-spool-quota", owner, session, bytes}.
// owner is the stub PID, session its current session ID, and bytes a positive
// safe integer. The reply is {outcome:"ok"|"error"|"unknown"}; unknown means
// the worker may have applied the increase. Retrying the same monotonic quota
// is safe. This operation is available only to a headless shared pane.
function increaseSpoolQuota(socket, bytes) {
  if (!launch.headless || !sharedMode || !sharedStarted || !worker || workerExited || brokerLost || closing) {
    socket.end(JSON.stringify({ outcome: "error", error: "The headless shared pane is unavailable." }) + "\n");
    return;
  }
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    socket.end(JSON.stringify({ outcome: "error", error: "The quota must be a positive safe integer." }) + "\n");
    return;
  }
  const id = randomUUID();
  const owner = worker;
  let settled = false;
  let timeout;
  const finish = result => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    owner.off("message", onMessage);
    owner.off("exit", onExit);
    owner.off("error", onExit);
    socket.off("close", onClose);
    if (result && !socket.destroyed) socket.end(JSON.stringify(result) + "\n");
  };
  const unknown = { outcome: "unknown", error: "The quota update outcome is unknown." };
  const onMessage = message => {
    if (message?.type !== "shared-quota-result" || message.id !== id || typeof message.ok !== "boolean") return;
    finish(message.ok ? { outcome: "ok" } : { outcome: "error", error: "The quota update was rejected." });
  };
  const onExit = () => finish(unknown);
  const onClose = () => finish();
  owner.on("message", onMessage);
  owner.once("exit", onExit);
  owner.once("error", onExit);
  socket.once("close", onClose);
  socket.setTimeout(WAIT_LIMIT_MS + 1_000);
  timeout = setTimeout(() => finish(unknown), WAIT_LIMIT_MS);
  try { owner.postMessage({ type: "shared-quota", id, bytes }); }
  catch { finish(unknown); }
}

function acceptEscape(socket) {
  socket.setTimeout(WAIT_LIMIT_MS, () => socket.destroy());
  socket.setEncoding("utf8");
  socket.on("error", () => socket.destroy());
  let line = "";
  socket.on("data", part => {
    line += part;
    if (Buffer.byteLength(line) > ESCAPE_REQUEST_BYTES) { socket.destroy(); return; }
    if (!line.includes("\n")) return;
    socket.pause();
    let request;
    try { request = JSON.parse(line); } catch { socket.destroy(); return; }
    if (request?.op === "cancel-startup") {
      void cancelStartup(socket, request);
      return;
    }
    if (request?.owner !== process.pid || request?.session !== launch.sessionId) {
      socket.end('{"error":"The current Pi identity changed."}\n');
      return;
    }
    if (request.op === "increase-spool-quota") {
      increaseSpoolQuota(socket, request.bytes);
      return;
    }
    if (request.op !== "return-tui" && request.op !== "return-tui-if-open") {
      socket.end('{"error":"Unknown pane control operation."}\n');
      return;
    }
    if (launch.headless) { socket.end('{"error":"This agent runs headless and has no terminal view to return to."}\n'); return; }
    if (request.op === "return-tui-if-open" && (closing || returning)) {
      socket.end('{"outcome":"busy"}\n');
      return;
    }
    if (closing) {
      child?.kill("SIGKILL");
      socket.end('{"outcome":"switching"}\n');
      return;
    }
    socket.end('{"outcome":"switching"}\n');
    void reopen("tui");
  });
}

try {
  directory = mkdtempSync("/tmp/pi-rpc-preview-");
  if (sharedMode) sharedMode = prepareSpoolDirectory();
  escape = createServer(acceptEscape);
  escape.on("error", error => failed(`The terminal recovery socket failed: ${error.message}.`));
  startTimer(startLabel);
  escape.listen(join(directory, "e"), () => {
    try { chmodSync(join(directory, "e"), 0o600); }
    catch (error) {
      diagnostic("startup-discovery", error instanceof Error ? error.message : String(error));
      if (!closing) startWorker();
      return;
    }
    void publishStartupDescriptor().catch(error => diagnostic("startup-discovery", error instanceof Error ? error.message : String(error)))
      .finally(() => { if (!closing) startWorker(); });
  });
} catch {
  failed("The GUI v2 broker could not start.");
}

function startWorker() {
  try {
    // The thread shares the pane PID. It can stop without stopping the kept root
    // or closing either of the live Pi child's pipes.
    worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      import(workerData.shared ? workerData.sharedRuntime : workerData.runtime).then(runtime => workerData.shared
        ? runtime.serveSharedPane(workerData.file, workerData.directory, workerData.spoolDirectory, parentPort, workerData.recovery, workerData.view)
        : runtime.serveStagedPane(workerData.file, workerData.view, workerData.directory, parentPort, workerData.recovery)
      ).catch(error => {
        parentPort.postMessage({ type: "diagnostic", source: "broker-load", message: error?.stack ?? String(error) });
        parentPort.postMessage({ type: "failed", reason: "The GUI v2 broker could not load." });
      });
    `, { eval: true, execArgv: [], stderr: true, workerData: { runtime: launch.runtime,
      sharedRuntime: sharedMode ? (launch.sharedRuntime ?? new URL("./rpc-pane-shared-worker.ts", launch.runtime).href) : undefined,
      file: launch.file, view: launch.view, directory, recovery: launch.recovery, shared: sharedMode, spoolDirectory } });
    captureStderr(worker.stderr, "broker-stderr");
    worker.on("message", handle);
    worker.once("error", error => {
      diagnostic("broker-uncaught", error.stack ?? error.message);
      lostBroker("The GUI v2 broker stopped unexpectedly.");
    });
    worker.once("exit", code => {
      workerExited = true;
      lostBroker(`The GUI v2 broker exited (${code})${returning ? " during return to Pi" : ""}.`);
    });
    startTimer(startLabel);
  } catch {
    failed("The GUI v2 broker could not start.");
  }
}

// Closing the pane or App is an explicit forced stop, even during a view switch.
for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]]) {
  process.on(signal, () => {
    cancellation.abort();
    waitLabel?.abort();
    child?.kill("SIGKILL");
    if (closing) {
      cleanSocketDirectory();
      process.exit(code);
    }
    closing = true;
    clearStartupTimer();
    void stop(true).finally(() => {
      cleanSocketDirectory();
      process.exit(code);
    });
  });
}
