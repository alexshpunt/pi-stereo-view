// Staged before Pi shuts down and passed to Node as source, not a file to load after exec.
// This process must be able to reopen the TUI even when the GUI package cannot be loaded.
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

const START_IDLE_MS = 10_000;
const RETURN_MS = 10_000;
const STOP_GRACE_MS = 5_000;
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
let startProgress = 0;
let labelWaiting = false;
let writerPhase = false;
let writerWatchdog;
let startLabel = "starting the GUI v2 broker";

function clearStartupTimers() {
  clearTimeout(timer);
  writerWatchdog?.stop();
  writerWatchdog = undefined;
}

function startTimer() {
  clearTimeout(timer);
  timer = setTimeout(() => failed(`No progress for 10 seconds while ${startLabel}.`), START_IDLE_MS);
}

function startWriterTimer() {
  writerWatchdog = watchPiWriter({
    readStat() {
      if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
      return readFile(`/proc/${child.pid}/stat`, "utf8").catch(() => undefined);
    },
    onTimeout(kind) {
      failed(kind === "cap" ? `Timed out after 90 seconds while ${startLabel}.`
        : `No progress for 10 seconds while ${startLabel}.`);
    },
  });
}

function run(program, args, timeout) {
  execFileSync(program, args, { timeout, stdio: "ignore", killSignal: "SIGKILL" });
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
    if (chunk.length > 0) writerWatchdog?.output();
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

async function stop() {
  child?.stdout.resume();
  // A wedged broker must not delay the explicit escape. It no longer owns
  // the Pi process; exec also ends any worker that is still unwinding.
  void worker?.terminate().catch(() => {});
  if (!child) return;
  const kill = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
  child.stdin.end();
  await childClosed;
  clearTimeout(kill);
}

async function reopen(mode, reason = "") {
  if (closing) return;
  closing = true;
  clearStartupTimers();
  try {
    await stop();
    cleanSocketDirectory();
    run("/usr/bin/flock", ["-x", "-w", "15", launch.lock, "/usr/bin/true"], 16_000);
    if (launch.headless) {
      // A headless pane has no terminal Pi to return to. Say why and end; the Core decides about another recovery.
      try {
        run(launch.hc, ["label", launch.terminal, "--json", "herdr.rpc=", "herdr.pi=", "herdr.rpc.transition=",
          `herdr.rpc.error=${reason || "The headless Pi pane stopped."}`], 5_000);
      } catch { /* Core may be restarting. */ }
      process.exit(1);
    }
    try {
      run(launch.hc, ["label", launch.terminal, "--json", "herdr.rpc=", "herdr.pi=",
        "herdr.rpc.transition=", `herdr.view=${mode}`, `herdr.rpc.error=${reason}`, `herdr.rpc.attempt=${attempt ?? ""}`], 5_000);
    } catch { /* The returning Pi publishes its own labels and acknowledges the fence. */ }
    process.chdir(launch.cwd);
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env, PI_HERDR_PANE_FENCE: launch.fence, PI_HERDR_PANE_VIEW: mode, PI_HERDR_PANE_ERROR: reason };
    delete env.PI_HERDR_RPC_OWNER;
    if (mode === "gui") env.PI_HERDR_PANE_RECOVERY = launch.file;
    else delete env.PI_HERDR_PANE_RECOVERY;
    process.execve(process.execPath, [process.execPath, launch.entry, ...args], env);
  } catch {
    console.error("Could not reopen the saved Pi terminal safely.");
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
    { timeout: 5000, killSignal: "SIGKILL" }, () => { /* Core may be restarting. */ });
}

function handle(message) {
  if (closing) return;
  switch (message.type) {
    case "startup-phase":
      if (!ready && !returning && Number.isSafeInteger(message.phase) && message.phase > startPhase) {
        startPhase = message.phase;
        startLabel = message.label;
        startProgress = 0;
        clearStartupTimers();
        writerPhase = message.writer === true;
        if (!labelWaiting) {
          if (writerPhase) startWriterTimer();
          else startTimer();
        }
      }
      break;
    case "label-wait":
      if (ready || returning) break;
      labelWaiting = message.waiting;
      clearStartupTimers();
      if (!labelWaiting && !ready && !returning) {
        if (writerPhase) startWriterTimer();
        else startTimer();
      }
      break;
    case "startup-progress":
      if (!ready && !returning && !labelWaiting && !writerWatchdog && message.phase === startPhase &&
          Number.isSafeInteger(message.value) && message.value > startProgress) {
        startProgress = message.value;
        startTimer();
      }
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
      clearStartupTimers();
      break;
    case "returning":
      args = message.args;
      attempt = message.attempt;
      returning = true;
      clearStartupTimers();
      timer = setTimeout(() => failed("Timed out waiting for GUI v2 to return to Pi."), RETURN_MS);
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
  socket.setTimeout(3000, () => socket.destroy());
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
    if (closing) { socket.end('{"error":"Pi is already switching views."}\n'); return; }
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
  startTimer();
} catch {
  failed("The GUI v2 broker could not start.");
}

// A stop from the terminal holder is not a request to switch views.
for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, () => {
    if (closing) return;
    closing = true;
    clearStartupTimers();
    void stop().finally(() => {
      cleanSocketDirectory();
      process.exit(code);
    });
  });
}
