import { createConnection } from "node:net";
import { basename, isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { WAIT_LIMIT_MS } from "./rpc-wait-limit.mjs";

/** The Core's recovery record (herdr-core crash report, section 2.1) as far as a pane sets it. */
export type RecoveryRecord = { command: string[]; folder: string; env: Record<string, string> };

type CoreCall = <T = unknown>(method: string, params: Record<string, unknown>) => Promise<T>;
type Pending = { reply(packet: unknown): void; fail(error: Error): void };
type TerminalOwner = { state?: string; keep?: boolean; pid?: number; argv?: unknown; exit_fallback?: { env_policy?: string }; recovery?: { revision?: number } };

const READY_RETRY_MIN_MS = 100;
const READY_RETRY_MAX_MS = 1000;
const RECORD_FEATURE = "recovery_record";
const READY_FEATURE = "exit_fallback_ready";
const LOGIN_FEATURES = ["exit_fallback", READY_FEATURE, "exit_fallback_fenced_recovery"];
const TRANSIENT_SOCKET_CODES = new Set(["ENOENT", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "EAGAIN"]);

class CoreTransportError extends Error {}

class CoreReplyError extends Error {
  readonly kind: string | undefined;

  constructor(message: string, kind: string | undefined) {
    super(message);
    this.kind = kind;
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Pins one operation to the direct Core connection, even if the socket path is rebound. Calls are serial. */
export async function withSocketCore<T>(socket: string, operation: (call: CoreCall) => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!socket) throw new CoreTransportError("The pane has no Core connection.");
  const connection = createConnection({ path: socket, signal });
  let response = "";
  let nextId = 0;
  let pending: Pending | undefined;
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure ??= error;
    pending?.fail(failure);
    connection.destroy();
  };
  const lost = () => new CoreTransportError("The pane lost its Core connection.");
  connection.setEncoding("utf8");
  connection.on("error", (error: NodeJS.ErrnoException) => fail(TRANSIENT_SOCKET_CODES.has(error.code ?? "") ? lost() : error));
  connection.once("end", () => fail(lost()));
  connection.once("close", () => fail(lost()));
  connection.on("data", chunk => {
    response += chunk;
    const end = response.indexOf("\n");
    // Only the current request can have a reply on this direct connection.
    if (!pending || response.length > 1 << 20 || (end >= 0 && end !== response.length - 1)) return fail(new Error("Invalid Core reply."));
    if (end < 0) return;
    try {
      const packet: unknown = JSON.parse(response.slice(0, end));
      response = "";
      pending.reply(packet);
    } catch (error) {
      fail(error instanceof Error ? error : new Error("Invalid Core reply."));
    }
  });
  const call: CoreCall = <R>(method: string, params: Record<string, unknown>) => new Promise<R>((resolve, reject) => {
    signal?.throwIfAborted();
    if (failure || connection.destroyed) throw failure ?? lost();
    if (pending) throw new Error("Core calls must be serial on a pinned connection.");
    const id = ++nextId;
    const request = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    const settle = () => { clearTimeout(timer); pending = undefined; };
    const timer = setTimeout(() => fail(new Error(`Timed out waiting for Core ${method}.`)), WAIT_LIMIT_MS);
    pending = {
      fail: error => { settle(); reject(error); },
      reply(value) {
        const packet = object(value);
        const error = object(packet?.error);
        if (packet?.id !== id || (!error && !Object.hasOwn(packet, "result"))) return fail(new Error("Invalid Core reply."));
        settle();
        if (!error) return resolve(packet.result as R);
        const kind = object(error.data)?.kind;
        reject(new CoreReplyError(typeof error.message === "string" ? error.message : "Core refused the request.",
          typeof kind === "string" ? kind : undefined));
      },
    };
    connection.write(request);
  });
  try { return await operation(call); }
  finally { connection.destroy(); }
}

async function coreFeatures(core: CoreCall): Promise<unknown[]> {
  const hello = await core<{ features?: unknown } | null>("hello", {});
  return Array.isArray(hello?.features) ? hello.features : [];
}

function ownsKeptTerminal(current: TerminalOwner | null, pid: number): current is TerminalOwner {
  return current?.state === "live" && current.keep === true && current.pid === pid;
}

async function sendRecoveryReady(core: CoreCall, terminal: string, pid: number, scope: string): Promise<void> {
  if (!(await coreFeatures(core)).includes(READY_FEATURE)) return;
  const current = await core<TerminalOwner | null>("terminal.get", { terminal, fields: ["state", "keep", "pid", "exit_fallback"] });
  if (!ownsKeptTerminal(current, pid) || !current.exit_fallback) return;
  try {
    await core("terminal.recovery_ready", { terminal, pid, scope });
  } catch (error) {
    // Core can be new while the retained holder is still from an older release.
    if (!(error instanceof CoreReplyError) || error.kind !== "unsupported") throw error;
  }
}

/** Retries while this route is live, checking Core's capabilities and current root again after each outage. */
export async function confirmRecoveryReady(socket: string, terminal: string, pid: number, scope: string, signal: AbortSignal): Promise<void> {
  let delay = READY_RETRY_MIN_MS;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), WAIT_LIMIT_MS);
  const combined = AbortSignal.any([signal, deadline.signal]);
  try {
    for (;;) {
      combined.throwIfAborted();
      try {
        await withSocketCore(socket, core => sendRecoveryReady(core, terminal, pid, scope), combined);
        return;
      } catch (error) {
        if (!(error instanceof CoreTransportError) && !(error instanceof CoreReplyError && error.kind === "unavailable")) throw error;
      }
      await sleep(delay, undefined, { signal: combined });
      delay = Math.min(delay * 2, READY_RETRY_MAX_MS);
    }
  } catch (error) {
    if (deadline.signal.aborted && !signal.aborted) throw new Error("Timed out waiting for Core recovery readiness.");
    throw error;
  } finally { clearTimeout(timer); }
}

