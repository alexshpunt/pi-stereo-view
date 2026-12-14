import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, copyFileSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import type { MessagePort } from "node:worker_threads";
import { RpcPaneProcess } from "./rpc-pane-process.ts";
import type { LivePane } from "../scripts/serve-herdr-rpc-preview.ts";
import { savedSessionPosition, sessionBoundary, type SessionBoundary } from "./rpc-pane-checkpoint.ts";
import { effectiveAgentDir, launchEnvironment, restoreLaunchEnvironment, storedLaunchEnvironment } from "./rpc-launch-env.ts";
import { confirmRecoveryReady, keepRecovery, type RecoveryRecord } from "./rpc-pane-keep.ts";
import { RpcPaneStartupError } from "./rpc-pane-startup.ts";
import { historyMetric } from "./rpc-history-telemetry.ts";
import { installedRuntime, runtimeFingerprint } from "./rpc-installed.ts";
import { WAIT_LIMIT_MS } from "./rpc-wait-limit.mjs";
import { HeadlessLaunchError, checkHeadlessArgs, findHc, findPiEntry, headlessChildArgs, headlessResumeArgs, loadPiPackage, openSession, splitAgentDir } from "./rpc-headless-launch.ts";
import { listenTeleportChannel } from "./rpc-pane-teleport-channel.ts";
import { BRIDGE_SOCKET_ENV, BRIDGE_TOKEN_ENV } from "./terminal-bridge-hub.ts";
import { ASK_BRIDGE_SOCKET_ENV, ASK_BRIDGE_TOKEN_ENV } from "./ask-bridge-hub.ts";
import { readTeleportRecord, writeTeleportRecord, type TeleportLocation, type TeleportRecord } from "./rpc-pane-teleport-record.ts";

const RUNTIME = fileURLToPath(import.meta.url);
const SUPERVISOR = new URL("./rpc-pane-supervisor.mjs", import.meta.url);
const WRITER_WATCHDOG = new URL("./rpc-pane-writer-watchdog.mjs", import.meta.url);
const WAIT_LIMIT = new URL("./rpc-wait-limit.mjs", import.meta.url);
const DIAGNOSTICS = new URL("./rpc-pane-diagnostics.mjs", import.meta.url);
const SHARED_STUB_SOURCES = ["rpc-pane-spool.mjs", "rpc-pane-journal.mjs", "rpc-pane-pending-ui.mjs",
  "rpc-pane-stream.mjs", "rpc-pane-child-identity.mjs", "rpc-pane-proxies.mjs", "rpc-pane-mutations.mjs", "rpc-pane-reattach.mjs",
  "rpc-pane-live.mjs", "rpc-pane-attachment.mjs"]
  .map(name => new URL(`./${name}`, import.meta.url));

/** The kept root's recovery must work even if package files disappear after exec. */
export function stagedSupervisorSource(): string {
  return [WAIT_LIMIT, WRITER_WATCHDOG, DIAGNOSTICS, ...SHARED_STUB_SOURCES, SUPERVISOR].map(path => readFileSync(path, "utf8")).join("\n");
}
const LABEL_POLL_MS = 300;
const FLOCK = "/usr/bin/flock";
const SETPRIV = "/usr/bin/setpriv";
const ROUTE = "herdr.rpc";
const OWNER = "PI_HERDR_RPC_OWNER";
const PLAN = "PI_HERDR_PANE_RECOVERY";
const FENCE = "PI_HERDR_PANE_FENCE";
const VIEW = "PI_HERDR_PANE_VIEW";
const ERROR = "PI_HERDR_PANE_ERROR";
/** Version 1 stored a hash of the whole environment; version 2 stores the allow-listed values (LPT-2250). */
const PLAN_VERSIONS = [1, 2];
const PLAN_VERSION = 2;
/** The view a headless pane's recovery command passes: it is never "tui" or "gui". */
const HEADLESS_VIEW = "headless";

type Plan = LivePane["identity"] & { version: number; entry: string; args: string[]; cwd: string; terminal: string; hc: string;
  env: Record<string, string> | string; lock: string; fence: string; sessionBoundary?: SessionBoundary; attempt?: string;
  /** Started by `launch` straight in Pi RPC (LPT-2655): there is no terminal Pi, so no failure or exit ever reopens one. */
  headless?: true;
  /** The launch selection is retained for a session that has no saved messages. */
  resumeArgs?: string[]; agentDir?: string; teleport?: string };

/** What a TUI needs to reopen the same session and folder without the plan. It travels in the recovery command itself. */
type Fallback = { hc: string; cwd: string; entry: string; args: string[]; env: Record<string, string> };

type BrokerNotice =
  | { type: "ready" }
  | { type: "storage-wait"; reason: string }
  | { type: "storage-resumed" }
  | { type: "label-wait"; waiting: boolean }
  | { type: "startup-phase"; phase: number; label: string; writer: boolean }
  | { type: "startup-progress"; phase: number; value: number }
  | { type: "fallback"; cwd: string; args: string[]; sessionId: string }
  | { type: "returning"; args: string[]; attempt?: string }
  | { type: "exit"; mode: string; args: string[]; reason?: string; runtime?: string }
  | { type: "failed"; reason: string }
  | { type: "diagnostic"; source: string; message: string; rowId?: string };

type RecoveredLaunch = { position: Awaited<ReturnType<typeof savedSessionPosition>>; note: string };
type Supervision = { directory: string; port: MessagePort; notify(message: BrokerNotice): void };

/** An error whose message is safe to show: it never carries a path or an argument. */
class PaneError extends Error {}

/** The effects of the runtime, so a test can run recovery without replacing its own process. */
export type Host = {
  env: NodeJS.ProcessEnv;
  exec(program: string, args: string[], env: NodeJS.ProcessEnv): never;
  chdir(dir: string): void;
  labels(hc: string, terminal: string, fields: Record<string, string>): void;
  waitForWriter(plan: Plan): void;
  keep(terminal: string, record: RecoveryRecord): Promise<unknown>;
  serve(plan: Plan, file: string, view: string, recovery: RecoveredLaunch): Promise<void>;
  reopen(plan: Plan, reason: string): never;
  checkEntry(entry: string): void;
};

function exec(program: string, args: string[], env: NodeJS.ProcessEnv = process.env): never {
  if (!process.execve) throw new Error("Node cannot replace this Pi process.");
  process.execve(program, [program, ...args], env);
  throw new Error("Node did not replace the Pi process.");
}

function core<T = unknown>(hc: string, args: string[]): T {
  const output = execFileSync(hc, args, { encoding: "utf8", timeout: WAIT_LIMIT_MS, stdio: ["ignore", "pipe", "pipe"] });
  return output ? JSON.parse(output) as T : undefined as T;
}

function setLabels(hc: string, terminal: string, fields: Record<string, string>): void {
  core(hc, ["label", terminal, "--json", ...Object.entries(fields).map(([name, value]) => `${name}=${value}`)]);
}

function labels(plan: Plan, fields: Record<string, string>): void {
  setLabels(plan.hc, plan.terminal, fields);
}

