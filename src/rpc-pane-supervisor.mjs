// Staged before Pi shuts down and passed to Node as source, not a file to load after exec.
// This process must be able to reopen the TUI even when the GUI package cannot be loaded.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { Worker } from "node:worker_threads";

const START_IDLE_MS = 10_000;
const RETURN_MS = 10_000;
const launch = JSON.parse(process.argv[1]);
let args = launch.args;
let worker;
let directory;
let timer;
let returning = false;
let closing = false;
let ready = false;
let startPhase = 0;
let startProgress = 0;
let startLabel = "starting the GUI v2 broker";

function startTimer() {
  clearTimeout(timer);
  timer = setTimeout(() => failed(`No progress for 10 seconds while ${startLabel}.`), START_IDLE_MS);
}

function run(program, args, timeout) {
  execFileSync(program, args, { timeout, stdio: "ignore", killSignal: "SIGKILL" });
}

function cleanSocketDirectory() {
  if (!directory) return;
  try { rmSync(directory, { recursive: true, force: true }); }
  catch { /* Stale socket files must not prevent the pane from reopening. */ }
}

async function reopen(mode, reason = "") {
  if (closing) return;
  closing = true;
  clearTimeout(timer);
  try {
    // Worker termination kills the RPC child via PDEATHSIG. Flock also covers
    // the interval between termination and the child actually losing its file descriptor.
    await worker?.terminate();
    cleanSocketDirectory();
    run("/usr/bin/flock", ["-x", "-w", "15", launch.lock, "/usr/bin/true"], 16_000);
    try {
      run(launch.hc, ["label", launch.terminal, "--json", "herdr.rpc=", "herdr.pi=",
        "herdr.rpc.transition=", `herdr.view=${mode}`, `herdr.rpc.error=${reason}`], 5_000);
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
  void reopen("tui", `${reason} Reopening the saved Pi session in the terminal.${note ? ` ${note}` : ""}`);
}

function handle(message) {
  if (closing) return;
  switch (message.type) {
    case "startup-phase":
      if (!ready && !returning && Number.isSafeInteger(message.phase) && message.phase > startPhase) {
        startPhase = message.phase;
        startLabel = message.label;
        startProgress = 0;
        startTimer();
      }
      break;
    case "startup-progress":
      if (!ready && !returning && message.phase === startPhase && Number.isSafeInteger(message.value) && message.value > startProgress) {
        startProgress = message.value;
        startTimer();
      }
      break;
    case "ready":
      ready = true;
      clearTimeout(timer);
      break;
    case "returning":
      args = message.args;
      returning = true;
      clearTimeout(timer);
      timer = setTimeout(() => failed("Timed out waiting for GUI v2 to return to Pi."), RETURN_MS);
      break;
    case "exit":
      args = message.args;
      if (message.reason) failed(message.reason);
      else void reopen(message.mode);
      break;
    case "failed":
      failed(message.reason);
      break;
  }
}

try {
  directory = mkdtempSync("/tmp/pi-rpc-preview-");
  // The thread shares the pane PID, so the App still sees the RPC Pi as a
  // direct child of the kept root. A broker import failure or exit cannot kill that root.
  worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    import(workerData.runtime).then(runtime =>
      runtime.serveStagedPane(workerData.file, workerData.view, workerData.directory,
        message => parentPort.postMessage(message), workerData.recovery)
    ).catch(() => parentPort.postMessage({ type: "failed", reason: "The GUI v2 broker could not load." }));
  `, { eval: true, execArgv: [], workerData: { runtime: launch.runtime, file: launch.file, view: launch.view, directory,
    recovery: launch.recovery } });
  worker.on("message", handle);
  worker.once("error", () => failed("The GUI v2 broker stopped unexpectedly."));
  worker.once("exit", code => failed(`The GUI v2 broker exited (${code})${returning ? " during return to Pi" : ""}.`));
  startTimer();
} catch {
  failed("The GUI v2 broker could not start.");
}

// A stop from the terminal holder is not a request to switch views.
for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, () => {
    if (closing) return;
    closing = true;
    clearTimeout(timer);
    void Promise.resolve(worker?.terminate()).finally(() => {
      cleanSocketDirectory();
      process.exit(code);
    });
  });
}
