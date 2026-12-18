import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdtemp, readdir, rm, unlink } from "node:fs/promises";
import { realpathSync, readlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { RpcHistoryIndexPool } from "./rpc-history-index.ts";
import { SHARED_PANE_MAX_ENVELOPE_BYTES, SHARED_PANE_MAX_PI_LINE_BYTES, SHARED_PANE_PROTOCOL_VERSION,
  type SharedPaneFence, type SharedPaneRegister } from "./rpc-pane-broker-contract.ts";
import { SharedBrokerJsonl } from "./shared-broker-jsonl.ts";
import { decodeSharedPaneMessage, IncompatibleSharedPaneProtocolError } from "./shared-broker-protocol.ts";
import { SharedBrokerRegistrationStore } from "./shared-broker-registration.ts";
import { brokerDirectory, privateDirectory, processIncarnation, serviceKey } from "./shared-broker-election.mjs";
import { sharedBrokerSocket, type SharedBrokerIdentity } from "./shared-broker-discovery.ts";
import { withSocketCore } from "./rpc-pane-keep.ts";
import { verifySharedBrokerIdentity } from "./shared-broker-identity.ts";
import { SharedBrokerController } from "./shared-broker-controller.ts";
import { SharedBrokerIdle } from "./shared-broker-idle.ts";

const LIMITS = { envelopeBytes: SHARED_PANE_MAX_ENVELOPE_BYTES, rawBytes: SHARED_PANE_MAX_PI_LINE_BYTES,
  pendingBytes: SHARED_PANE_MAX_PI_LINE_BYTES + SHARED_PANE_MAX_ENVELOPE_BYTES + 2 };

const REGISTRATION_ERRORS = new Set([
  "Invalid Core or child identity.", "Invalid Core socket identity.", "Invalid Core process identity.",
  "Invalid process identity.", "Process identity is unavailable or not live.",
  "Core or pane process identity does not match the registration.", "Core pane identity does not match the registration.",
  "Core or pane identity changed during registration.", "Pane stub is not live", "Pane stub is already registered",
  "Pane registration changed", "Unsafe pane registration", "Invalid pane registration", "Invalid pane registration identity",
  "Unsafe shared broker registration directory", "Unsafe pane registration lock", "Pane registration lock holder failed",
  "Pane registration lock holder exited before acquisition", "Invalid pane registration capability", "Pane registration is too large",
]);

function registrationFailure(stage: string, error: unknown): string {
  if (error instanceof Error && REGISTRATION_ERRORS.has(error.message)) return `${stage}: ${error.message}`;
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  return `${stage}: verification failed${/^[A-Z][A-Z0-9_]{1,30}$/.test(code) ? ` (${code})` : ""}`;
}
// Keep the complete serialized event below the watchdog's line-splitting limit.
function startupDiagnostic(error: unknown): string {
  const clean = (value: string) => value.slice(0, 8000)
    .replace(/\b(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
    .replace(/\b(api[_-]?key|token|password|secret|authorization)(["']?\s*[=:]\s*["']?)[^\s"',;]+/gi, "$1$2[redacted]");
  let message = "Unprintable rejection", stack = "";
  try {
    if (error instanceof Error) {
      try { if (typeof error.message === "string") message = clean(error.message); } catch { /* hostile getter */ }
      try { if (typeof error.stack === "string") stack = clean(error.stack); } catch { /* hostile getter */ }
    } else message = clean(String(error));
  } catch { /* A rejection may have hostile coercion or prototype traps. */ }
  message = message.slice(0, 1000);
  stack = stack.slice(0, 4000);
  let record = JSON.stringify({ source: "broker-load", phase: "controller-start", message, stack });
  while (Buffer.byteLength(record) > 6000) {
    if (stack.length) stack = stack.slice(0, Math.floor(stack.length * 0.75));
    else message = message.slice(0, Math.floor(message.length * 0.75));
    record = JSON.stringify({ source: "broker-load", phase: "controller-start", message, stack });
  }
  return record;
}

/** Observe startup separately so the receive loop remains live during startup. */
export async function observeControllerStartup(startup: Promise<void>, retiring: () => boolean,
  send: (message: { type: "unrecoverable"; reason: string } & SharedPaneFence) => Promise<void>,
  destroy: () => void, fence: SharedPaneFence): Promise<void> {
  try { await startup; }
  catch (error) {
    if (retiring()) return;
    try { console.error(startupDiagnostic(error)); } catch { /* Diagnostics must not disrupt teardown. */ }
    try { await send({ type: "unrecoverable", ...fence, reason: "Controller could not start" }); }
    finally { destroy(); }
  }
}

function startupIdentity(value: unknown): SharedBrokerIdentity {
  if (!value || typeof value !== "object") throw new Error("Invalid broker identity");
  const identity = value as SharedBrokerIdentity;
  if (typeof process.getuid !== "function" || typeof identity.directory !== "string" ||
      typeof identity.key !== "string" || !/^[a-f0-9]{64}$/.test(identity.key) ||
      !identity.core || typeof identity.core.endpoint !== "string" || typeof identity.core.generation !== "string" ||
      typeof identity.runtime !== "string") throw new Error("Invalid broker identity");
  const match = /^(\d+):\d+$/.exec(identity.core.generation);
  if (!match) throw new Error("Invalid Core incarnation");
  const pid = Number(match[1]);
  if (identity.directory !== brokerDirectory(identity.core.endpoint) ||
      realpathSync(identity.core.endpoint) !== identity.core.endpoint || realpathSync(identity.runtime) !== identity.runtime ||
      processIncarnation(pid) !== identity.core.generation ||
      serviceKey({ coreEndpoint: identity.core.endpoint, corePid: pid, runtime: identity.runtime }) !== identity.key) {
    throw new Error("Broker identity changed");
  }
  return identity;
}

async function checkCore(identity: SharedBrokerIdentity): Promise<void> {
  const pid = Number(identity.core.generation.split(":")[0]);
  await withSocketCore(identity.core.endpoint, async call => {
    const status = await call<{ pid?: unknown } | null>("server.status", {});
    if (status?.pid !== pid || processIncarnation(pid) !== identity.core.generation) throw new Error("Core incarnation changed");
  });
}

async function removeStaleSocket(path: string): Promise<void> {
  try {
    const stat = await lstat(path);
    if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw new Error("Unsafe broker socket");
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function controllerDirectoryPrefix(identity: SharedBrokerIdentity): string {
  return `pi-sb-${process.getuid?.()}-${Buffer.from(identity.key, "hex").toString("base64url")}-`;
}

async function removeOldControllerDirectories(prefix: string): Promise<void> {
  for (const name of await readdir("/tmp")) {
    if (!name.startsWith(prefix)) continue;
    const path = join("/tmp", name);
    try {
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Unsafe old controller directory");
      await rm(path, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

/** Run only in the watchdog's child with its inherited election lock held. */
async function serve(identity: SharedBrokerIdentity): Promise<void> {
  privateDirectory(identity.directory);
  const lock = join(identity.directory, `${identity.key}.lock`);
  if (!process.connected || readlinkSync("/proc/self/fd/3") !== lock) throw new Error("Broker has no election lock");
  await checkCore(identity);
  const controllerPrefix = controllerDirectoryPrefix(identity);
  await removeOldControllerDirectories(controllerPrefix);
  const socketPath = sharedBrokerSocket(identity);
  await removeStaleSocket(socketPath);
  const registrationDir = join(identity.directory, identity.key);
  privateDirectory(registrationDir);
  const store = new SharedBrokerRegistrationStore(registrationDir);
  await store.sweep();
  const active = new Set<string>();
  const historyIndexPool = new RpcHistoryIndexPool();

  const accept = async (socket: Socket) => {
    const io = new SharedBrokerJsonl(socket, LIMITS);
    let registration: SharedPaneRegister | undefined;
    let controller: SharedBrokerController | undefined;
    socket.once("close", () => { void controller?.close().catch(() => {}); });
    let directory: string | undefined;
    let reserved = false;
    let fence: SharedPaneFence | undefined;
    let startup: Promise<void> | undefined;
    let retiring = false;
    const selections = new Set<string>();
    try {
      for await (const frame of io) {
        let message;
        try { message = decodeSharedPaneMessage(frame, "stub"); }
        catch (error) {
          if (error instanceof IncompatibleSharedPaneProtocolError) await io.send({ type: "incompatible", supportedVersion: error.supportedVersion });
          throw error;
        }
        if (!registration) {
          if (message.type !== "register") throw new Error("Expected pane registration");
          registration = message;
          if (message.core.endpoint !== identity.core.endpoint || message.core.generation !== identity.core.generation) {
            await io.send({ type: "registration-rejected", reason: "Core identity does not match the broker" });
            break;
          }
          if (active.has(message.paneId)) {
            await io.send({ type: "registration-rejected", reason: "Pane already has an active attachment" });
            break;
          }
          active.add(message.paneId);
          reserved = true;
          try {
            await verifySharedBrokerIdentity(message);
          } catch (error) {
            await io.send({ type: "registration-rejected", reason: registrationFailure("Pane identity", error) });
            break;
          }
          try {
            if (message.attachment === "reattach") await store.verify(message);
            else await store.create(message);
          } catch (error) {
            await io.send({ type: "registration-rejected", reason: registrationFailure("Pane recovery state", error) });
            break;
          }
          directory = await mkdtemp(join("/tmp", controllerPrefix));
          fence = { brokerGeneration: randomUUID(), paneId: message.paneId };
          // The wire fence is per attachment, not the broker process incarnation.
          console.error(`shared-attachment registered brokerGeneration=${processIncarnation(process.pid)} attachmentFence=${fence.brokerGeneration}`);
          controller = new SharedBrokerController({ registration: message, fence, directory, historyIndexPool,
            send: (envelope, raw) => io.send({ ...envelope }, raw), onError: () => { socket.destroy(); } });
          await io.send({ type: "registered", protocolVersion: SHARED_PANE_PROTOCOL_VERSION, fence });
          startup = controller.start();
          void observeControllerStartup(startup, () => retiring, message => io.send({ ...message }),
            () => { socket.destroy(); }, fence).catch(() => { socket.destroy(); });
          continue;
        }
        if (message.type === "register" || !fence || message.paneId !== fence.paneId || message.brokerGeneration !== fence.brokerGeneration) {
          throw new Error("Invalid broker generation");
        }
        if (message.type === "pane-selection") {
          if (selections.has(message.requestId)) throw new Error("Duplicate pane selection request");
          selections.add(message.requestId);
          const requestId = message.requestId;
          const selectedFence = fence;
          // Selection uses Pi RPC; keep processing its response frames on this loop.
          void controller!.selection().then(
            async selected => { if (!retiring) await io.send({ type: "pane-selection-result", ...selectedFence, requestId, outcome: "ok", ...selected }); },
            async () => { if (!retiring) await io.send({ type: "pane-selection-result", ...selectedFence, requestId, outcome: "error" }); },
          ).catch(() => { socket.destroy(); }).finally(() => { selections.delete(requestId); });
          continue;
        }
        if (message.type === "pane-retire") {
          retiring = true;
          await controller!.close();
          await startup?.catch(() => {});
          await store.remove(registration);
          if (directory) { await rm(directory, { recursive: true, force: true }); directory = undefined; }
          active.delete(registration.paneId);
          reserved = false;
          await io.send({ type: "pane-retired", ...fence });
          break;
        }
        if (message.type === "pane-close") {
          await store.remove(registration);
          break;
        }
        await controller!.receive(message, frame.raw);
      }
    } catch {
      // A stream gap or invalid transient state is unrecoverable for this pane, not a silent reconnect loop.
      if (fence && !retiring && !socket.destroyed) {
        await io.send({ type: "unrecoverable", ...fence, reason: "Pane stream or recovery state is invalid" }).catch(() => {});
      }
    } finally {
      socket.destroy();
      await controller?.close().catch(() => {});
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
      if (reserved && registration) active.delete(registration.paneId);
    }
  };
  const idle = new SharedBrokerIdle(() => {
    // Stop accepting before telling the lock holder to retire the service.
    server.close();
    if (!process.connected) return process.exit(1);
    process.send!({ type: "broker-idle" }, error => { if (error) process.exit(1); });
  });
  const server = createServer(socket => {
    idle.connected();
    void accept(socket).finally(() => idle.disconnected());
  });
  server.on("error", () => { process.exit(1); });
  server.listen(socketPath, () => {
    void chmod(socketPath, 0o600).catch(() => process.exit(1));
    idle.start();
  });
}

if (process.argv[3] && process.argv[3] === new URL(import.meta.url).href) {
  const identity = startupIdentity(JSON.parse(process.argv[4] ?? "null"));
  await serve(identity);
}