function recoveryDirectory(agentDir: string): string {
  const top = join(agentDir, "herdr-orchestration", "pane-recovery");
  mkdirSync(top, { recursive: true, mode: 0o700 });
  const dir = lstatSync(top);
  if (!dir.isDirectory() || (dir.mode & 0o077) || dir.uid !== process.getuid?.()) throw new Error("Herdr cannot use the private pane recovery directory.");
  return top;
}

export function stageRpcPane(input: Omit<Plan, "version" | "env" | "lock" | "cwd" | "terminal" | "hc" | "fence" | "sessionBoundary">, agentDir: string, hc: string, currentView: string, fence: string) {
  historyMetric({ diagnostic: "stereo-history-handoff", point: "stage-requested" });
  const installed = installedRuntime(import.meta.url, agentDir);
  const terminal = process.env.HC_TERMINAL_ID;
  if (!terminal || !process.execve || !isAbsolute(input.entry) || !isAbsolute(hc)) throw new Error("GUI v2 needs a managed Linux Pi terminal.");
  for (const program of [SETPRIV, FLOCK, fileURLToPath(installed.runtime), input.entry, hc]) accessSync(program, program.endsWith(".ts") || program.endsWith(".js") ? constants.R_OK : constants.X_OK);
  execFileSync(SETPRIV, ["--pdeathsig", "KILL", "/usr/bin/true"], { timeout: WAIT_LIMIT_MS, stdio: "ignore" });
  const owner = core<{ pid: number; keep: boolean; state: string; status?: { state?: string } }>(hc, ["get", terminal, "--json"]);
  if (owner.pid !== process.pid || owner.keep !== true || owner.state !== "live") throw new Error("Only the managed Pi at the root of this kept pane can switch modes.");
  if (owner.status?.state === "blocked" || owner.status?.state === "working") throw new Error("Wait for the current Pi turn or dialog before switching.");
  const sessionFile = realpathSync(input.sessionFile);
  if (sessionFile !== input.sessionFile) throw new Error("Reopen this session using its real file path before switching.");
  const top = recoveryDirectory(agentDir);
  const lock = join(top, `${createHash("sha256").update(sessionFile).digest("hex")}.lock`);
  const file = join(top, `${terminal}-${randomUUID()}.json`);
  const env = launchEnvironment(process.env, input.args);
  const plan: Plan = { ...input, version: PLAN_VERSION, env, lock, cwd: process.cwd(), terminal, hc, fence, agentDir,
    sessionBoundary: sessionBoundary(sessionFile) };
  writeFileSync(file, JSON.stringify(plan), { flag: "wx", mode: 0o600 });
  const fallback: Fallback = { hc, cwd: plan.cwd, entry: input.entry, args: input.args, env };
  const command = recoverCommand(file, currentView, JSON.stringify(fallback), fileURLToPath(installed.runtime));
  // Capture the installed supervisor before committing the fence.
  const start = stageSupervisor(plan, file, currentView, undefined, installed);
  historyMetric({ diagnostic: "stereo-history-handoff", point: "stage-prepared" });
  // App authorizes any login prefix on the Core connection that commits the fence.
  return {
    recover: command,
    // The same command as the Core's recovery record (crash report 2.1): argv, folder and the allow-listed environment.
    record: { command, folder: plan.cwd, env } satisfies RecoveryRecord,
    start,
  };
}

function stageSupervisor(plan: Plan, file: string, view: string, recovery?: RecoveredLaunch,
  installed = { runtime: import.meta.url, supervisor: SUPERVISOR, watchdog: WRITER_WATCHDOG }): () => never {
  const { lock, cwd, entry, args, hc, terminal, fence, sessionId } = plan;
  const supervisor = readFileSync(installed.supervisor, "utf8");
  const diagnosticPath = new URL("./rpc-pane-diagnostics.mjs", installed.supervisor);
  // A managed profile can still point at an older compatible supervisor which has no diagnostic helper.
  const diagnostics = supervisor.includes("createPaneDiagnosticLog(") ? readFileSync(diagnosticPath, "utf8") : "";
  const source = [readFileSync(WAIT_LIMIT, "utf8"), readFileSync(installed.watchdog, "utf8"), diagnostics, supervisor].join("\n");
  const launch = JSON.stringify({ runtime: installed.runtime, view, file, lock, cwd, entry, args, hc, terminal, fence, sessionId,
    recovery, attempt: recovery ? undefined : plan.attempt, headless: plan.headless });
  return () => {
    historyMetric({ diagnostic: "stereo-history-handoff", point: "supervisor-exec" });
    return exec(process.execPath, ["--input-type=module", "--eval", source, "--", launch]);
  };
}

function recoverCommand(file: string, view: string, fallback: string, runtime = RUNTIME): string[] {
  return [process.execPath, runtime, "recover", file, view, fallback];
}

function loadPlan(file: string): Plan {
  let plan: Plan;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) throw new PaneError("Unsafe pane recovery plan.");
    plan = JSON.parse(readFileSync(file, "utf8")) as Plan;
  } catch (error) {
    throw error instanceof PaneError ? error : new PaneError("The saved GUI v2 launch plan is missing or unreadable.");
  }
  if (!PLAN_VERSIONS.includes(plan?.version)) throw new PaneError("The saved GUI v2 launch plan has an unknown version.");
  if (plan.terminal !== process.env.HC_TERMINAL_ID || !isAbsolute(plan.entry) ||
    !isAbsolute(plan.cwd) || !isAbsolute(plan.sessionFile) || !isAbsolute(plan.hc) ||
    (plan.teleport !== undefined && (typeof plan.teleport !== "string" || !isAbsolute(plan.teleport))) ||
    dirname(plan.lock) !== dirname(file) || !Array.isArray(plan.args) || !plan.args.every(arg => typeof arg === "string")) {
    throw new PaneError("Invalid pane recovery plan.");
  }
  return plan;
}

const TELEPORT_LIMIT_MS = 60_000;

/** Replace a plan atomically and durably; recovery uses it as the operation's stable pointer. */
function savePlan(file: string, plan: Plan): void {
  const directory = dirname(file);
  const temporary = join(directory, `.plan-${randomUUID()}.tmp`);
  let renamed = false;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(plan)); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(temporary, file);
    renamed = true;
    const dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally {
    if (!renamed) rmSync(temporary, { force: true });
  }
}

function sessionHeader(file: string): { id: string; cwd: string } {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(64 * 1024);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    const end = bytes.indexOf(10, 0);
    if (end < 0 || end >= size) throw new Error("Invalid teleport session header.");
    const value: unknown = JSON.parse(bytes.subarray(0, end).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid teleport session header.");
    const header = value as Record<string, unknown>;
    if (header.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string") {
      throw new Error("Invalid teleport session header.");
    }
    return { id: header.id, cwd: header.cwd };
  } finally { closeSync(fd); }
}

