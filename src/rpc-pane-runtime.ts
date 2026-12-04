import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync, realpathSync, writeFileSync, readFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serveRpcPane, type LivePane } from "../scripts/serve-herdr-rpc-preview.ts";
import { preservesStartupLeaf, sessionBoundary, type SessionBoundary } from "./rpc-pane-checkpoint.ts";

const RUNTIME = fileURLToPath(import.meta.url);
const FLOCK = "/usr/bin/flock";
const SETPRIV = "/usr/bin/setpriv";
const ROUTE = "herdr.rpc";
const OWNER = "PI_HERDR_RPC_OWNER";
const PLAN = "PI_HERDR_PANE_RECOVERY";
const FENCE = "PI_HERDR_PANE_FENCE";
const VIEW = "PI_HERDR_PANE_VIEW";
const ERROR = "PI_HERDR_PANE_ERROR";
const CORE_ENV = new Set(["HC_SCOPE", "OSC7577_TOKEN", "HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "COLUMNS", "LINES", "PWD", "OLDPWD", "_", "SHLVL", PLAN, FENCE, VIEW, ERROR]);

type Plan = LivePane["identity"] & { version: 1; entry: string; args: string[]; cwd: string; terminal: string; hc: string; env: string; lock: string; fence: string; sessionBoundary?: SessionBoundary };

function environment(args: string[], recovering = false): string {
  const env = { ...process.env };
  if (recovering) {
    // Pi 1.8 recreates these values before loading extensions. Compare the
    // effective environment, not the Node launcher's pre-Pi environment.
    env.PI_CODING_AGENT = "true";
    env.AI_AGENT = "pi";
    if (args.includes("--offline") || /^(1|true|yes|on)$/i.test(env.PI_OFFLINE ?? "")) {
      env.PI_OFFLINE = "1";
      env.PI_SKIP_VERSION_CHECK = "1";
    }
    const agentDir = args.indexOf("--agent-dir");
    if (agentDir >= 0) env.PI_CODING_AGENT_DIR = args[agentDir + 1];
  }
  const values = Object.entries(env).filter(([key]) => !CORE_ENV.has(key)).sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function exec(program: string, args: string[], env = process.env): never {
  if (!process.execve) throw new Error("Node cannot replace this Pi process.");
  process.execve(program, [program, ...args], env);
  throw new Error("Node did not replace the Pi process.");
}

function core<T = unknown>(hc: string, args: string[]): T {
  const output = execFileSync(hc, args, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
  return output ? JSON.parse(output) as T : undefined as T;
}

function labels(plan: Plan, fields: Record<string, string>): void {
  core(plan.hc, ["label", plan.terminal, "--json", ...Object.entries(fields).map(([name, value]) => `${name}=${value}`)]);
}

export function stageRpcPane(input: Omit<Plan, "version" | "env" | "lock" | "cwd" | "terminal" | "hc" | "fence" | "sessionBoundary">, agentDir: string, hc: string, currentView: string, fence: string) {
  const terminal = process.env.HC_TERMINAL_ID;
  if (!terminal || !process.execve || !isAbsolute(input.entry) || !isAbsolute(hc)) throw new Error("GUI v2 needs a managed Linux Pi terminal.");
  for (const program of [SETPRIV, FLOCK, RUNTIME, input.entry, hc]) accessSync(program, program.endsWith(".ts") || program.endsWith(".js") ? constants.R_OK : constants.X_OK);
  execFileSync(SETPRIV, ["--pdeathsig", "KILL", "/usr/bin/true"], { timeout: 3000, stdio: "ignore" });
  const owner = core<{ pid: number; keep: boolean; state: string; status?: { state?: string } }>(hc, ["get", terminal, "--json"]);
  if (owner.pid !== process.pid || owner.keep !== true || owner.state !== "live") throw new Error("Only the managed Pi at the root of this kept pane can switch modes.");
  if (owner.status?.state === "blocked" || owner.status?.state === "working") throw new Error("Wait for the current Pi turn or dialog before switching.");
  const sessionFile = realpathSync(input.sessionFile);
  if (sessionFile !== input.sessionFile) throw new Error("Reopen this session using its real file path before switching.");
  const top = join(agentDir, "herdr-orchestration", "pane-recovery");
  mkdirSync(top, { recursive: true, mode: 0o700 });
  const dir = lstatSync(top);
  if (!dir.isDirectory() || (dir.mode & 0o077) || dir.uid !== process.getuid?.()) throw new Error("Herdr cannot use the private pane recovery directory.");
  const lock = join(top, `${createHash("sha256").update(sessionFile).digest("hex")}.lock`);
  const file = join(top, `${terminal}-${randomUUID()}.json`);
  const plan: Plan = { ...input, version: 1, env: environment(input.args), lock, cwd: process.cwd(), terminal, hc, fence,
    sessionBoundary: sessionBoundary(sessionFile) };
  writeFileSync(file, JSON.stringify(plan), { flag: "wx", mode: 0o600 });
  // Core installs this command atomically with the input fence, not before.
  return {
    recover: [process.execPath, RUNTIME, "recover", file, currentView],
    start: () => exec(process.execPath, [RUNTIME, "broker", file, currentView]),
  };
}

function loadPlan(file: string): Plan {
  const stat = lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) throw new Error("Unsafe pane recovery plan.");
  const plan = JSON.parse(readFileSync(file, "utf8")) as Plan;
  if (plan.version !== 1 || plan.terminal !== process.env.HC_TERMINAL_ID || !isAbsolute(plan.entry) ||
    !isAbsolute(plan.cwd) || !isAbsolute(plan.sessionFile) || !isAbsolute(plan.hc) ||
    dirname(plan.lock) !== dirname(file) || !Array.isArray(plan.args) || !plan.args.every(arg => typeof arg === "string")) {
    throw new Error("Invalid pane recovery plan.");
  }
  return plan;
}

function waitForWriter(plan: Plan): void {
  execFileSync(FLOCK, ["-x", "-w", "15", plan.lock, "/usr/bin/true"], { timeout: 16000, stdio: "ignore" });
}

function reopen(plan: Plan, file: string, mode: string, reason?: string, args = plan.args): never {
  waitForWriter(plan);
  labels(plan, { [ROUTE]: "", "herdr.rpc.transition": "Reopening Pi…", "herdr.rpc.error": "" });
  process.chdir(plan.cwd);
  return exec(process.execPath, [plan.entry, ...args], { ...process.env, [PLAN]: file, [FENCE]: plan.fence, [VIEW]: mode, [ERROR]: reason ?? "" });
}

async function runBroker(plan: Plan, file: string, mode: string): Promise<void> {
  const boundary = plan.sessionBoundary;
  if (!boundary) throw new Error("Missing saved Pi history boundary.");
  let desired = mode;
  let resumeArgs = plan.args;
  let status: string | undefined;
  await serveRpcPane([], {
    identity: plan,
    preservesStartupLeaf: entries => preservesStartupLeaf(plan.sessionFile, boundary, plan.leafId, entries),
    // The shell exec retains flock's inherited descriptor. Node's execve
    // closes extra descriptors, so it must not sit between flock and Pi.
    launch: { program: SETPRIV, args: ["--pdeathsig", "KILL", FLOCK, "-x", "-n", "-F", plan.lock,
      "/bin/sh", "-c", 'test "$PPID" = "$1" || exit 1; shift; exec "$@"', "pi-rpc-child", String(process.pid),
      process.execPath, plan.entry, "--mode", "rpc", ...plan.args], env: { ...process.env, [OWNER]: String(process.pid) } },
    async start(socket, pid) {
      const record = core<{ labels: Record<string, string> }>(plan.hc, ["get", plan.terminal, "--json"]);
      const pi = JSON.parse(record.labels["herdr.pi"] ?? "null");
      if (pi?.pid !== pid || pi?.session !== plan.sessionId || pi?.rpcOwner !== process.pid || pi?.inspect !== 1) {
        throw new Error("The managed Pi did not establish its Herdr RPC controls.");
      }
      labels(plan, { [ROUTE]: JSON.stringify({ version: 1, owner: process.pid, pid, session: plan.sessionId, socket }),
        "herdr.rpc.transition": "", "herdr.view": "gui-v2" });
    },
    status(next) {
      if (next === status) return;
      status = next;
      const kind = next === "blocked" ? ":kind=question" : "";
      process.stdout.write(`\x1b]7501;state=${next}:app=pi${kind}\x1b\\`);
    },
    exit(reason) { reopen(plan, file, desired, reason, resumeArgs); },
    stop(next, selection, deadline) {
      // An expired or rejected return leaves the running writer's recovery mode alone.
      try {
        labels(plan, { "herdr.rpc.transition": "Returning to Pi…" });
        if (performance.now() >= deadline) throw new Error("The switch took too long. Try again.");
      }
      catch (error) {
        try { labels(plan, { "herdr.rpc.transition": "" }); } catch { /* Core may be unreachable. */ }
        throw error;
      }
      desired = next;
      // Model and reasoning can have changed while the RPC pane was active.
      resumeArgs = [...plan.args.slice(0, -4), "--model", selection.model, "--thinking", selection.thinking];
    },
  });
}

async function main([action, file, option]: string[]): Promise<void> {
  if (!file || !option || process.platform !== "linux") throw new Error("Invalid managed Pi pane launch.");
  const plan = loadPlan(file);
  if (action === "recover") {
    if (environment(plan.args, true) !== plan.env) {
      const error = "Pi could not reopen: its launch environment changed. Reopen the saved session with its original configuration.";
      labels(plan, { [ROUTE]: "", "herdr.pi": "", "herdr.rpc.transition": "", "herdr.rpc.error": error, "herdr.view": "tui" });
      throw new Error(error);
    }
    reopen(plan, file, option, "The GUI v2 process ended. The saved terminal session was reopened.");
  } else if (action === "broker") {
    try {
      labels(plan, { "herdr.rpc.transition": "Opening GUI v2…", "herdr.rpc.error": "" });
      await runBroker(plan, file, option);
    }
    catch { reopen(plan, file, option, "GUI v2 could not start. The saved terminal session was reopened."); }
  } else throw new Error("Unknown managed Pi pane launch.");
}

if (process.argv[1] && resolve(process.argv[1]) === RUNTIME) void main(process.argv.slice(2)).catch(error => {
  const message = error instanceof Error ? error.message : "Cannot reopen this Pi pane.";
  // Child-process errors can include argv or stderr. Never print those details.
  console.error(message.includes("Command failed") ? "Pi pane recovery command failed. Reopen the saved session from Pi." : message);
  process.exitCode = 1;
});
