import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { LivePane } from "../scripts/serve-herdr-rpc-preview.ts";
import type { savedSessionPosition, SessionBoundary } from "./rpc-pane-checkpoint.ts";
import { effectiveAgentDir, storedLaunchEnvironment } from "./rpc-launch-env.ts";
import { confirmRecoveryReady, keepRecovery, type RecoveryRecord } from "./rpc-pane-keep.ts";
import { RpcPaneStartupError } from "./rpc-pane-startup.ts";
import { WAIT_LIMIT_MS } from "./rpc-wait-limit.mjs";

export const FLOCK = "/usr/bin/flock";
export const SETPRIV = "/usr/bin/setpriv";
export const ROUTE = "herdr.rpc";
export const OWNER = "PI_HERDR_RPC_OWNER";
const PLAN_VERSIONS = [1, 2];
const LABEL_POLL_MS = 300;
// These names are the private extension bridge protocols; the stub must not load their broker hubs.
const BRIDGE_SOCKET_ENV = "PI_AGENT_IDE_TERMINAL_BRIDGE";
const BRIDGE_TOKEN_ENV = "PI_AGENT_IDE_TERMINAL_BRIDGE_TOKEN";
const ASK_BRIDGE_SOCKET_ENV = "PI_AGENT_ASK_BRIDGE";
const ASK_BRIDGE_TOKEN_ENV = "PI_AGENT_ASK_BRIDGE_TOKEN";

export type Plan = LivePane["identity"] & { version: number; entry: string; args: string[]; cwd: string; terminal: string; hc: string;
  env: Record<string, string> | string; lock: string; fence: string; sessionBoundary?: SessionBoundary; attempt?: string;
  /** Started straight in Pi RPC: a headless pane never reopens a terminal Pi on failure. */
  headless?: true;
  /** The launch selection is retained for a session that has no saved messages. */
  resumeArgs?: string[]; agentDir?: string; teleport?: string; sharedBroker?: boolean; node?: string;
  teleportSourceLaunch?: { entry: string; node: string } };

export type BrokerNotice =
  | { type: "ready" }
  | { type: "route-published" }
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

export type RecoveredLaunch = { position: Awaited<ReturnType<typeof savedSessionPosition>>; note: string; resumeArgs?: string[] };

/** An error whose message is safe to show: it never carries a path or an argument. */
export class PaneError extends Error {}

export function core<T = unknown>(hc: string, args: string[]): T {
  const output = execFileSync(hc, args, { encoding: "utf8", timeout: WAIT_LIMIT_MS, stdio: ["ignore", "pipe", "pipe"] });
  return output ? JSON.parse(output) as T : undefined as T;
}

export function setLabels(hc: string, terminal: string, fields: Record<string, string>): void {
  core(hc, ["label", terminal, "--json", ...Object.entries(fields).map(([name, value]) => `${name}=${value}`)]);
}

export function labels(plan: Plan, fields: Record<string, string>): void {
  setLabels(plan.hc, plan.terminal, fields);
}

export function loadPlan(file: string): Plan {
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
    (plan.sharedBroker !== undefined && typeof plan.sharedBroker !== "boolean") ||
    (plan.node !== undefined && (typeof plan.node !== "string" || !isAbsolute(plan.node))) ||
    (plan.teleportSourceLaunch !== undefined && (!plan.teleportSourceLaunch ||
      typeof plan.teleportSourceLaunch.entry !== "string" || !isAbsolute(plan.teleportSourceLaunch.entry) ||
      typeof plan.teleportSourceLaunch.node !== "string" || !isAbsolute(plan.teleportSourceLaunch.node))) ||
    dirname(plan.lock) !== dirname(file) || !Array.isArray(plan.args) || !plan.args.every(arg => typeof arg === "string")) {
    throw new PaneError("Invalid pane recovery plan.");
  }
  return plan;
}

/** The Core record after a deliberate return must reopen the plain Pi. */
export function keepPlainPi(plan: Plan, args: string[]): Promise<unknown> {
  const env = storedLaunchEnvironment(plan.env) ?? {};
  return keepPaneRecovery(plan.terminal, { command: [plan.node ?? process.execPath, plan.entry, ...args], folder: plan.cwd, env });
}

export function keepPaneRecovery(terminal: string, record: RecoveryRecord): Promise<void> {
  return keepRecovery(process.env.HC_TERMINAL_SOCKET ?? "", terminal, process.pid, record, process.env);
}

export async function waitForRpcLabel(plan: Plan, pid: number, signal?: AbortSignal): Promise<void> {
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

/** The RPC child receives the workflow recovery flag only after an actual Core recovery. */
export function rpcChildArgs(plan: { args: string[] }, recovered: boolean): string[] {
  return ["--mode", "rpc", ...plan.args, ...(recovered ? ["--herdr-workflow-recovery"] : [])];
}

/** Prepare local child launch data and the explicit, environment-free controller fields. */
export async function prepareSharedPane(file: string, directory: string, recovery?: RecoveredLaunch, teleport?: { env: NodeJS.ProcessEnv; holdWritesUntilReady: boolean; resumeWorkflow: boolean }) {
  const saved = loadPlan(file);
  if (saved.teleport && !teleport) throw new PaneError("Shared broker startup cannot recover an unprepared Teleport operation.");
  if (recovery && saved.headless && saved.resumeArgs && !recovery.resumeArgs) {
    throw new PaneError("The headless recovery selection was not prepared.");
  }
  const plan = { ...saved, ...(recovery?.resumeArgs ? { args: recovery.resumeArgs } : {}), ...recovery?.position };
  if (!plan.sessionBoundary) throw new Error("Missing saved Pi history boundary.");
  const entry = realpathSync(plan.entry);
  const bridgeTokens = {
    terminal: randomBytes(24).toString("hex"),
    ask: randomBytes(24).toString("hex"),
    ...(plan.headless ? { process: randomBytes(24).toString("hex") } : {}),
  };
  const env: NodeJS.ProcessEnv = { ...process.env, [OWNER]: String(process.pid), PI_PASTE_RPC_COMPOSER: "1", PI_STEREO_HISTORY: "1",
    [BRIDGE_SOCKET_ENV]: join(directory, "t"), [BRIDGE_TOKEN_ENV]: bridgeTokens.terminal,
    [ASK_BRIDGE_SOCKET_ENV]: join(directory, "a"), [ASK_BRIDGE_TOKEN_ENV]: bridgeTokens.ask, ...teleport?.env };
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
      bridgeTokens, holdWritesUntilReady: teleport?.holdWritesUntilReady,
    },
    launch: {
      program: SETPRIV,
      args: ["--pdeathsig", "KILL", FLOCK, "-x", "-n", "-F", plan.lock,
        "/bin/sh", "-c", 'test "$PPID" = "$1" || exit 1; shift; exec "$@"', "pi-rpc-child",
        String(process.pid), plan.node ?? process.execPath, plan.entry, ...rpcChildArgs(plan, teleport?.resumeWorkflow ?? recovery !== undefined)],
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
      notify({ type: "route-published" });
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