function validateLocation(location: TeleportLocation, sessionId: string): void {
  if (realpathSync(location.cwd) !== location.cwd || !lstatSync(location.cwd).isDirectory() ||
      realpathSync(location.session) !== location.session || !lstatSync(location.session).isFile()) {
    throw new Error("Teleport destination is not a canonical directory and session.");
  }
  const header = sessionHeader(location.session);
  if (header.id !== sessionId || header.cwd !== location.cwd) throw new Error("Teleport destination session identity does not match.");
}

function sessionArgs(args: string[], oldFile: string, newFile: string): string[] {
  if (args[0] !== "--session" || args[1] !== oldFile) throw new Error("The pane launch does not identify its saved session.");
  return [args[0], newFile, ...args.slice(2)];
}

function selectionArgs(args: string[], selection: { model: string; thinking: string }): string[] {
  const slash = selection.model.indexOf("/");
  if (slash < 1 || slash === selection.model.length - 1 || !selection.thinking) throw new Error("Pi has no current model selection.");
  const suffix = args.length >= 6 && args.at(-6) === "--provider" && args.at(-4) === "--model" && args.at(-2) === "--thinking" ? 6 : 0;
  return [...args.slice(0, args.length - suffix), "--provider", selection.model.slice(0, slash),
    "--model", selection.model.slice(slash + 1), "--thinking", selection.thinking];
}

async function planAt(plan: Plan, location: TeleportLocation): Promise<Plan> {
  validateLocation(location, plan.sessionId);
  const position = await savedSessionPosition(location.session);
  return { ...plan, ...position, cwd: location.cwd, sessionFile: location.session,
    args: sessionArgs(plan.args, plan.sessionFile, location.session),
    ...(plan.resumeArgs ? { resumeArgs: sessionArgs(plan.resumeArgs, plan.sessionFile, location.session) } : {}) };
}

/** A crash chooses the target only when the durable operation says it committed. */
async function reconcileTeleport(file: string, plan: Plan): Promise<Plan> {
  if (!plan.teleport) return plan;
  const record = readTeleportRecord(plan.teleport);
  const matches = (location: TeleportLocation) => location.cwd === plan.cwd && location.session === plan.sessionFile;
  if (!matches(record.source) && !matches(record.target)) throw new Error("Teleport recovery does not match the saved pane.");
  const destination = record.state === "committed" ? record.target : record.source;
  if (record.state === "prepared") writeTeleportRecord(plan.teleport, { ...record, state: "failed", error: "The move was interrupted before it committed." });
  const recovered = await planAt(plan, destination);
  savePlan(file, recovered);
  return recovered;
}

function waitForWriter(plan: Plan): void {
  execFileSync(FLOCK, ["-x", plan.lock, "/usr/bin/true"], { timeout: WAIT_LIMIT_MS, stdio: "ignore" });
}

function reopen(plan: Plan, reason: string): never {
  waitForWriter(plan);
  // A headless pane never becomes a terminal Pi: it reports why and ends, and the Core decides about another recovery.
  if (plan.headless) {
    try { labels(plan, { [ROUTE]: "", "herdr.pi": "", "herdr.rpc.transition": "", "herdr.rpc.error": reason }); } catch { /* Core may be unreachable. */ }
    throw new PaneError(reason);
  }
  try {
    labels(plan, { [ROUTE]: "", "herdr.pi": "", "herdr.rpc.transition": "", "herdr.rpc.error": reason, "herdr.view": "tui" });
  } catch { /* The returning Pi publishes its own labels and acknowledges the fence. */ }
  process.chdir(plan.cwd);
  const env: NodeJS.ProcessEnv = { ...process.env, [FENCE]: plan.fence, [VIEW]: "tui", [ERROR]: reason };
  delete env[OWNER];
  delete env[PLAN];
  return exec(process.execPath, [plan.entry, ...plan.args], env);
}

/**
 * The arguments of the RPC child after its entry file. `recovered` is true only when the Core's recovery command
 * started this pane: the child then gets `--herdr-workflow-recovery`, and Herdr's orchestration extension makes it
 * continue a turn the loss cut off (LPT-2249). A switch from the terminal, and every later start of the same pane,
 * leaves it out, so only a real recovery can prompt the model. It is added here and never stored in `plan.args`,
 * which `stop()` below and the reopened terminal Pi reuse.
 */
export function rpcChildArgs(plan: { args: string[] }, recovered: boolean): string[] {
  return ["--mode", "rpc", ...plan.args, ...(recovered ? ["--herdr-workflow-recovery"] : [])];
}

/** Prepare the exact child and controller inputs before the staged supervisor starts Pi.
 * It returns local launch data only; the supervisor sends the explicit controller fields,
 * never the inherited environment, to the shared broker. */
export async function prepareSharedPane(file: string, directory: string, recovery?: RecoveredLaunch) {
  const saved = loadPlan(file);
  if (saved.teleport) throw new PaneError("Shared broker startup cannot yet recover a Teleport operation.");
  const resumed = recovery && saved.headless && saved.resumeArgs
    ? { args: headlessResumeArgs(await loadPiPackage(saved.entry), saved.sessionFile, saved.resumeArgs) } : undefined;
  const plan = { ...saved, ...resumed, ...recovery?.position };
  if (!plan.sessionBoundary) throw new Error("Missing saved Pi history boundary.");
  const entry = realpathSync(plan.entry);
  const bridgeTokens = {
    terminal: randomBytes(24).toString("hex"),
    ask: randomBytes(24).toString("hex"),
    ...(plan.headless ? { process: randomBytes(24).toString("hex") } : {}),
  };
  const env: NodeJS.ProcessEnv = { ...process.env, [OWNER]: String(process.pid), PI_PASTE_RPC_COMPOSER: "1", PI_STEREO_HISTORY: "1",
    [BRIDGE_SOCKET_ENV]: join(directory, "t"), [BRIDGE_TOKEN_ENV]: bridgeTokens.terminal,
    [ASK_BRIDGE_SOCKET_ENV]: join(directory, "a"), [ASK_BRIDGE_TOKEN_ENV]: bridgeTokens.ask };
  delete env.PI_STEREO_PROCESS_SOCKET;
  delete env.PI_STEREO_PROCESS_TOKEN;
  if (bridgeTokens.process) {
    env.PI_STEREO_PROCESS_SOCKET = join(directory, "p");
    env.PI_STEREO_PROCESS_TOKEN = bridgeTokens.process;
  }
  return {
    runtime: entry,
    sessionId: plan.sessionId,
    sessionFile: plan.sessionFile,
    headless: plan.headless === true,
    controller: {
      cwd: plan.cwd,
      agentDir: plan.agentDir ?? effectiveAgentDir(process.env.PI_CODING_AGENT_DIR, plan.cwd),
      directory,
      terminal: plan.terminal,
      model: plan.model,
      thinking: plan.thinking,
      leafId: plan.leafId,
      initialBoundary: plan.sessionBoundary,
      bridgeTokens,
    },
    launch: {
      program: SETPRIV,
      args: ["--pdeathsig", "KILL", FLOCK, "-x", "-n", "-F", plan.lock,
        "/bin/sh", "-c", 'test "$PPID" = "$1" || exit 1; shift; exec "$@"', "pi-rpc-child",
        String(process.pid), process.execPath, plan.entry, ...rpcChildArgs(plan, recovery !== undefined)],
      env,
      cwd: plan.cwd,
    },
  };
}

