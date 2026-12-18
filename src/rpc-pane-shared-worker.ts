import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import type { MessagePort } from "node:worker_threads";
import { RpcPaneProcess } from "./rpc-pane-process.ts";
import { prepareSharedPane, sharedPaneLifecycle } from "./rpc-pane-shared-runtime.ts";
import { loadPlan, keepPaneRecovery } from "./rpc-pane-shared-runtime.ts";
import { storedLaunchEnvironment } from "./rpc-launch-env.ts";
import { readTeleportRecord } from "./rpc-pane-teleport-record.ts";
import { hasTeleportContinuation } from "./rpc-pane-teleport-plan.ts";
import { servePaneTeleport, SafeTeleportStartFailure, UnsafeTeleportRetirement, type TeleportHooks } from "./rpc-pane-teleport.ts";
import { fileURLToPath } from "node:url";
import { SharedBrokerJsonl } from "./shared-broker-jsonl.ts";
import { decodeSharedPaneMessage } from "./shared-broker-protocol.ts";
import { SHARED_PANE_PROTOCOL_VERSION, type SharedPaneRegister } from "./rpc-pane-broker-contract.ts";
import { SharedBrokerRegistrationStore } from "./shared-broker-registration.ts";
// @ts-expect-error This source is also staged in the supervisor.
import { createPaneSpool } from "./rpc-pane-spool.mjs";
// @ts-expect-error This source is also staged in the supervisor.
import { createPaneJournal } from "./rpc-pane-journal.mjs";
// @ts-expect-error This source is also staged in the supervisor.
import { createPanePendingUi } from "./rpc-pane-pending-ui.mjs";
// @ts-expect-error This source is also staged in the supervisor.
import { createPaneStream } from "./rpc-pane-stream.mjs";
// @ts-expect-error This source is also staged in the supervisor.
import { createPaneMutations } from "./rpc-pane-mutations.mjs";
// @ts-expect-error This source is also staged in the supervisor.
import { createPaneLive } from "./rpc-pane-live.mjs";
// @ts-expect-error This source is also staged in the supervisor.
import { createPaneAttachment } from "./rpc-pane-attachment.mjs";
// @ts-expect-error This source is also staged in the supervisor.
import { createPaneProxies } from "./rpc-pane-proxies.mjs";
// @ts-expect-error This source is also staged in the supervisor.
import { replayPaneSnapshot } from "./rpc-pane-reattach.mjs";
// @ts-expect-error This source is also staged in the supervisor.
import { readPaneChildStartTime } from "./rpc-pane-child-identity.mjs";

const RAW_LIMIT = 128 * 1024 * 1024;
const DEFAULT_SPOOL_BYTES = 256 * 1024 * 1024;
const ENVELOPE_LIMIT = 64 * 1024;
const RECOVERY_MS = 60_000;
const MUTATIONS_LIMIT = 64;
const REGISTRATION_RETRY_MIN_MS = 250;
const REGISTRATION_RETRY_MAX_MS = 5_000;

type Recovery = Parameters<typeof prepareSharedPane>[2];
type Notice = Parameters<typeof sharedPaneLifecycle>[2];
type Connector = (options: { coreEndpoint: string; runtime: string; agentDir: string; signal?: AbortSignal }) => Promise<{
  socket: net.Socket; core: SharedPaneRegister["core"]; registrationDirectory: string;
}>;

