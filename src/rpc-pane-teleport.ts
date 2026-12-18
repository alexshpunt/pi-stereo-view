import { findNode, findPiEntry } from "./rpc-headless-launch.ts";
import { listenTeleportChannel } from "./rpc-pane-teleport-channel.ts";
import { readTeleportRecord, writeTeleportRecord, type TeleportRecord } from "./rpc-pane-teleport-record.ts";
import { planAt, savePlan, selectionArgs, sessionArgs, validateLocation } from "./rpc-pane-teleport-plan.ts";
import type { Plan, RecoveredLaunch } from "./rpc-pane-shared-runtime.ts";

const TELEPORT_LIMIT_MS = 60_000;

export type TeleportHooks = {
  directory: string;
  env: NodeJS.ProcessEnv;
  holdWritesUntilReady: boolean;
  relocation(stop: () => Promise<void>, selection: () => Promise<{ model: string; thinking: string }>): void;
  ready(): Promise<void>;
  exited(reason?: string): boolean;
};

/** A replacement must not start when retirement of the previous writer is unconfirmed. */
export class UnsafeTeleportRetirement extends Error {}

/** The launch exited before it could register a writer with the shared broker. */
export class SafeTeleportStartFailure extends Error {}

export type TeleportHost = {
  saveRecovery(plan: Plan): Promise<void>;
  start(plan: Plan, recovery: RecoveredLaunch | undefined, hooks: TeleportHooks): Promise<void>;
  fallback(plan: Plan): void;
  unsafe(plan: Plan): void;
};
type TeleportAttempt = {
  file: string;
  record: TeleportRecord;
  side: "target" | "source";
  arrival?: { resolve(value: { committed: boolean; error?: string }): void; reject(error: Error): void };
  signalled: boolean;
  ready: boolean;
  failed?: Error;
  handshake: Promise<void>;
  resolveHandshake(): void;
  rejectHandshake(error: Error): void;
};

function teleportAttempt(file: string, record: TeleportRecord, side: "target" | "source"): TeleportAttempt {
  let resolveHandshake!: () => void;
  let rejectHandshake!: (error: Error) => void;
  const handshake = new Promise<void>((resolve, reject) => { resolveHandshake = resolve; rejectHandshake = reject; });
  void handshake.catch(() => undefined);
  return { file, record, side, signalled: false, ready: false, handshake, resolveHandshake, rejectHandshake };
}

/** Owns serial Pi launches and the durable move while the kept root owns each Pi process. */
export async function servePaneTeleport(initial: Plan, file: string, directory: string, host: TeleportHost,
  recovery?: RecoveredLaunch): Promise<void> {
  let plan = initial;
  let stop: (() => Promise<void>) | undefined;
  let selection: (() => Promise<{ model: string; thinking: string }>) | undefined;
  let attempt: TeleportAttempt | undefined;
  let moving = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeoutError: Error | undefined;
  let rejectMove: ((error: Error) => void) | undefined;

  function failAttempt(error: Error, current = attempt): void {
    timeoutError ??= error;
    rejectMove?.(error);
    if (!current || current.failed) return;
    current.failed = error;
    current.arrival?.reject(error);
    current.arrival = undefined;
    current.rejectHandshake(error);
  }

  function completeAttempt(current: TeleportAttempt): void {
    if (current.failed || !current.ready || !current.arrival) return;
    const arrival = current.arrival;
    current.arrival = undefined;
    try {
      if (current.side === "target" && current.record.state === "prepared") {
        const committed = { ...current.record, state: "committed" as const };
        writeTeleportRecord(current.file, committed);
        current.record = committed;
        announceFallback();
      }
      arrival.resolve(current.side === "target" ? { committed: true }
        : { committed: false, error: current.record.error ?? "The move did not complete." });
      current.resolveHandshake();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("The Teleport outcome could not be persisted.");
      arrival.reject(failure);
      failAttempt(failure, current);
    }
  }

  function verifyRequest(path: string, id: string): TeleportAttempt {
    if (!attempt || attempt.file !== path || attempt.record.id !== id || plan.teleport !== path) {
      throw new Error("Teleport operation does not match the running Pi.");
    }
    return attempt;
  }

  const channel = await listenTeleportChannel(directory, {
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
          ...(plan.resumeArgs ? { resumeArgs: selectionArgs(plan.resumeArgs, selected) } : {}), teleport: path,
          teleportSourceLaunch: { entry: plan.entry, node: plan.node ?? process.execPath } };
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
      completeAttempt(current);
      return response;
    },
    async abort(path, id, reason) {
      const current = verifyRequest(path, id);
      if (current.side !== "target" || current.signalled) throw new Error("Teleport cannot abort this launch.");
      current.signalled = true;
      failAttempt(new Error(reason), current);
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
    await host.saveRecovery(plan);
  }

  function announceFallback(): void {
    host.fallback(plan);
  }

  async function start(next: Plan, current?: TeleportAttempt, recovered?: RecoveredLaunch): Promise<void> {
    plan = next;
    attempt = current;
    const token = channel.rotateToken();
    const hosting = host.start(plan, recovered, {
      // Herdr App resolves the broker and escape sockets in the supervision directory.
      directory,
      holdWritesUntilReady: !!current,
      env: { PI_HERDR_TELEPORT_SOCKET: channel.socket, PI_HERDR_TELEPORT_TOKEN: token,
        PI_HERDR_TELEPORT_RECORD: current?.file },
      relocation(close, currentSelection) { stop = close; selection = currentSelection; },
      async ready() {
        if (!current) return;
        // Host readiness must not wait for Teleport arrival: a target that never
        // arrives has to keep its broker attachment alive for safe retirement.
        current.ready = true;
        completeAttempt(current);
      },
      exited(reason) {
        if (!moving) return false;
        failAttempt(new Error(reason ?? "The target Pi exited during the move."), current);
        return true;
      },
    });
    await Promise.all([hosting, ...(current ? [current.handshake] : [])]);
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
      const target = { ...await planAt(plan, record.target), entry: findPiEntry(process.env), node: findNode(process.env) };
      await saveRecovery(target);
      if (timeoutError) throw timeoutError;
      const current = teleportAttempt(path, record, "target");
      attempt = current;
      launch = start(target, current);
      await Promise.race([launch, failed]);
      if (timeoutError) throw timeoutError;
      moving = false;
    } catch (error) {
      if (error instanceof UnsafeTeleportRetirement) { host.unsafe(plan); return; }
      try {
        if (launch && !stop && !(error instanceof SafeTeleportStartFailure)) {
          throw new Error("The target process has not reached a safe stop boundary.");
        }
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
        const source = { ...await planAt(plan, failed.source), ...plan.teleportSourceLaunch };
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
        host.unsafe(plan);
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