function verifySharedRoute(plan: Plan, socket: string, pid: number): void {
  const record = core<{ labels: Record<string, string> }>(plan.hc, ["get", plan.terminal, "--json"]);
  const route = JSON.parse(record.labels[ROUTE] || "null");
  const pi = JSON.parse(record.labels["herdr.pi"] || "null");
  if (route?.version !== 1 || route.owner !== process.pid || route.pid !== pid || route.session !== plan.sessionId ||
      route.socket !== socket || pi?.pid !== pid || pi?.session !== plan.sessionId || pi?.rpcOwner !== process.pid || pi?.inspect !== 1) {
    throw new Error("Core did not confirm the Pi route and identity.");
  }
}
/** Pane-owned Core publication and durable switch state, independent of a broker generation. */
export function sharedPaneLifecycle(file: string, recovery: RecoveredLaunch | undefined,
  notify: (message: BrokerNotice) => void) {
  const plan = loadPlan(file);
  if (plan.teleport) throw new PaneError("Shared broker startup cannot yet recover a Teleport operation.");
  let desired = "gui";
  let resumeArgs = plan.args;
  let status: string | undefined;
  let publishedRoute: { socket: string; pid: number } | undefined;
  return {
    waitForChild(pid: number, signal?: AbortSignal) { return waitForRpcLabel(plan, pid, signal); },
    start(socket: string, pid: number) {
      labels(plan, { [ROUTE]: JSON.stringify({ version: 1, owner: process.pid, pid, session: plan.sessionId, socket,
        ...(plan.headless ? { agentDir: plan.agentDir ?? effectiveAgentDir(process.env.PI_CODING_AGENT_DIR, plan.cwd) } : {}) }),
        "herdr.rpc.transition": "", "herdr.rpc.error": recovery?.note ?? "", "herdr.view": "gui-v2",
        "herdr.rpc.attempt": recovery ? "" : plan.attempt ?? "" });
      verifySharedRoute(plan, socket, pid);
      publishedRoute = { socket, pid };
    },
    async ready(signal: AbortSignal) {
      if (!publishedRoute) throw new Error("The Pi route was not published.");
      verifySharedRoute(plan, publishedRoute.socket, publishedRoute.pid);
      const { HC_TERMINAL_SOCKET: socket, HC_SCOPE: scope } = process.env;
      if (socket && scope) await confirmRecoveryReady(socket, plan.terminal, process.pid, scope, signal);
      verifySharedRoute(plan, publishedRoute.socket, publishedRoute.pid);
      notify({ type: "ready" });
    },
    status(next: string) {
      if (next === status) return;
      status = next;
      const kind = next === "blocked" ? ":kind=question" : "";
      process.stdout.write(`\x1b]7501;state=${next}:app=pi${kind}\x1b\\`);
    },
    stop(next: "gui" | "tui", selection: { model: string; thinking: string }, deadline: number, attempt?: string) {
      try {
        labels(plan, { "herdr.rpc.transition": "Returning to Pi…", "herdr.rpc.attempt": attempt ?? "", "herdr.rpc.error": "" });
        if (performance.now() >= deadline) throw new Error("The switch took too long. Try again.");
      } catch (error) {
        try { labels(plan, { "herdr.rpc.transition": "" }); } catch { /* Core may be unreachable. */ }
        throw error;
      }
      desired = next;
      resumeArgs = [...plan.args.slice(0, -4), "--model", selection.model, "--thinking", selection.thinking];
      notify({ type: "returning", args: resumeArgs, attempt });
    },
    async exit(reason?: string) {
      if (!plan.headless && (desired === "tui" || reason)) await keepPlainPi(plan, resumeArgs).catch(() => {});
      notify({ type: "exit", mode: desired, args: resumeArgs, reason });
    },
  };
}

type TeleportHooks = {
  directory: string;
  env: NodeJS.ProcessEnv;
  holdWritesUntilReady: boolean;
  relocation(stop: () => Promise<void>, selection: () => Promise<{ model: string; thinking: string }>): void;
  ready(): Promise<void>;
  exited(reason?: string): boolean;
};