function loginPrefix(env: NodeJS.ProcessEnv): string[] | undefined {
  const { HERDR_PI_LOGIN_EXEC: script, HERDR_PI_LOGIN_SHELL: shell } = env;
  if (script && shell && isAbsolute(script) && basename(script) === "login-exec.sh" && isAbsolute(shell)) return ["/bin/sh", script, shell];
}

/** Only the owning kept root may replace its record. An unknown write is never replayed on another connection. */
export function keepRecovery(socket: string, terminal: string, pid: number, record: RecoveryRecord, env: NodeJS.ProcessEnv): Promise<void> {
  return withSocketCore(socket, async core => {
    const features = await coreFeatures(core);
    const durable = features.includes(RECORD_FEATURE);
    const prefix = durable && LOGIN_FEATURES.every(feature => features.includes(feature)) ? loginPrefix(env) : undefined;
    const fields = ["state", "keep", "pid", ...(durable ? ["recovery"] : []), ...(prefix ? ["argv", "exit_fallback"] : [])];
    for (let attempt = 0; ; attempt++) {
      const current = await core<TerminalOwner | null>("terminal.get", { terminal, fields });
      if (!ownsKeptTerminal(current, pid)) throw new Error("Only the root of this kept pane can update its recovery command.");
      if (!durable) {
        await core("terminal.keep", { terminal, recover: record.command });
        return;
      }
      const argv = current.argv;
      const login = prefix && current.exit_fallback?.env_policy === "login" && Array.isArray(argv)
        && prefix.every((part, index) => part === argv[index]);
      const recover = login ? { ...record, command: [...prefix, ...record.command] } : record;
      try {
        await core("terminal.keep", { terminal, recover, expect_revision: current.recovery?.revision ?? 0 });
        return;
      } catch (error) {
        // Retry only Core's explicit CAS refusal, then check ownership, fallback policy and revision again.
        if (attempt > 0 || !(error instanceof CoreReplyError) || error.kind !== "conflict") throw error;
      }
    }
  });
}
