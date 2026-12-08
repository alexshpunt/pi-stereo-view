import { createConnection } from "node:net";

/** The Core's recovery record (herdr-core crash report, section 2.1) as far as a pane sets it. */
export type RecoveryRecord = { command: string[]; folder: string; env: Record<string, string> };

/** One JSON-RPC call to the terminal's own Core. Tests replace it. */
export type CoreCall = (method: string, params: Record<string, unknown>) => Promise<any>;

const TIMEOUT = 2500;
const RECORD_FEATURE = "recovery_record";
const READY_FEATURE = "exit_fallback_ready";

/** Talks to the Core that started this terminal (`HC_TERMINAL_SOCKET`). No routing, no terminal text. */
export function socketCore(socket: string): CoreCall {
  return (method, params) => new Promise((resolve, reject) => {
    const connection = createConnection(socket);
    let response = "";
    const finish = (error: Error | undefined, result?: unknown) => {
      connection.destroy();
      if (error) reject(error); else resolve(result);
    };
    connection.setEncoding("utf8");
    // Recovery readiness waits up to 5s for the holder, then flushes Core's saved state.
    const timeout = method === "terminal.recovery_ready" ? 10_000 : TIMEOUT;
    connection.setTimeout(timeout, () => finish(new Error("Core did not answer.")));
    connection.once("error", () => finish(new Error("The pane lost its Core connection.")));
    connection.once("close", () => finish(new Error("The pane lost its Core connection.")));
    connection.once("connect", () => connection.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n"));
    connection.on("data", chunk => {
      response += chunk;
      if (response.length > 1 << 20) return finish(new Error("Invalid Core reply."));
      const end = response.indexOf("\n");
      if (end < 0) return;
      try {
        const packet = JSON.parse(response.slice(0, end));
        if (packet.id !== 1) throw new Error("Invalid Core reply.");
        if (packet.error) finish(Object.assign(new Error(packet.error.message ?? "Core refused the request."), { kind: packet.error.data?.kind }));
        else finish(undefined, packet.result);
      } catch (error) { finish(error as Error); }
    });
  });
}

/** Waits for the holder to confirm that this launch can now exit to its armed shell. */
export async function confirmRecoveryReady(core: CoreCall, terminal: string, pid: number, scope: string): Promise<void> {
  const hello = await core("hello", {});
  if (!Array.isArray(hello?.features) || !hello.features.includes(READY_FEATURE)) return;
  const current = await core("terminal.get", { terminal, fields: ["state", "keep", "pid", "exit_fallback"] });
  if (current?.state !== "live" || current.keep !== true || current.pid !== pid || !current.exit_fallback) return;
  try {
    await core("terminal.recovery_ready", { terminal, pid, scope });
  } catch (error) {
    // Core can be new while the retained holder is still from an older release.
    if ((error as { kind?: string }).kind !== "unsupported") throw error;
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