async function runBroker(plan: Plan, mode: string, supervision: Supervision, file: string, recovery?: RecoveredLaunch, teleport?: TeleportHooks): Promise<void> {
  const boundary = plan.sessionBoundary;
  if (!boundary) throw new Error("Missing saved Pi history boundary.");

  // The standalone broker has no Pi extension loader. Resolve its peers as if the exact CLI
  // used by the RPC child imported them, even if a checkout has its own copies.
  const cli = pathToFileURL(realpathSync(plan.entry)).href;
  const sourceRoots = ["./", "../scripts/"].map(path => new URL(path, import.meta.url).href);
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const isPeer = specifier === "@earendil-works/pi-tui" || specifier === "@earendil-works/pi-coding-agent";
      if (isPeer && sourceRoots.some(root => context.parentURL?.startsWith(root))) {
        return nextResolve(specifier, { ...context, parentURL: cli });
      }
      return nextResolve(specifier, context);
    },
  });
  const { VERSION: piVersion, parseArgs, SessionManager } = await import("@earendil-works/pi-coding-agent");
  // Once Teleport's own continuation is persisted, a later loss is an ordinary
  // workflow recovery. Before that point Teleport alone must resume the turn.
  let resumeWorkflow = recovery !== undefined;
  if (resumeWorkflow && plan.teleport) {
    const operation = readTeleportRecord(plan.teleport);
    const customType = operation.state === "committed" ? "pi-agent-teleport-continuation" : "pi-agent-teleport-failure";
    // Opening a session can migrate and rewrite it. Inspect a private copy instead:
    // the RPC child has not yet acquired the writer lock at this point.
    const directory = mkdtempSync(join(supervision.directory, "history-"));
    try {
      const snapshot = join(directory, "session.jsonl");
      copyFileSync(plan.sessionFile, snapshot);
      resumeWorkflow = SessionManager.open(snapshot).getBranch().some(entry =>
        entry.type === "custom_message" && entry.customType === customType &&
        (entry.details as { brokerOperationId?: string } | undefined)?.brokerOperationId === operation.id);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  // Use the launched Pi's own parser: a literal --verbose may be another flag's value.
  let verboseStartup: boolean | undefined;
  try { verboseStartup = parseArgs(plan.args).verbose === true; } catch { /* Leave the launch override unknown. */ }
  // Capture the running code before watching installed immutable revisions. If
  // the source cannot be read, skip auto-restart rather than risk a false one.
  let runningFingerprint: string | undefined;
  try { runningFingerprint = runtimeFingerprint(import.meta.url); } catch { /* No safe comparison. */ }
  let fingerprintedRuntime: string | undefined;
  let installedFingerprint: string | undefined;
  const { serveRpcPane } = await import("../scripts/serve-herdr-rpc-preview.ts").catch(() => {
    throw new PaneError("The GUI v2 broker could not load.");
  });
  let desired = mode;
  let resumeArgs = plan.args;
  let status: string | undefined;
  let restartRuntime: string | undefined;
  await serveRpcPane([], {
    identity: plan,
    sessionBoundary: boundary,
    piVersion,
    verboseStartup,
    startupPhase: (phase, label, writer) => supervision.notify({ type: "startup-phase", phase, label, writer }),
    startupProgress: (phase, value) => supervision.notify({ type: "startup-progress", phase, value }),
    diagnostic: (context, message, rowId) => supervision.notify({ type: "diagnostic", source: `renderer-${context}`, message, rowId }),
    directory: teleport?.directory ?? supervision.directory,
    cwd: plan.cwd,
    relocation: teleport?.relocation,
    holdWritesUntilReady: teleport?.holdWritesUntilReady,
    headless: plan.headless,
    updateRuntime() {
      try {
        const installed = installedRuntime(import.meta.url, plan.agentDir ?? effectiveAgentDir(process.env.PI_CODING_AGENT_DIR, plan.cwd));
        if (!runningFingerprint || installed.runtime === import.meta.url) return undefined;
        if (fingerprintedRuntime !== installed.runtime) {
          installedFingerprint = runtimeFingerprint(installed.runtime);
          fingerprintedRuntime = installed.runtime;
        }
        return installedFingerprint !== runningFingerprint ? installed.runtime : undefined;
      } catch { return undefined; }
    },
    restart(runtime, selection) {
      const args = selectionArgs(plan.args, selection);
      savePlan(file, { ...plan, ...selection, args, ...(plan.resumeArgs ? { resumeArgs: selectionArgs(plan.resumeArgs, selection) } : {}) });
      resumeArgs = args;
      restartRuntime = runtime;
      desired = "restart";
      supervision.notify({ type: "returning", args });
    },
    spawn: (program, args, env) => new RpcPaneProcess(supervision.port, program, args, env, plan.cwd),
    // The shell keeps flock's descriptor when it execs Pi. PDEATHSIG
    // follows the kept root, which spawns Pi and owns its pipes.
    launch: { program: SETPRIV, args: ["--pdeathsig", "KILL", FLOCK, "-x", "-n", "-F", plan.lock,
      "/bin/sh", "-c", 'test "$PPID" = "$1" || exit 1; shift; exec "$@"', "pi-rpc-child",
      String(process.pid),
      process.execPath, plan.entry, ...rpcChildArgs(plan, resumeWorkflow)],
      env: { ...process.env, [OWNER]: String(process.pid), ...teleport?.env } },
    async start(socket, pid, signal) {
      supervision.notify({ type: "label-wait", waiting: true });
      await waitForRpcLabel(plan, pid, signal);
      supervision.notify({ type: "label-wait", waiting: false });
      if (signal?.aborted) throw new RpcPaneStartupError("exited");
      labels(plan, { [ROUTE]: JSON.stringify({ version: 1, owner: process.pid, pid, session: plan.sessionId, socket,
        ...(plan.headless ? { agentDir: plan.agentDir ?? effectiveAgentDir(process.env.PI_CODING_AGENT_DIR, plan.cwd) } : {}) }),
        "herdr.rpc.transition": "", "herdr.rpc.error": recovery?.note ?? "", "herdr.view": "gui-v2",
        "herdr.rpc.attempt": recovery ? "" : plan.attempt ?? "" });
    },
    async ready(signal) {
      // The GUI is already usable. Stop the startup watchdog even if Core is restarting.
      supervision.notify({ type: "ready" });
      const { HC_TERMINAL_SOCKET: socket, HC_SCOPE: scope } = process.env;
      if (socket && scope) {
        try {
          // The worker shares the supervisor's PID. Only use this launch's ambient scope.
          await confirmRecoveryReady(socket, plan.terminal, process.pid, scope, signal);
        } catch {
          throw new RpcPaneStartupError("readiness");
        }
      }
      await teleport?.ready();
    },
    status(next) {
      if (next === status) return;
      status = next;
      const kind = next === "blocked" ? ":kind=question" : "";
      process.stdout.write(`\x1b]7501;state=${next}:app=pi${kind}\x1b\\`);
    },
    async exit(reason) {
      if (teleport?.exited(reason)) return;
      // If the return falls back to the terminal, the next Core recovery should open the plain Pi too.
      if (!plan.teleport && !plan.headless && (desired === "tui" || reason)) await keepPlainPi(plan, resumeArgs).catch(() => { /* The returning Pi can re-arm recovery. */ });
      supervision.notify({ type: "exit", mode: desired, args: resumeArgs, reason, runtime: restartRuntime });
    },
    stop(next, selection, deadline, attempt) {
      // An expired or rejected return leaves the running writer's recovery mode alone.
      try {
        labels(plan, { "herdr.rpc.transition": "Returning to Pi…", "herdr.rpc.attempt": attempt ?? "", "herdr.rpc.error": "" });
        if (performance.now() >= deadline) throw new Error("The switch took too long. Try again.");
      }
      catch (error) {
        try { labels(plan, { "herdr.rpc.transition": "" }); } catch { /* Core may be unreachable. */ }
        throw error;
      }
      desired = next;
      // Model and reasoning can have changed while the RPC pane was active.
      resumeArgs = plan.teleport ? selectionArgs(plan.args, selection)
        : [...plan.args.slice(0, -4), "--model", selection.model, "--thinking", selection.thinking];
      supervision.notify({ type: "returning", args: resumeArgs, attempt });
    },
  });
}

type TeleportAttempt = {
  file: string;
  record: TeleportRecord;
  side: "target" | "source";
  signal: Promise<void>;
  signalArrival(): void;
  signalFailure(error: Error): void;
  arrival?: { resolve(value: { committed: boolean; error?: string }): void; reject(error: Error): void };
  signalled: boolean;
};

function teleportAttempt(file: string, record: TeleportRecord, side: "target" | "source"): TeleportAttempt {
  let signalArrival!: () => void;
  let signalFailure!: (error: Error) => void;
  const signal = new Promise<void>((resolve, reject) => { signalArrival = resolve; signalFailure = reject; });
  // An abort or timeout can arrive while Pi is still starting, before ready awaits the signal.
  void signal.catch(() => undefined);
  return { file, record, side, signal, signalArrival, signalFailure, signalled: false };
}

/** Owns serial Pi launches and the durable move while the kept root owns each Pi process. */
async function serveTeleportBroker(initial: Plan, file: string, mode: string, supervision: Supervision,
  recovery?: RecoveredLaunch): Promise<void> {
  let plan = initial;
  let stop: (() => Promise<void>) | undefined;
  let selection: (() => Promise<{ model: string; thinking: string }>) | undefined;
  let attempt: TeleportAttempt | undefined;
  let moving = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeoutError: Error | undefined;
  let rejectMove: ((error: Error) => void) | undefined;

  function failAttempt(error: Error): void {
    timeoutError ??= error;
    rejectMove?.(error);
    attempt?.signalFailure(error);
    attempt?.arrival?.reject(error);
  }

  function verifyRequest(path: string, id: string): TeleportAttempt {
    if (!attempt || attempt.file !== path || attempt.record.id !== id || plan.teleport !== path) {
      throw new Error("Teleport operation does not match the running Pi.");
    }
    return attempt;
  }

  const channel = await listenTeleportChannel(supervision.directory, {
    async restart(path) {
      if (moving) throw new Error("A teleport is already running.");
      const record = readTeleportRecord(path);
      if (record.state !== "prepared" || record.source.cwd !== plan.cwd || record.source.session !== plan.sessionFile ||
          record.target.session === record.source.session) {
        throw new Error("Teleport source does not match the running pane.");
      }
      validateLocation(record.source, plan.sessionId);
      validateLocation(record.target, plan.sessionId);
      sessionArgs(plan.args, plan.sessionFile, record.target.session);
      if (plan.resumeArgs) sessionArgs(plan.resumeArgs, plan.sessionFile, record.target.session);
      moving = true;
      try {
        if (!selection || !stop) throw new Error("The Pi process is not ready to move.");
        const selected = await selection();
        const linked = { ...plan, ...selected, args: selectionArgs(plan.args, selected),
          ...(plan.resumeArgs ? { resumeArgs: selectionArgs(plan.resumeArgs, selected) } : {}), teleport: path };
        savePlan(file, linked);
        plan = linked;
      } catch (error) { moving = false; throw error; }
      return () => { void move(path, record); };
    },
    async arrived(path, id) {
      const current = verifyRequest(path, id);
      if (current.signalled) throw new Error("Teleport arrival was already received.");
      current.signalled = true;
      const response = new Promise<{ committed: boolean; error?: string }>((resolve, reject) => { current.arrival = { resolve, reject }; });
      current.signalArrival();
      return response;
    },
    async abort(path, id, reason) {
      const current = verifyRequest(path, id);
      if (current.side !== "target" || current.signalled) throw new Error("Teleport cannot abort this launch.");
      current.signalled = true;
      failAttempt(new Error(reason));
    },
  });

  async function stopCurrent(): Promise<void> {
    const close = stop;
    if (!close) throw new Error("The Pi process has not become stoppable.");
    stop = undefined;
    await close();
  }

  async function saveRecovery(next: Plan): Promise<void> {
    savePlan(file, next);
    plan = next;
    // No embedded source fallback may survive a successful commit.
    const command = recoverCommand(file, mode, "");
    await keepPaneRecovery(plan.terminal, { command, folder: plan.cwd, env: storedLaunchEnvironment(plan.env) ?? {} });
  }

  function announceFallback(): void {
    supervision.notify({ type: "fallback", cwd: plan.cwd, args: plan.args, sessionId: plan.sessionId });
  }

  async function start(next: Plan, current?: TeleportAttempt, recovered?: RecoveredLaunch): Promise<void> {
    plan = next;
    attempt = current;
    const token = channel.rotateToken();
    await runBroker(plan, mode, supervision, file, recovered, {
      // Herdr App resolves the broker and escape sockets in the supervision directory.
      directory: supervision.directory,
      holdWritesUntilReady: !!current,
      env: { PI_HERDR_TELEPORT_SOCKET: channel.socket, PI_HERDR_TELEPORT_TOKEN: token,
        PI_HERDR_TELEPORT_RECORD: current?.file },
      relocation(close, currentSelection) { stop = close; selection = currentSelection; },
      async ready() {
        if (!current) return;
        await current.signal;
        if (!current.arrival) throw new Error("Teleport arrival was not received.");
        if (current.side === "target" && current.record.state === "prepared") {
          const committed = { ...current.record, state: "committed" as const };
          writeTeleportRecord(current.file, committed);
          current.record = committed;
          announceFallback();
        }
        if (current.side === "target") current.arrival.resolve({ committed: true });
        else current.arrival.resolve({ committed: false, error: current.record.error ?? "The move did not complete." });
        current.arrival = undefined;
      },
      exited(reason) {
        if (!moving) return false;
        failAttempt(new Error(reason ?? "The target Pi exited during the move."));
        return true;
      },
    });
  }

  async function move(path: string, record: TeleportRecord): Promise<void> {
    timeoutError = undefined;
    const failed = new Promise<never>((_resolve, reject) => { rejectMove = reject; });
    void failed.catch(() => undefined);
    timer = setTimeout(() => failAttempt(new Error("Teleport did not complete within 60 seconds.")), TELEPORT_LIMIT_MS);
    let launch: Promise<void> | undefined;
    try {
      await stopCurrent();
      if (timeoutError) throw timeoutError;
      const target = await planAt(plan, record.target);
      await saveRecovery(target);
      if (timeoutError) throw timeoutError;
      const current = teleportAttempt(path, record, "target");
      attempt = current;
      launch = start(target, current);
      await Promise.race([launch, failed]);
      if (timeoutError) throw timeoutError;
      moving = false;
    } catch (error) {
      try {
        if (launch && !stop) throw new Error("The target process has not reached a safe stop boundary.");
        if (stop) await stopCurrent();
        if (launch) await launch.catch(() => undefined);
        if (timer) clearTimeout(timer);
        rejectMove = undefined;
        const saved = readTeleportRecord(path);
        // If a commit write had an unknown outcome, never guess that rollback is safe.
        if (saved.state === "committed") throw new Error("Teleport commit outcome needs inspection.");
        const failure = error instanceof Error ? error.message : "The target Pi could not start.";
        const failed = { ...saved, state: "failed" as const, error: failure };
        writeTeleportRecord(path, failed);
        const source = await planAt(plan, failed.source);
        await saveRecovery(source);
        announceFallback();
        const restored = teleportAttempt(path, failed, "source");
        timeoutError = undefined;
        const restoreFailure = new Promise<never>((_resolve, reject) => { rejectMove = reject; });
        void restoreFailure.catch(() => undefined);
        timer = setTimeout(() => failAttempt(new Error("The source Pi did not resume within 60 seconds.")), TELEPORT_LIMIT_MS);
        await Promise.race([start(source, restored), restoreFailure]);
        moving = false;
      } catch {
        // Force the kept root to stop any remaining child; no orphan may keep writing after a failed rollback.
        supervision.notify({ type: "exit", mode: "tui", args: plan.args,
          reason: "Teleport could not safely restore the source. Inspect the saved operation before continuing." });
      }
    } finally { if (timer) clearTimeout(timer); timer = undefined; rejectMove = undefined; }
  }

  let recoveredAttempt: TeleportAttempt | undefined;
  if (plan.teleport) {
    const record = readTeleportRecord(plan.teleport);
    recoveredAttempt = teleportAttempt(plan.teleport, record, record.state === "committed" ? "target" : "source");
  }
  try {
    if (!recoveredAttempt) await start(plan, undefined, recovery);
    else {
      const timedOut = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { const error = new Error("Teleport recovery did not complete within 60 seconds."); failAttempt(error); reject(error); }, TELEPORT_LIMIT_MS);
      });
      const launch = start(plan, recoveredAttempt, recovery);
      try { await Promise.race([launch, timedOut]); }
      catch (error) {
        if (stop) { await stopCurrent(); await launch.catch(() => undefined); }
        throw error;
      } finally { if (timer) clearTimeout(timer); timer = undefined; }
    }
  } catch (error) { await channel.close(); throw error; }
}

