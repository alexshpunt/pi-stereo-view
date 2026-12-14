import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { SharedPaneRegister } from "./rpc-pane-broker-contract.ts";
import { withSocketCore } from "./rpc-pane-keep.ts";

type ProcessSnapshot = { startTime: string; parent: number; uid: number };

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function processSnapshot(pid: number): Promise<ProcessSnapshot> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid process identity.");
  const path = `/proc/${pid}`;
  const [info, text] = await Promise.all([stat(path), readFile(`${path}/stat`, "utf8")]);
  // comm is parenthesized and may contain spaces and closing parentheses.
  const end = text.lastIndexOf(")");
  const fields = end < 0 ? [] : text.slice(end + 1).trim().split(/\s+/);
  const parent = Number(fields[1]);
  const startTime = fields[19]; // stat field 22, after pid and comm
  if (!/^\d+$/.test(startTime ?? "") || !Number.isSafeInteger(parent) || parent < 0 || !fields[0] || /^(Z|X|x)$/.test(fields[0])) {
    throw new Error("Process identity is unavailable or not live.");
  }
  return { startTime, parent, uid: info.uid };
}

function sameProcess(a: ProcessSnapshot, b: ProcessSnapshot): boolean {
  return a.startTime === b.startTime && a.parent === b.parent && a.uid === b.uid;
}

/** Validate the Core terminal record against the pane's claimed identity. */
export function verifySharedBrokerTerminal(value: unknown, registration: SharedPaneRegister): void {
  const terminal = object(value);
  const labels = object(terminal?.labels);
  let pi: Record<string, unknown> | undefined;
  try { pi = object(JSON.parse(typeof labels?.["herdr.pi"] === "string" ? labels["herdr.pi"] : "")); } catch { /* malformed label */ }
  if (terminal?.address !== registration.paneId || terminal.state !== "live" || terminal.pid !== registration.rootPid
    || pi?.version !== 1 || pi.pid !== registration.childPid || pi.session !== registration.sessionId
    || pi.rpcOwner !== registration.rootPid || pi.inspect !== 1) {
    throw new Error("Core pane identity does not match the registration.");
  }
}

/**
 * Check a registration against one pinned Core connection and Linux process identities.
 * The caller must independently compare the Core identity to its own service key, and
 * verify sessionFile with the Pi get_state response before allowing pane operations.
 */
export async function verifySharedBrokerIdentity(registration: SharedPaneRegister & { childStartTime: string }): Promise<void> {
  const endpoint = registration.core.endpoint;
  if (process.platform !== "linux" || typeof process.getuid !== "function" || !isAbsolute(endpoint)
    || await realpath(endpoint) !== endpoint || !/^\d+$/.test(registration.childStartTime)) {
    throw new Error("Invalid Core or child identity.");
  }
  const socket = await stat(endpoint);
  if (!socket.isSocket() || socket.uid !== process.getuid()) throw new Error("Invalid Core socket identity.");
  await withSocketCore(endpoint, async call => {
    const firstStatus = object(await call("server.status", {}));
    const corePid = firstStatus?.pid;
    if (typeof corePid !== "number") throw new Error("Invalid Core process identity.");
    const [core, root, child] = await Promise.all([
      processSnapshot(corePid), processSnapshot(registration.rootPid), processSnapshot(registration.childPid),
    ]);
    if (`${corePid}:${core.startTime}` !== registration.core.generation || core.uid !== process.getuid!()
      || root.uid !== process.getuid!() || child.uid !== process.getuid!()
      || child.parent !== registration.rootPid || child.startTime !== registration.childStartTime) {
      throw new Error("Core or pane process identity does not match the registration.");
    }
    const params = { terminal: registration.paneId, fields: ["address", "state", "pid", "labels"] };
    verifySharedBrokerTerminal(await call("terminal.get", params), registration);
    const lastStatus = object(await call("server.status", {}));
    verifySharedBrokerTerminal(await call("terminal.get", params), registration);
    const [lastCore, lastRoot, lastChild, lastSocket, lastPath] = await Promise.all([
      processSnapshot(corePid), processSnapshot(registration.rootPid), processSnapshot(registration.childPid),
      stat(endpoint), realpath(endpoint),
    ]);
    if (lastStatus?.pid !== corePid || !sameProcess(core, lastCore) || !sameProcess(root, lastRoot)
      || !sameProcess(child, lastChild) || lastPath !== endpoint || !lastSocket.isSocket()
      || socket.dev !== lastSocket.dev || socket.ino !== lastSocket.ino || socket.uid !== lastSocket.uid) {
      throw new Error("Core or pane identity changed during registration.");
    }
  });
}
