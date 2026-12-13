// Staged before Pi shuts down and passed to Node as source, not a file to load after exec.
// This process must be able to reopen the TUI even when the GUI package cannot be loaded.
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

const ESCAPE_REQUEST_BYTES = 1024;
const launch = JSON.parse(process.argv[1]);
let args = launch.args;
let attempt = launch.attempt;
let worker;
let child;
let childClosed;
let directory;
let escape;
let timer;
let ready = false;
let returning = false;
let closing = false;
let brokerLost = false;
let startPhase = 0;
let labelWaiting = false;
let startLabel = "starting the GUI v2 broker";
const cancellation = new AbortController();
const brokerLabel = new AbortController();
let waitLabel;

function clearStartupTimer() {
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
  execFile(launch.hc, ["label", launch.terminal, "--json", `herdr.rpc.wait=${value}`],
    { timeout: WAIT_LIMIT_MS, signal: waitLabel.signal, killSignal: "SIGKILL" }, () => { /* Core may be unavailable. */ });
}

function startTimer(label) {
  clearStartupTimer();
  publishWait(label);
  timer = setTimeout(() => failed(`Timed out while ${label}.`), WAIT_LIMIT_MS);
}

function run(program, args, label) {
  return new Promise((resolve, reject) => {
    execFile(program, args, { timeout: WAIT_LIMIT_MS, signal: cancellation.signal, killSignal: "SIGKILL" }, error => {
      if (error) reject(new Error(error.killed ? `Timed out waiting for ${label}.` : `Could not finish ${label}.`, { cause: error }));
      else resolve();
    });
  });
}

function cleanSocketDirectory() {
  escape?.close();
  if (!directory) return;
  try { rmSync(directory, { recursive: true, force: true }); }
  catch { /* Stale socket files must not prevent the pane from reopening. */ }
}

function toBroker(message) {
  if (!brokerLost && !closing) worker.postMessage(message);
}

function spawnPi(message) {
  if (child) return;
  child = spawn(message.program, message.args, { stdio: ["pipe", "pipe", "inherit"], env: message.env });
  child.on("spawn", () => toBroker({ type: "pi-spawned", pid: child.pid }));
  child.on("error", error => toBroker({ type: "pi-error", error: error.message }));
  child.stdin.on("error", () => { /* The write callback reports errors to the broker. */ });
  child.stdout.on("data", chunk => {
    if (brokerLost || closing) return;
    // At most one read is queued for the broker. When the broker goes away the
    // kept root resumes and drains stdout itself, without closing Pi's pipe.
    child.stdout.pause();
    toBroker({ type: "pi-output", chunk });
  });
  childClosed = new Promise(resolve => child.once("close", (code, signal) => {
    toBroker({ type: "pi-closed", code, signal });
    resolve();
    if (brokerLost && !closing) failed("Pi RPC exited after losing its broker.");
  }));
}

async function stop(force = false) {
  child?.stdout.resume();
  brokerLabel.abort();
  // The broker no longer owns Pi once the supervisor takes over shutdown.
  void worker?.terminate().catch(() => {});
  if (!child) return;
  if (!force) publishWait("waiting for Pi to exit");
  if (force) child.kill("SIGKILL");
  else child.stdin.end();
  let timedOut = false;
  const kill = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, WAIT_LIMIT_MS);
  await childClosed;
  clearTimeout(kill);
  return timedOut;
}

async function reopen(mode, reason = "") {
  if (closing) return;
  closing = true;
  clearStartupTimer();
  try {
    if (await stop()) reason = `${reason} Timed out waiting for Pi to exit; it was killed.`.trim();
    publishWait("waiting for the writer lock");
    await run("/usr/bin/flock", ["-x", launch.lock, "/usr/bin/true"], "the writer lock");
    waitLabel?.abort();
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
      await run(launch.hc, ["label", launch.terminal, "--json", "herdr.rpc=", "herdr.pi=",
        "herdr.rpc.transition=", "herdr.rpc.wait=", `herdr.view=${mode}`, `herdr.rpc.error=${reason}`, `herdr.rpc.attempt=${attempt ?? ""}`], "the Core label update");
    } catch { /* The returning Pi publishes its own labels and acknowledges the fence. */ }
    cleanSocketDirectory();
    process.chdir(launch.cwd);
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env, PI_HERDR_PANE_FENCE: launch.fence, PI_HERDR_PANE_VIEW: mode, PI_HERDR_PANE_ERROR: reason };
    delete env.PI_HERDR_RPC_OWNER;
    if (mode === "gui") env.PI_HERDR_PANE_RECOVERY = launch.file;
    else delete env.PI_HERDR_PANE_RECOVERY;
    process.execve(process.execPath, [process.execPath, launch.entry, ...args], env);
  } catch (error) {
    if (cancellation.signal.aborted) return;
    console.error(error instanceof Error ? error.message : "Could not reopen the saved Pi terminal safely.");
    process.exit(1);
  }
}

function failed(reason) {
  const note = launch.recovery?.note;
  // A headless pane has no terminal to reopen: it reports the reason and ends.
  void reopen("tui", `${reason}${launch.headless ? "" : " Reopening the saved Pi session in the terminal."}${note ? ` ${note}` : ""}`);
}

function lostBroker(reason) {
  if (closing || brokerLost) return;
  brokerLost = true;
  if (!ready || returning || child?.exitCode !== null || child?.signalCode !== null) {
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
      child?.stdin.write(message.chunk, error => toBroker({ type: "pi-written", error: error?.message }));
      break;
    case "pi-drained":
      child?.stdout.resume();
      break;
    case "pi-end":
      child?.stdin.end();
      break;
    case "pi-kill":
      child?.kill(message.signal);
      break;
    case "ready":
      ready = true;
      clearStartupTimer();
      publishWait("");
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
      else void reopen(message.mode);
      break;
    case "failed":
      lostBroker(message.reason);
      break;
  }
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
    if (request?.op !== "return-tui" || request.owner !== process.pid || request.session !== launch.sessionId) {
      socket.end('{"error":"The current Pi identity changed."}\n');
      return;
    }
    if (launch.headless) { socket.end('{"error":"This agent runs headless and has no terminal view to return to."}\n'); return; }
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
  escape = createServer(acceptEscape);
  escape.once("error", () => failed("The terminal recovery socket could not start."));
  escape.listen(join(directory, "e"));
  // The thread shares the pane PID. It can stop without stopping the kept root
  // or closing either of the live Pi child's pipes.
  worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    import(workerData.runtime).then(runtime =>
      runtime.serveStagedPane(workerData.file, workerData.view, workerData.directory, parentPort, workerData.recovery)
    ).catch(() => parentPort.postMessage({ type: "failed", reason: "The GUI v2 broker could not load." }));
  `, { eval: true, execArgv: [], workerData: { runtime: launch.runtime, file: launch.file, view: launch.view, directory,
    recovery: launch.recovery } });
  worker.on("message", handle);
  worker.once("error", () => lostBroker("The GUI v2 broker stopped unexpectedly."));
  worker.once("exit", code => lostBroker(`The GUI v2 broker exited (${code})${returning ? " during return to Pi" : ""}.`));
  startTimer(startLabel);
} catch {
  failed("The GUI v2 broker could not start.");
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