async function waitForRpcLabel(plan: Plan, pid: number, signal?: AbortSignal): Promise<void> {
  while (true) {
    if (signal?.aborted) throw new RpcPaneStartupError("exited");
    const record = core<{ labels: Record<string, string> }>(plan.hc, ["get", plan.terminal, "--json"]);
    const pi = JSON.parse(record.labels["herdr.pi"] || "null");
    if (pi?.pid === pid && pi?.session === plan.sessionId && pi?.rpcOwner === process.pid && pi?.inspect === 1) return;
    try { await sleep(LABEL_POLL_MS, undefined, { signal }); }
    catch (error) {
      if (signal?.aborted) throw new RpcPaneStartupError("exited");
      throw error;
    }
  }
}

export async function serveSharedStagedPane(file: string, directory: string, spoolDirectory: string, port: MessagePort,
  recovery?: RecoveredLaunch): Promise<void> {
  const { serveSharedPane } = await import("./rpc-pane-shared-worker.ts");
  await serveSharedPane(file, directory, spoolDirectory, port, recovery);
}
/** Serve under the kept pane's built-in supervisor. Never exec from this thread. */
export async function serveStagedPane(file: string, view: string, directory: string, port: MessagePort,
  recovery?: RecoveredLaunch): Promise<void> {
  const notify: Supervision["notify"] = message => port.postMessage(message);
  historyMetric({ diagnostic: "stereo-history-handoff", point: "broker-thread" });
  try {
    const saved = loadPlan(file);
    // Pi restores a saved selection itself only when the session contains messages.
    const resumed = recovery && saved.headless && saved.resumeArgs
      ? { args: headlessResumeArgs(await loadPiPackage(saved.entry), saved.sessionFile, saved.resumeArgs) } : undefined;
    const plan = { ...saved, ...resumed, ...recovery?.position };
    labels(plan, { "herdr.rpc.error": "", "herdr.rpc.attempt": recovery ? "" : plan.attempt ?? "" });
    await serveTeleportBroker(plan, file, view, { directory, port, notify }, recovery);
  } catch (error) {
    notify({ type: "diagnostic", source: "broker-start", message: error instanceof Error ? error.stack ?? error.message : String(error) });
    notify({ type: "failed", reason: error instanceof PaneError || error instanceof RpcPaneStartupError ? error.message : "Pi RPC could not start." });
  }
}