async function withAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return await new Promise<T>((resolve, reject) => {
    const aborted = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => signal.removeEventListener("abort", aborted);
    signal.addEventListener("abort", aborted, { once: true });
    work.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}
/** The pane owns Teleport and keeps a separate, fenced broker attachment for each child. */
export async function serveSharedPane(file: string, directory: string, spoolDirectory: string, port: MessagePort,
  recovery?: Recovery, view = "gui"): Promise<void> {
  const initial = loadPlan(file);
  if (initial.teleport && (!recovery || readTeleportRecord(initial.teleport).state === "prepared")) {
    throw new Error("Teleport recovery was not reconciled before startup.");
  }
  await servePaneTeleport(initial, file, directory, {
    async saveRecovery(plan) {
      const runtime = fileURLToPath(new URL("./rpc-pane-runtime.ts", import.meta.url));
      await keepPaneRecovery(plan.terminal, { command: [plan.node ?? process.execPath, runtime, "recover", file, view, ""],
        folder: plan.cwd, env: storedLaunchEnvironment(plan.env) ?? {} });
    },
    start(_plan, recovered, hooks) {
      return new Promise<void>((resolve, reject) => {
        let ready = false;
        void serveSharedChild(file, directory, spoolDirectory, port, recovered, hooks, () => { ready = true; resolve(); })
          .catch(error => {
            if (!ready) reject(error);
            else if (!hooks.exited(error instanceof Error ? error.message : undefined)) {
              port.postMessage({ type: "failed", reason: "The shared Pi connection failed." });
            }
          });
      });
    },
    fallback: plan => port.postMessage({ type: "fallback", cwd: plan.cwd, args: plan.args, sessionId: plan.sessionId }),
    unsafe: plan => port.postMessage({ type: "exit", mode: "tui", args: plan.args,
      reason: "Teleport could not safely restore the source. Inspect the saved operation before continuing." }),
  }, recovery);
}
/** Runs inside the kept root's worker; Pi and its pipes remain owned by the supervisor. */
async function serveSharedChild(file: string, directory: string, spoolDirectory: string, port: MessagePort, recovery: Recovery | undefined,
  hooks: TeleportHooks, started: () => void): Promise<void> {
  const notify: Notice = message => port.postMessage(message);
  const quota = process.env.PI_STEREO_SHARED_SPOOL_BYTES === undefined ? DEFAULT_SPOOL_BYTES : Number(process.env.PI_STEREO_SHARED_SPOOL_BYTES);
  if (!Number.isSafeInteger(quota) || quota <= 0) throw new Error("Invalid shared spool quota");
  const recoveryMs = process.env.PI_STEREO_SHARED_RECOVERY_MS === undefined ? RECOVERY_MS : Number(process.env.PI_STEREO_SHARED_RECOVERY_MS);
  if (!Number.isSafeInteger(recoveryMs) || recoveryMs <= 0 || recoveryMs > 2_147_483_647) throw new Error("Invalid shared recovery timeout");
  const endpoint = process.env.HC_TERMINAL_SOCKET;
  if (!endpoint) throw new Error("The Core socket is unavailable");
  const saved = loadPlan(file);
  const prepared = await prepareSharedPane(file, directory, recovery, { env: hooks.env, holdWritesUntilReady: hooks.holdWritesUntilReady,
    resumeWorkflow: recovery !== undefined && hasTeleportContinuation(saved) });
  // Remote Teleport must not use the legacy bridge while this broker owns the pane.
  prepared.launch.env.PI_STEREO_SHARED_PANE = "1";
  const lifecycle = sharedPaneLifecycle(file, recovery, notify);
  const controller = new AbortController();
  let fatalReject!: (error: Error) => void;
  let fatalError: Error | undefined;
  const fatal = new Promise<never>((_, reject) => { fatalReject = reject; });
  void fatal.catch(() => {});
  const fail = (error: unknown) => {
    fatalError ??= error instanceof Error ? error : new Error("Shared pane failed");
    fatalReject(fatalError);
  };
  const proxies = await createPaneProxies(fs, net, path, directory, process.getuid?.(), fail);
  const spool = createPaneSpool(fs, path, crypto, spoolDirectory, process.getuid?.(), quota);
  const journal = createPaneJournal(spool, crypto.randomUUID(), prepared.sessionId);
  const ui = createPanePendingUi(RAW_LIMIT);
  const child = new RpcPaneProcess(port, prepared.launch.program, prepared.launch.args, prepared.launch.env, prepared.launch.cwd);
  let deliberateStop = false;
  child.on("error", error => { if (!deliberateStop) fail(error); });
  child.stdin.on("error", error => { if (!deliberateStop) fail(error); });
  let retirementConfirmed = false;
  let childClosed = false;
  let registrationAttempted = false;
  child.once("close", () => { childClosed = true; if (!deliberateStop) fail(new Error("The Pi RPC child exited")); });
  const write = (raw: string) => { child.stdin.write(raw); };
  const mutations = createPaneMutations(MUTATIONS_LIMIT, write);
  const live = createPaneLive(createPaneStream, journal, ui, mutations, RAW_LIMIT, write, prepared.headless);
  let attachment: ReturnType<typeof createPaneAttachment> | undefined;
  let streaming = false;
  let hookReady = false;
  let blocked = false;
  let blockedReason: string | undefined;
  let storageRetry: NodeJS.Timeout | undefined;
  let connection: net.Socket | undefined;
  let finishChild!: () => void;
  const childFinished = new Promise<void>(resolve => { finishChild = resolve; });
  let retireReply: { resolve(): void; reject(error: Error): void } | undefined;
  const selections = new Map<string, { resolve(value: { model: string; thinking: string }): void; reject(error: Error): void }>();
  function rejectPending(): void {
    const error = new Error("Shared broker disconnected during Teleport.");
    retireReply?.reject(error);
    retireReply = undefined;
    for (const pending of selections.values()) pending.reject(error);
    selections.clear();
  }
  let attachmentFence: string | undefined;
  const attachmentEvent = (event: string) => {
    // Only the random attachment fence and fixed event names leave the worker.
    const id = attachmentFence && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(attachmentFence) ? attachmentFence : "unknown";
    notify({ type: "diagnostic", source: "shared-attachment", message: `${event} attachmentFence=${id}` });
  };
  let storageFault: Error | undefined;
  const waitForStorage = (error: unknown) => {
    if (storageFault) return;
    storageFault = error instanceof Error ? error : new Error("Pi stream recovery failed");
    clearTimeout(storageRetry);
    storageRetry = undefined;
    child.stdout.pause();
    connection?.destroy();
    notify({ type: "diagnostic", source: "shared-spool", message: storageFault.stack ?? storageFault.message });
    notify({ type: "storage-wait", reason: "Pi output is paused because its stream cannot be recovered safely." });
  };
  let serial: Promise<void> = Promise.resolve();
  const run = (action: () => Promise<void> | void) => {
    const task = serial.then(action);
    serial = task.catch(() => {});
    return task;
  };
  const publish = async (result: { writable: boolean; reason?: string; frames: { envelope: Record<string, unknown>; raw?: string }[] }) => {
    if (prepared.headless && !result.writable && (!blocked || blockedReason !== result.reason)) {
      const reason = result.reason === "SPOOL_SPACE" ? "Pi output is paused because the spool disk is full."
        : "Pi output is paused because its spool quota is full; increase the quota to resume.";
      notify({ type: "storage-wait", reason });
    }
    if (prepared.headless && result.writable && blocked && !storageFault) notify({ type: "storage-resumed" });
    blocked = !result.writable;
    blockedReason = result.reason;
    clearTimeout(storageRetry);
    storageRetry = undefined;
    if (prepared.headless && blockedReason === "SPOOL_SPACE") {
      storageRetry = setTimeout(() => {
        storageRetry = undefined;
        void run(resume).catch(waitForStorage);
      }, 5_000);
      storageRetry.unref();
    }
    if (attachment && streaming) {
      try { await attachment.publish(result.frames); }
      catch { connection?.destroy(); }
    }
  };
  child.stdout.on("data", (chunk: Buffer) => {
    child.stdout.pause();
    void run(async () => {
      await publish(live.write(Buffer.from(chunk)));
      if (!blocked && !storageFault) child.stdout.resume();
    }).catch(error => { if (prepared.headless) waitForStorage(error); else fail(error); });
  });
  child.stdout.on("error", fail);
  const resume = async () => {
    if (!blocked || storageFault) return;
    await publish(live.resume());
    if (!blocked && !storageFault) child.stdout.resume();
  };
  const capability = crypto.randomBytes(32).toString("hex");
  const onPortMessage = (message: { type?: string; id?: unknown; bytes?: unknown }) => {
    if (message?.type === "shared-close") {
      void run(async () => { await attachment?.close(); port.postMessage({ type: "shared-closed" }); }).catch(fail);
      return;
    }
    if (message?.type !== "shared-quota" || typeof message.id !== "string") return;
    const id = message.id;
    void run(async () => {
      if (!prepared.headless || storageFault || typeof message.bytes !== "number" || !Number.isSafeInteger(message.bytes) || message.bytes <= 0) {
        port.postMessage({ type: "shared-quota-result", id, ok: false, reason: "The spool quota cannot be changed in this state." });
        return;
      }
      spool.increaseQuota(message.bytes);
      await resume();
      port.postMessage({ type: "shared-quota-result", id, ok: true });
    }).catch(error => {
      if (prepared.headless) waitForStorage(error); else fail(error);
      port.postMessage({ type: "shared-quota-result", id, ok: false, reason: "The spool could not resume safely." });
    });
  };
  port.on("message", onPortMessage);
  port.postMessage({ type: "shared-started" });
  const childId = crypto.randomUUID();
  const discoveryName = "./shared-broker-discovery.ts";
  try {
    await Promise.race([once(child, "spawn"), fatal]);
    if (!child.pid) throw new Error("Pi did not report its PID");
    const pid = child.pid;
    const startTime = readPaneChildStartTime(fs.readFileSync, pid, process.pid);
    await Promise.race([lifecycle.waitForChild(pid, controller.signal), fatal]);
    const discovery = await import(discoveryName) as { connectOrStartSharedBroker: Connector };
    let initial = true;
    let deadline: AbortSignal | undefined;
    let rejectionDelay = REGISTRATION_RETRY_MIN_MS;
    let lastRejection: string | undefined;
    while (true) {
      // A damaged or incomplete journal cannot safely be replayed. Keep the child
      // fenced and paused until it exits or the pane is explicitly closed.
      if (storageFault) await fatal;
      if (!prepared.headless && !deadline) deadline = AbortSignal.timeout(recoveryMs);
      const signal = deadline ? AbortSignal.any([controller.signal, deadline]) : controller.signal;
      try {
        await Promise.race([mutations.waitForSettled(signal), fatal]);
        attachmentEvent(initial ? "initial-connect" : "reattach-connect");
        const connected = await Promise.race([discovery.connectOrStartSharedBroker({ coreEndpoint: endpoint, runtime: prepared.runtime, agentDir: prepared.controller.agentDir, signal }), fatal]);
        connection = connected.socket;
        if (storageFault) throw storageFault;
        const transport = new SharedBrokerJsonl(connection, { envelopeBytes: ENVELOPE_LIMIT, rawBytes: RAW_LIMIT,
          pendingBytes: RAW_LIMIT + ENVELOPE_LIMIT + 2 });
        const iterator = transport[Symbol.asyncIterator]();
        const request: SharedPaneRegister = { type: "register", protocolVersion: SHARED_PANE_PROTOCOL_VERSION,
          registrationCapability: capability, core: connected.core, paneId: prepared.controller.terminal, rootPid: process.pid,
          childId, childPid: pid, childStartTime: startTime, sessionId: prepared.sessionId, sessionFile: prepared.sessionFile,
          headless: prepared.headless, controller: prepared.controller, attachment: initial ? "initial" : "reattach",
          stream: journal.acknowledged(), turnStart: journal.turnStart(), ...(!initial ? { bridgeState: proxies.bridgeState() } : {}) };
        // Once the request may reach the broker, only an acknowledged retirement is safe.
        registrationAttempted = true;
        await withAbort(Promise.race([run(() => transport.send(request)), fatal]), signal);
        const first = await withAbort(Promise.race([iterator.next(), fatal]), signal);
        if (first.done) throw new Error("Broker closed before registration");
        const registration = decodeSharedPaneMessage(first.value, "broker");
        if (registration.type === "incompatible") {
          try { await new SharedBrokerRegistrationStore(connected.registrationDirectory).remove(request); }
          catch (error) {
            // An initial registration may never have reached the broker. Once it
            // was acknowledged, missing or unsafe state must stop replacement.
            if (!initial || (error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw Object.assign(new Error("Pane registration could not be retired", { cause: error }), { code: "PANE_UNRECOVERABLE" });
            }
          }
          // The supervisor must not wait for a close acknowledgement from this ending child.
          port.postMessage({ type: "shared-registration-retired" });
          throw Object.assign(new Error("Shared broker protocol is incompatible"), { code: "PANE_INCOMPATIBLE" });
        }
        if (registration.type === "registration-rejected") {
          const reason = registration.reason.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 512);
          if (reason !== lastRejection) {
            notify({ type: "diagnostic", source: "shared-registration", message: `Broker rejected registration: ${reason}` });
            lastRejection = reason;
          }
          throw Object.assign(new Error("Shared broker rejected registration"), { code: "PANE_REGISTRATION_REJECTED" });
        }
        if (registration.type !== "registered") throw new Error("Invalid shared broker registration");
        if (lastRejection !== undefined) notify({ type: "diagnostic", source: "shared-registration", message: "Broker registration recovered." });
        lastRejection = undefined;
        rejectionDelay = REGISTRATION_RETRY_MIN_MS;
        const fence = registration.fence;
        const select = async () => {
          const requestId = crypto.randomUUID();
          const result = new Promise<{ model: string; thinking: string }>((resolve, reject) => selections.set(requestId, { resolve, reject }));
          void result.catch(() => {});
          try {
            await run(() => transport.send({ type: "pane-selection", ...fence, requestId }));
            return await withAbort(result, AbortSignal.timeout(recoveryMs));
          } finally { selections.delete(requestId); }
        };
        const retire = async () => {
          deliberateStop = true;
          try {
            const waitClosed = () => {
              if (childClosed) return Promise.resolve();
              return new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => { cleanup(); reject(new Error("Pi RPC did not stop.")); }, recoveryMs);
                const onClose = () => { cleanup(); resolve(); };
                const cleanup = () => { clearTimeout(timer); child.off("close", onClose); };
                child.once("close", onClose);
              });
            };
            const closed = waitClosed();
            child.stdin.end();
            try { await closed; }
            catch {
              child.kill("SIGKILL");
              await waitClosed();
            }
            const acknowledged = new Promise<void>((resolve, reject) => { retireReply = { resolve, reject }; });
            void acknowledged.catch(() => {});
            await run(() => transport.send({ type: "pane-retire", ...fence }));
            await withAbort(acknowledged, AbortSignal.timeout(recoveryMs));
            controller.abort();
            await childFinished;
          } catch (error) {
            controller.abort();
            throw new UnsafeTeleportRetirement("The previous Pi or broker retirement could not be confirmed.", { cause: error });
          }
        };
        hooks.relocation(retire, select);
        attachmentFence = fence.brokerGeneration;
        attachmentEvent(initial ? "initial-registered" : "reattach-registered");
        const wasInitial = initial;
        initial = false;
        await withAbort(Promise.race([run(async () => {
          attachment = createPaneAttachment({ fence, reattach: !wasInitial, journal, ui, mutations, live, proxies,
            lifecycle: {
              start: async (socket: string) => {
                await lifecycle.start(socket, pid);
                // Only an initial route can wait indefinitely for Pi history. A
                // reattachment stays bounded until all recovery barriers are ready.
                if (wasInitial) deadline = undefined;
              },
              ready: async () => {
                await lifecycle.ready(deadline ? signal : controller.signal);
                if (!hookReady) { await hooks.ready(); hookReady = true; started(); }
                deadline = undefined;
              }, status: lifecycle.status,
              phase: (message: { phase: number; label: string; writer: boolean }) => notify({ type: "startup-phase", phase: message.phase, label: message.label, writer: message.writer }),
              progress: (message: { phase: number; value: number }) => notify({ type: "startup-progress", phase: message.phase, value: message.value }),
              stop: (message: { mode: "gui" | "tui"; model: string; thinking: string; deadline: number; attempt?: string }) =>
                lifecycle.stop(message.mode, message, performance.now() + Math.max(0, message.deadline - Date.now()), message.attempt),
            }, replay: replayPaneSnapshot, send: (envelope: Record<string, unknown> & { type: string }, raw?: string) => transport.send(envelope, raw),
            resume, exit: async (reason?: string) => {
              if (deliberateStop) return;
              await attachment?.close();
              await lifecycle.exit(reason);
            } });
          await attachment.begin();
          attachmentEvent(wasInitial ? "initial-begun" : "reattach-begun");
          streaming = wasInitial;
        }), fatal]), signal);
        while (true) {
          const next = await withAbort(Promise.race([iterator.next(), fatal]), deadline ? signal : controller.signal);
          if (next.done) throw new Error("Shared broker disconnected");
          const message = decodeSharedPaneMessage(next.value, "broker");
          if (message.type === "pane-retired") {
            if (message.paneId !== fence.paneId || message.brokerGeneration !== fence.brokerGeneration || !retireReply) {
              throw new Error("Invalid broker retirement acknowledgement");
            }
            retirementConfirmed = true;
            retireReply.resolve();
            retireReply = undefined;
            continue;
          }
          if (message.type === "pane-selection-result") {
            if (message.paneId !== fence.paneId || message.brokerGeneration !== fence.brokerGeneration) throw new Error("Invalid selection fence");
            const pending = selections.get(message.requestId);
            if (!pending) continue;
            selections.delete(message.requestId);
            if (message.outcome === "ok") pending.resolve({ model: message.model, thinking: message.thinking });
            else pending.reject(new Error("The current Pi selection is unavailable."));
            continue;
          }
          await withAbort(Promise.race([run(async () => {
            await attachment!.dispatch(message, next.value.raw);
            if (message.type === "replay") { streaming = true; attachmentEvent("replay-complete"); }
            else if (message.type === "reattached") attachmentEvent("reattached");
            else if (message.type === "controller-start") attachmentEvent("controller-start-dispatched");
            else if (message.type === "controller-ready") attachmentEvent("controller-ready-dispatched");
          }), fatal]), deadline ? signal : controller.signal);
        }
      } catch (error) {
        attachmentEvent("disconnected");
        connection?.destroy();
        rejectPending();
        await run(() => { attachment?.disconnect(); attachment = undefined; streaming = false; proxies.clearTargets(); });
        connection = undefined;
        if (deliberateStop) return;
        if (fatalError) throw fatalError;
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        const unrecoverable = code === "PANE_UNRECOVERABLE" || code === "SPOOL_IO" || code === "SPOOL_GAP" ||
          code === "SPOOL_RECORD" || code === "SPOOL_CAPACITY";
        if (prepared.headless && (storageFault || unrecoverable)) {
          waitForStorage(error);
          continue;
        }
        if (controller.signal.aborted || deadline?.aborted || code === "PANE_INCOMPATIBLE" || unrecoverable) throw error;
        const retryDelay = code === "PANE_REGISTRATION_REJECTED" ? rejectionDelay : REGISTRATION_RETRY_MIN_MS;
        if (code === "PANE_REGISTRATION_REJECTED") rejectionDelay = Math.min(rejectionDelay * 2, REGISTRATION_RETRY_MAX_MS);
        await Promise.race([sleep(retryDelay, undefined, { signal: deadline ? signal : controller.signal }), fatal]);
      }
    }
  } catch (error) {
    // A confirmed dead child which never sent a registration cannot retain a broker writer.
    if (childClosed && !registrationAttempted) {
      throw new SafeTeleportStartFailure("The Pi exited before shared registration.", { cause: error });
    }
    throw error;
  } finally {
    controller.abort();
    clearTimeout(storageRetry);
    connection?.destroy();
    port.off("message", onPortMessage);
    rejectPending();
    try {
      await proxies.close();
      if (retirementConfirmed) fs.rmSync(spool.directory, { recursive: true, force: true });
    } finally { finishChild(); }
  }
}
