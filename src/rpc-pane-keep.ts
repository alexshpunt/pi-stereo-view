import { createConnection } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

/** The Core's recovery record (herdr-core crash report, section 2.1) as far as a pane sets it. */
export type RecoveryRecord = { command: string[]; folder: string; env: Record<string, string> };

/** One JSON-RPC call to the terminal's own Core. Tests replace it. */
export type CoreCall = (method: string, params: Record<string, unknown>) => Promise<any>;

const TIMEOUT_MS = 2500;
// Recovery readiness waits up to 5s for the holder, then flushes Core's saved state.
const READY_TIMEOUT_MS = 10_000;
const READY_RETRY_MIN_MS = 100;
const READY_RETRY_MAX_MS = 1000;
const RECORD_FEATURE = "recovery_record";
const READY_FEATURE = "exit_fallback_ready";
const TRANSIENT_SOCKET_CODES = new Set(["ENOENT", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "EAGAIN"]);

class CoreTransportError extends Error {}

class CoreReplyError extends Error {
  readonly kind: string | undefined;

  constructor(message: string, kind: string | undefined) {
    super(message);
    this.kind = kind;
  }
}

/** Talks to the Core that started this terminal (`HC_TERMINAL_SOCKET`). No routing, no terminal text. */
export function socketCore(socket: string, signal?: AbortSignal): CoreCall {
  return (method, params) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const connection = signal ? createConnection({ path: socket, signal }) : createConnection(socket);
    let response = "";
    let finished = false;
    const finish = (error: Error | undefined, result?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      connection.destroy();
      if (error) reject(error); else resolve(result);
    };
    const timer = setTimeout(() => finish(new CoreTransportError("Core did not answer.")),
      method === "terminal.recovery_ready" ? READY_TIMEOUT_MS : TIMEOUT_MS);
    connection.setEncoding("utf8");
    connection.once("error", (error: NodeJS.ErrnoException) => {
      finish(TRANSIENT_SOCKET_CODES.has(error.code ?? "") ? new CoreTransportError("The pane lost its Core connection.") : error);
    });
    connection.once("close", () => finish(new CoreTransportError("The pane lost its Core connection.")));
    connection.once("connect", () => connection.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n"));
    connection.on("data", chunk => {
      response += chunk;
      if (response.length > 1 << 20) return finish(new Error("Invalid Core reply."));
      const end = response.indexOf("\n");
      if (end < 0) return;
      try {
        const packet = JSON.parse(response.slice(0, end));
        if (packet.id !== 1 || (!packet.error && !Object.hasOwn(packet, "result"))) throw new Error("Invalid Core reply.");
        if (packet.error) finish(new CoreReplyError(packet.error.message ?? "Core refused the request.", packet.error.data?.kind));
        else finish(undefined, packet.result);
      } catch (error) { finish(error as Error); }
    });
  });
}

async function sendRecoveryReady(core: CoreCall, terminal: string, pid: number, scope: string): Promise<void> {
  const hello = await core("hello", {});
  if (!Array.isArray(hello?.features) || !hello.features.includes(READY_FEATURE)) return;
  const current = await core("terminal.get", { terminal, fields: ["state", "keep", "pid", "exit_fallback"] });
  if (current?.state !== "live" || current.keep !== true || current.pid !== pid || !current.exit_fallback) return;
  try {
    await core("terminal.recovery_ready", { terminal, pid, scope });
  } catch (error) {
    // Core can be new while the retained holder is still from an older release.
    if (!(error instanceof CoreReplyError) || error.kind !== "unsupported") throw error;
  }
}

/** Retries while this route is live, checking Core's capabilities and current root again after each outage. */
export async function confirmRecoveryReady(socket: string, terminal: string, pid: number, scope: string, signal: AbortSignal): Promise<void> {
  const core = socketCore(socket, signal);
  let delay = READY_RETRY_MIN_MS;
  for (;;) {
    signal.throwIfAborted();
    try {
      await sendRecoveryReady(core, terminal, pid, scope);
      return;
    } catch (error) {
      if (!(error instanceof CoreTransportError) && !(error instanceof CoreReplyError && error.kind === "unavailable")) throw error;
    }
    await sleep(delay, undefined, { signal });
    delay = Math.min(delay * 2, READY_RETRY_MAX_MS);
  }
}

/**
 * Sets the terminal's recovery command through `terminal.keep`. A Core that advertises `recovery_record` gets the whole
 * record with `expect_revision`, so a concurrent change is never overwritten blindly. Any other Core gets the legacy
 * argv. One call, no debounce: a pane re-arms once per process, not per session event.
 */
export async function keepRecovery(core: CoreCall, terminal: string, record: RecoveryRecord): Promise<"record" | "legacy"> {
  const hello = await core("hello", {});
  if (!Array.isArray(hello?.features) || !hello.features.includes(RECORD_FEATURE)) {
    await core("terminal.keep", { terminal, keep: true, recover: record.command });
    return "legacy";
  }
  for (let attempt = 0; ; attempt++) {
    const current = await core("terminal.get", { terminal, fields: ["recovery"] });
    const revision = current?.recovery?.revision;
    try {
      await core("terminal.keep", { terminal, keep: true, recover: record, ...(Number.isInteger(revision) ? { expect_revision: revision } : {}) });
      return "record";
    } catch (error) {
      // Another writer changed the record between the read and the write: read it again once.
      if (attempt > 0 || (error as { kind?: string }).kind !== "conflict") throw error;
    }
  }
}