/** After a deliberate return to the terminal the Core must reopen the plain Pi on a loss. */
function keepPlainPi(plan: Plan, args: string[]): Promise<unknown> {
  const env = storedLaunchEnvironment(plan.env) ?? {};
  const command = [process.execPath, plan.entry, ...args];
  return keepPaneRecovery(plan.terminal, { command, folder: plan.cwd, env });
}

function keepPaneRecovery(terminal: string, record: RecoveryRecord): Promise<void> {
  return keepRecovery(process.env.HC_TERMINAL_SOCKET ?? "", terminal, process.pid, record, process.env);
}

const realHost: Host = {
  env: process.env,
  exec,
  chdir: dir => process.chdir(dir),
  labels: setLabels,
  waitForWriter,
  keep: keepPaneRecovery,
  serve: async (plan, file, view, recovery) => stageSupervisor(plan, file, view, recovery)(),
  reopen,
  checkEntry: entry => accessSync(entry, constants.R_OK),
};

function parseFallback(raw: string | undefined): Fallback | undefined {
  try {
    const value = JSON.parse(raw ?? "") as Fallback;
    const ok = typeof value.hc === "string" && isAbsolute(value.hc) && typeof value.cwd === "string" && isAbsolute(value.cwd) &&
      typeof value.entry === "string" && isAbsolute(value.entry) && Array.isArray(value.args) && value.args.every(arg => typeof arg === "string") &&
      value.env && typeof value.env === "object" && Object.values(value.env).every(item => typeof item === "string");
    return ok ? { ...value, env: storedLaunchEnvironment(value.env) ?? {} } : undefined;
  } catch { return undefined; }
}

/** The same session and folder in a Pi TUI, with GUI v2 left out. Never a shell: when even this fails the process exits non-zero. */
function reopenTui(fallback: Fallback | undefined, reason: string, host: Host): never {
  if (!fallback) throw new PaneError(`${reason} No saved Pi launch is left to reopen.`);
  const terminal = host.env.HC_TERMINAL_ID;
  const note = `GUI v2 could not reopen: ${reason} The saved terminal session was reopened in the terminal.`;
  // No fence marker and no plan: the reopened Pi arms its own recovery command, and the labels are set here.
  if (terminal) {
    try { host.labels(fallback.hc, terminal, { [ROUTE]: "", "herdr.pi": "", "herdr.rpc.transition": "", "herdr.rpc.error": note, "herdr.view": "tui" }); }
    catch { /* The reopened Pi publishes its own state. */ }
  }
  const env: NodeJS.ProcessEnv = { ...host.env, ...fallback.env, [VIEW]: "tui", [ERROR]: note };
  delete env[PLAN];
  delete env[FENCE];
  host.chdir(fallback.cwd);
  // Only recovery reaches this, and before any RPC child was started: the TUI continues an interrupted turn (LPT-2249).
  return host.exec(process.execPath, [fallback.entry, ...fallback.args, "--herdr-workflow-recovery"], env);
}

/**
 * What the Core runs after a loss. It restores the allow-listed launch environment over the new Core's, arms the Core's
 * recovery record again and reopens GUI v2 on the saved session. A TUI replaces it only when GUI v2 itself cannot start.
 */
export async function recoverPane(file: string, view: string, rawFallback: string | undefined, host: Host = realHost): Promise<void> {
  const fallback = parseFallback(rawFallback);
  let plan: Plan;
  let env: Record<string, string>;
  let restored: string[];
  let position: RecoveredLaunch["position"];
  let linkedTeleport = false;
  try {
    plan = loadPlan(file);
    linkedTeleport = plan.teleport !== undefined;
    if (linkedTeleport) {
      host.waitForWriter(plan);
      plan = await reconcileTeleport(file, plan);
    }
    host.checkEntry(plan.entry);
    env = storedLaunchEnvironment(plan.env) ?? {};
    const result = restoreLaunchEnvironment(host.env, env);
    restored = result.restored;
    Object.assign(host.env, result.env);
    position = await savedSessionPosition(plan.sessionFile);
  } catch (error) {
    if (linkedTeleport) throw new PaneError("Teleport recovery could not be reconciled safely. Inspect the saved operation.");
    return reopenTui(fallback, error instanceof PaneError ? error.message : "The saved GUI v2 launch could not be used.", host);
  }
  const note = restored.length ? ` Restored launch settings: ${restored.join(", ")}.` : "";
  // First, so a loss before the reopened Pi has started still finds a command (the old Core consumed it at relaunch).
  const command = recoverCommand(file, view, linkedTeleport ? "" : rawFallback ?? "");
  const keep = host.keep(plan.terminal, { command, folder: plan.cwd, env });
  if (linkedTeleport) await keep;
  else await keep.catch(() => { /* The record is still there on a Core that keeps it. */ });
  host.waitForWriter(plan);
  try {
    // The login shell can change directories. The saved pane folder still belongs to the session.
    host.chdir(plan.cwd);
    host.labels(plan.hc, plan.terminal, { "herdr.rpc.transition": "Opening GUI v2…", "herdr.rpc.error": "" });
    // The Core's recovery command started this pane, so its Pi continues an interrupted turn.
    await host.serve(plan, file, view, { position, note: note.trim() });
  } catch {
    if (linkedTeleport) throw new PaneError("Teleport recovery could not start safely. Inspect the saved operation.");
    // The supervisor could not start; reopen waits for the writer lock, then execs the plain Pi.
    return host.reopen(plan, `GUI v2 could not start.${plan.headless ? "" : " The saved terminal session was reopened."}${note}`);
  }
}

/**
 * The headless entry (LPT-2655): `node rpc-pane-runtime.ts launch <pi arguments>`, run as the root of a kept Herdr pane.
 * It stages the same plan, recovery record and supervisor as a switched pane, then starts straight in Pi RPC; no
 * terminal Pi ever runs. Failures end the process with a message and never reopen a terminal.
 */
export async function launchHeadlessPane(argv: string[]): Promise<never> {
  const hc = findHc(process.env);
  const terminal = process.env.HC_TERMINAL_ID;
  if (process.platform !== "linux" || !process.execve) throw new PaneError("A headless Pi pane needs Linux and Node 24 with process replacement.");
  if (!terminal || !process.env.HC_TERMINAL_SOCKET || !isAbsolute(hc)) throw new PaneError("A headless Pi pane needs a pane started by the Herdr App.");
  const { agentDir: agentDirFlag, rest } = splitAgentDir(argv);
  const agentDir = effectiveAgentDir(agentDirFlag ?? process.env.PI_CODING_AGENT_DIR, process.cwd(), process.env.HOME);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const entry = findPiEntry(process.env);
  const pi = await loadPiPackage(entry);
  const parsed = pi.parseArgs(rest);
  checkHeadlessArgs(parsed);
  const installed = installedRuntime(import.meta.url, agentDir);
  for (const program of [SETPRIV, FLOCK, fileURLToPath(installed.runtime), entry, hc]) accessSync(program, program.endsWith(".ts") || program.endsWith(".js") ? constants.R_OK : constants.X_OK);
  execFileSync(SETPRIV, ["--pdeathsig", "KILL", "/usr/bin/true"], { timeout: WAIT_LIMIT_MS, stdio: "ignore" });
  const owner = core<{ pid: number; keep: boolean; state: string }>(hc, ["get", terminal, "--json"]);
  if (owner.pid !== process.pid || owner.keep !== true || owner.state !== "live") throw new PaneError("Only the root of a kept Herdr pane can start a headless Pi.");

  const session = openSession(pi, parsed, process.cwd());
  const { args, resumeArgs } = headlessChildArgs(rest, session.file, agentDirFlag ? agentDir : undefined);
  const position = await savedSessionPosition(session.file);
  const top = recoveryDirectory(agentDir);
  const lock = join(top, `${createHash("sha256").update(session.file).digest("hex")}.lock`);
  const file = join(top, `${terminal}-${randomUUID()}.json`);
  const env = launchEnvironment(process.env, args);
  // No terminal Pi acknowledges a fence, and the model and reasoning level are whatever Pi resolves for this session.
  const plan: Plan = { version: PLAN_VERSION, sessionId: session.id, sessionFile: session.file, leafId: position.leafId, model: "", thinking: "",
    entry, args, resumeArgs, cwd: process.cwd(), terminal, hc, env, lock, fence: "", sessionBoundary: position.sessionBoundary, headless: true, agentDir };
  writeFileSync(file, JSON.stringify(plan), { flag: "wx", mode: 0o600 });
  const command = recoverCommand(file, HEADLESS_VIEW, "", fileURLToPath(installed.runtime));
  const start = stageSupervisor(plan, file, HEADLESS_VIEW, undefined, installed);
  try { await keepPaneRecovery(terminal, { command, folder: plan.cwd, env }); }
  catch { throw new PaneError("Core did not accept the recovery command of this headless Pi pane."); }
  try { labels(plan, { "herdr.rpc.transition": "Opening GUI v2…", "herdr.rpc.error": "" }); }
  catch { /* The broker sets the transition again and the route and view once Pi RPC is up. */ }
  return start();
}

async function main([action, ...rest]: string[]): Promise<void> {
  if (process.platform !== "linux") throw new Error("Invalid managed Pi pane launch.");
  if (action === "launch") {
    await launchHeadlessPane(rest).catch(error => {
      // The pane shows why it ended, then the process exits non-zero.
      const { HC_TERMINAL_ID: terminal } = process.env;
      const message = error instanceof PaneError || error instanceof HeadlessLaunchError ? error.message : "The headless Pi pane could not start.";
      try { if (terminal) setLabels(findHc(process.env), terminal, { "herdr.rpc.transition": "", "herdr.rpc.error": message }); } catch { /* Core may be unreachable. */ }
      throw error;
    });
    return;
  }
  const [file, option, extra, continuation] = rest;
  if (!file || !option) throw new Error("Invalid managed Pi pane launch.");
  if (action === "recover") await recoverPane(file, option, extra);
  else if (action === "refresh") {
    const plan = loadPlan(file);
    try {
      const position = await savedSessionPosition(plan.sessionFile);
      const next = { ...plan, ...position };
      savePlan(file, next);
      await keepPaneRecovery(next.terminal, { command: recoverCommand(file, option, extra ?? ""), folder: next.cwd,
        env: storedLaunchEnvironment(next.env) ?? {} });
      stageSupervisor(next, file, option, continuation === "--continue" ? { position, note: "" } : undefined)();
    } catch { reopen(plan, "GUI v2 could not restart after an update. Reopening the saved Pi session in the terminal."); }
  } else if (action === "broker") {
    // A Pi that loaded the previous release before an update still uses this command.
    const plan = loadPlan(file);
    try { stageSupervisor(plan, file, option)(); }
    catch { reopen(plan, "The GUI v2 supervisor could not load. Reopening the saved Pi session in the terminal."); }
  } else throw new Error("Unknown managed Pi pane launch.");
}

if (process.argv[1] && resolve(process.argv[1]) === RUNTIME) void main(process.argv.slice(2)).catch(error => {
  const message = error instanceof Error ? error.message : "Cannot reopen this Pi pane.";
  // Child-process errors can include argv or stderr. Never print those details.
  console.error(message.includes("Command failed") ? "Pi pane recovery command failed. Reopen the saved session from Pi." : message);
  process.exitCode = 1;
});
