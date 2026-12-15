import { randomUUID } from "node:crypto";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { TextDecoder } from "node:util";
import { attachRpcPane, type AttachedPane } from "../scripts/serve-herdr-rpc-preview.ts";
import { ASK_BRIDGE_SOCKET_ENV } from "./ask-bridge-hub.ts";
import { RPC_PANE_BROKER_PROTOCOL_VERSION, type SharedPaneBrokerMessage, type SharedPaneFence,
  type SharedPaneRegister, type SharedPaneStubMessage } from "./rpc-pane-broker-contract.ts";
import type { RpcHistoryIndexPool } from "./rpc-history-index.ts";
import { RpcPaneProcess } from "./rpc-pane-process.ts";
import { BRIDGE_SOCKET_ENV } from "./terminal-bridge-hub.ts";
import { HISTORY_STATUS, parseHistoryHead } from "./rpc-history-head.ts";

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: Error): void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  // Some startup gates may be rejected before the controller reaches them.
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

async function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort)).catch(() => {});
  });
}

type ControlRequest = { resolve(): void; reject(error: Error): void };
type Mutation = { wireId: string; localId: string; command: string; response?: string };
type Options = {
  registration: SharedPaneRegister;
  fence: SharedPaneFence;
  /** A private directory owned by this broker generation, never the stub directory. */
  directory: string;
  historyIndexPool: RpcHistoryIndexPool;
  send(message: SharedPaneBrokerMessage, raw?: string): Promise<void>;
  onError(error: Error): void;
};

/** Adapts one authenticated, initially attached pane to the existing controller.
 * The service must feed decoded fenced frames in order while start runs and close on transport loss. */
export class SharedBrokerController {
  private readonly options: Options;
  private readonly port: MessagePort;
  private readonly processPort: MessagePort;
  private readonly process: RpcPaneProcess;
  private readonly inputReady = deferred<void>();
  private readonly verifiedSession = deferred<void>();
  private readonly snapshotReady = deferred<void>();
  private readonly controls = new Map<string, ControlRequest>();
  private readonly mutations = new Map<string, Mutation>();
  private readonly byPiId = new Map<string, Mutation>();
  private drain?: Deferred<void>;
  private controllerClose?: () => Promise<void>;
  private currentSelection?: () => Promise<{ model: string; thinking: string }>;
  private closePromise?: Promise<void>;
  private started = false;
  private closed = false;
  private reading = false;
  private lastSequence = 0;
  private pendingAck?: number;
  private sendingAck = false;
  private nextMutation = 0;
  private uiRevision?: number;
  private uiSnapshotRevision?: number;
  private uiBarrier = false;
  private bridgeTargets?: { terminal: string; ask: string; process?: string };
  private dialogHandlers?: { upsert(packet: Record<string, unknown>): boolean; remove(id: string): void };
  private readonly dialogsReady = deferred<void>();
  private readonly pendingDialogs = new Map<string, Record<string, unknown>>();
  private pinnedHeadSequence?: number;
  private pinnedHeadRaw?: string;

  constructor(options: Options) {
    const r = options.registration;
    if (r.attachment === "initial") {
      if (r.stream.sequence !== 0 || r.turnStart || !r.controller.initialBoundary) throw new Error("Shared controller requires a complete initial attachment");
    } else {
      if (!r.bridgeState || r.turnStart && (r.turnStart.epoch !== r.stream.epoch || r.turnStart.sequence < 1)) {
        throw new Error("Shared controller requires a complete recovery state");
      }
      this.lastSequence = r.turnStart ? Math.min(r.stream.sequence, r.turnStart.sequence - 1) : r.stream.sequence;
    }
    if (options.fence.paneId !== options.registration.paneId) throw new Error("Invalid controller fence");
    this.options = options;
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.processPort = port2;
    this.process = RpcPaneProcess.attach(port2, { protocolVersion: RPC_PANE_BROKER_PROTOCOL_VERSION,
      childId: options.registration.childId, pid: options.registration.childPid });
    // Detach can reject a queued write before attachRpcPane installs its listener.
    this.process.stdin.on("error", () => {});
    this.port.on("message", this.receivePort);
  }

  /** Resolves when the controller has passed startup and Core has confirmed its route. */
  async start(): Promise<void> {
    if (this.started || this.closed) throw new Error("Shared controller already started or closed");
    this.started = true;
    const { registration: r, directory, historyIndexPool } = this.options;
    const pane: AttachedPane = {
      directory, cwd: r.controller.cwd, agentDir: r.controller.agentDir, historyIndexPool,
      ownerPid: r.rootPid, attachment: r.attachment, headless: r.headless,
      ...(r.attachment === "reattach" ? { recovery: {
        bridges: r.bridgeState!,
        waitForReplay: (signal: AbortSignal) => waitFor(this.snapshotReady.promise, signal),
        registerDialogs: (handlers: { upsert(packet: Record<string, unknown>): boolean; remove(id: string): void }) => {
          this.dialogHandlers = handlers;
          if (this.uiBarrier) this.restoreDialogs();
          this.dialogsReady.resolve();
        },
      } } : {}),
      identity: { sessionId: r.sessionId, sessionFile: r.sessionFile, leafId: r.controller.leafId,
        model: r.controller.model, thinking: r.controller.thinking, terminal: r.controller.terminal },
      sessionBoundary: r.controller.initialBoundary ?? undefined, piVersion: r.controller.piVersion,
      verboseStartup: r.controller.verboseStartup, holdWritesUntilReady: r.controller.holdWritesUntilReady,
      bridgeTokens: r.controller.bridgeTokens,
      connect: async env => {
        if (this.closed) throw new Error("Shared controller closed");
        const terminal = env[BRIDGE_SOCKET_ENV], ask = env[ASK_BRIDGE_SOCKET_ENV], process = env.PI_STEREO_PROCESS_SOCKET;
        if (!terminal || !ask || (r.headless && !process)) throw new Error("Shared controller bridge targets unavailable");
        this.bridgeTargets = { terminal, ask, ...(process ? { process } : {}) };
        return this.process;
      },
      registerClose: close => {
        this.controllerClose = close;
        if (this.closed) void close();
      },
      relocation: (_stop, selection) => { this.currentSelection = selection; },
      start: async (socket, pid, signal) => {
        if (pid !== r.childPid || !this.bridgeTargets) throw new Error("Shared controller child changed");
        await waitFor(this.verifiedSession.promise, signal);
        await this.request({ type: "controller-start", requestId: randomUUID(), ...this.options.fence,
          socket, bridgeTargets: this.bridgeTargets }, signal);
      },
      ready: async signal => {
        await waitFor(this.snapshotReady.promise, signal);
        if (r.attachment === "reattach") {
          await waitFor(this.dialogsReady.promise, signal);
          await this.options.send({ type: "reattached", ...this.options.fence,
            position: { epoch: r.stream.epoch, sequence: this.lastSequence }, uiRevision: this.uiRevision! });
        }
        await this.request({ type: "controller-ready", requestId: randomUUID(), ...this.options.fence }, signal);
      },
      startupPhase: (phase, label, writer) => this.notify({ type: "controller-startup-phase", ...this.options.fence, phase, label, writer }),
      startupProgress: (phase, value) => this.notify({ type: "controller-startup-progress", ...this.options.fence, phase, value }),
      status: state => this.notify({ type: "controller-status", ...this.options.fence, state }),
      stop: async (mode, selection, deadline, attempt) => this.request({ type: "controller-stop", ...this.options.fence,
        requestId: randomUUID(), mode, model: selection.model, thinking: selection.thinking,
        deadline: Date.now() + Math.max(0, deadline - performance.now()),
        ...(attempt === undefined ? {} : { attempt }) }),
      exit: reason => this.notify({ type: "controller-exit", ...this.options.fence, ...(reason === undefined ? {} : { reason }) }),
    };
    try {
      if (r.attachment === "reattach") await this.options.send({ type: "replay", ...this.options.fence,
        after: { epoch: r.stream.epoch, sequence: this.lastSequence } });
      await attachRpcPane(pane);
    }
    catch (error) { await this.close(); throw error; }
  }

  /** Read selection from the live Pi, validating its session through the controller. */
  async selection(): Promise<{ model: string; thinking: string }> {
    if (this.closed || !this.currentSelection) throw new Error("Shared controller is not ready to report selection");
    const result = await this.currentSelection();
    if (this.closed) throw new Error("Shared controller closed during selection");
    return result;
  }

  /** Consumes one validated frame. At most one receive may be in flight. */
  async receive(message: SharedPaneStubMessage, raw?: string): Promise<void> {
    if (this.closed || this.reading) throw new Error("Shared controller cannot receive this frame");
    if (message.type === "register" || message.paneId !== this.options.fence.paneId ||
        message.brokerGeneration !== this.options.fence.brokerGeneration) throw new Error("Shared controller fence changed");
    this.reading = true;
    try {
      switch (message.type) {
        case "history-head": {
          if (this.options.registration.attachment !== "reattach" || this.pinnedHeadSequence !== undefined ||
              message.epoch !== this.options.registration.stream.epoch || this.lastSequence !== (this.options.registration.turnStart
                ? Math.min(this.options.registration.stream.sequence, this.options.registration.turnStart.sequence - 1)
                : this.options.registration.stream.sequence)) throw new Error("Invalid pinned history head");
          const packet = JSON.parse(raw!) as Record<string, unknown>;
          const head = typeof packet.statusText === "string" ? parseHistoryHead(packet.statusText) : null;
          if (packet.type !== "extension_ui_request" || packet.method !== "setStatus" || packet.statusKey !== HISTORY_STATUS ||
              !head || head.sessionId !== this.options.registration.sessionId || !head.boundary) throw new Error("Invalid pinned history head");
          this.pinnedHeadSequence = message.sequence;
          this.pinnedHeadRaw = raw!;
          await this.inputReady.promise;
          await this.output(raw!);
          return;
        }
        case "record":
          if (this.options.registration.attachment === "reattach" && this.pinnedHeadSequence === undefined) throw new Error("Missing pinned history head");
          await this.record(message, raw!); return;
        case "mutation-result": await this.mutationResult(message, raw); return;
        case "controller-result": {
          const pending = this.controls.get(message.requestId);
          if (!pending) throw new Error("Unknown shared controller request");
          this.controls.delete(message.requestId);
          if (message.outcome === "ok") pending.resolve();
          else pending.reject(new Error(message.reason));
          return;
        }
        case "pending-ui-upsert": {
          this.uiChange(message.revision, true);
          if (this.options.registration.attachment === "reattach") {
            const packet = JSON.parse(raw!) as Record<string, unknown>;
            if (packet.type !== "extension_ui_request" || packet.id !== message.requestId ||
                !["select", "confirm", "input", "editor"].includes(String(packet.method))) throw new Error("Invalid pending dialog");
            if (!this.uiBarrier && this.pendingDialogs.has(message.requestId)) throw new Error("Duplicate pending dialog");
            this.pendingDialogs.set(message.requestId, packet);
            if (this.uiBarrier && this.dialogHandlers && !this.dialogHandlers.upsert(packet)) throw new Error("Could not restore pending dialog");
          }
          return;
        }
        case "pending-ui-remove":
          this.uiChange(message.revision, false);
          if (this.options.registration.attachment === "reattach") {
            if (!this.pendingDialogs.delete(message.requestId)) throw new Error("Unknown pending dialog");
            this.dialogHandlers?.remove(message.requestId);
          }
          return;
        case "pending-ui-barrier":
          if (this.uiBarrier || message.position.epoch !== this.options.registration.stream.epoch ||
              message.position.sequence !== this.lastSequence ||
              (this.uiSnapshotRevision !== undefined && this.uiSnapshotRevision !== message.revision)) {
            throw new Error("Invalid shared UI snapshot barrier");
          }
          if (message.position.sequence < this.options.registration.stream.sequence ||
              this.options.registration.attachment === "reattach" && (this.pinnedHeadSequence === undefined || this.pinnedHeadSequence > message.position.sequence)) {
            throw new Error("UI barrier precedes recovered state");
          }
          this.uiBarrier = true;
          this.uiRevision = message.revision;
          if (this.options.registration.attachment === "reattach" && this.dialogHandlers) this.restoreDialogs();
          this.snapshotReady.resolve();
          return;
        case "gap": throw new Error("Shared pane stream has a gap");
        case "pane-close":
        case "controller-close": await this.close(); return;
      }
    } finally { this.reading = false; }
  }

  private restoreDialogs(): void {
    for (const packet of this.pendingDialogs.values()) {
      if (!this.dialogHandlers?.upsert(packet)) throw new Error("Could not restore pending dialog");
    }
  }

  private uiChange(revision: number, upsert: boolean): void {
    if (!this.uiBarrier) {
      if (!upsert || (this.uiSnapshotRevision !== undefined && revision !== this.uiSnapshotRevision)) {
        throw new Error("Invalid shared UI snapshot");
      }
      this.uiSnapshotRevision = revision;
    } else {
      if (revision !== this.uiRevision! + 1) throw new Error("Shared UI revision has a gap");
      this.uiRevision = revision;
    }
  }

  private async record(message: Extract<SharedPaneStubMessage, { type: "record" }>, raw: string): Promise<void> {
    if (message.epoch !== this.options.registration.stream.epoch || message.sequence !== this.lastSequence + 1) {
      throw new Error("Shared pane stream is out of order");
    }
    await this.inputReady.promise;
    if (this.closed) throw new Error("Shared controller closed");
    if (message.sequence === this.pinnedHeadSequence && raw !== this.pinnedHeadRaw) throw new Error("Pinned history head changed in replay");
    const packet = JSON.parse(raw) as Record<string, unknown>;
    let output = raw;
    if (packet.type === "response" && typeof packet.id === "string") {
      const mutation = this.byPiId.get(packet.id);
      if (mutation) {
        if (mutation.response !== undefined || packet.command !== mutation.command) throw new Error("Invalid Pi mutation response");
        mutation.response = raw;
        if (mutation.command === "get_state") {
          const data = packet.data as Record<string, unknown> | null;
          if (packet.success !== true || !data || data.sessionId !== this.options.registration.sessionId ||
              data.sessionFile !== this.options.registration.sessionFile) {
            throw new Error("Pi session identity changed");
          }
          this.verifiedSession.resolve();
        }
        output = JSON.stringify({ ...packet, id: mutation.localId });
      }
    }
    const recovering = this.options.registration.attachment === "reattach";
    const replayDialog = recovering && packet.type === "extension_ui_request" &&
      ["select", "confirm", "input", "editor"].includes(String(packet.method));
    // The pinned status represents a later stream position than these replayed
    // checkpoints. Deliver it again at its original position to capture the
    // provisional-history cutoff, but never let an older checkpoint replace it.
    const olderHead = recovering && message.sequence < this.pinnedHeadSequence! && packet.type === "extension_ui_request" &&
      packet.method === "setStatus" && packet.statusKey === HISTORY_STATUS;
    if (!replayDialog && !olderHead) await this.output(output);
    this.lastSequence = message.sequence;
    if (message.sequence > this.options.registration.stream.sequence) {
      this.acknowledge(message.sequence);
    }
  }

  /** Acks are cumulative. Keep one write in flight and only the latest pending position,
   * so socket backpressure cannot stop us reading the frames the stub is publishing. */
  private acknowledge(sequence: number): void {
    this.pendingAck = sequence;
    if (this.sendingAck) return;
    this.sendingAck = true;
    void (async () => {
      try {
        while (!this.closed && this.pendingAck !== undefined) {
          const next = this.pendingAck;
          this.pendingAck = undefined;
          await this.options.send({ type: "ack", ...this.options.fence,
            epoch: this.options.registration.stream.epoch, sequence: next });
        }
      } finally { this.sendingAck = false; }
    })().catch(error => this.fail(error));
  }

  private async output(raw: string): Promise<void> {
    this.drain = deferred<void>();
    this.port.postMessage({ type: "pi-output", childId: this.options.registration.childId, chunk: Buffer.from(raw + "\n") });
    await this.drain.promise;
    this.drain = undefined;
  }

  private async mutationResult(message: Extract<SharedPaneStubMessage, { type: "mutation-result" }>, raw?: string): Promise<void> {
    const mutation = this.mutations.get(message.requestId);
    if (!mutation) throw new Error("Unknown shared mutation result");
    this.mutations.delete(message.requestId);
    const piId = [...this.byPiId].find(([, value]) => value === mutation)?.[0];
    if (piId) this.byPiId.delete(piId);
    if (message.outcome === "completed") {
      if (!mutation.response || mutation.response !== raw) throw new Error("Shared mutation result does not match the Pi stream");
    } else if (message.outcome === "rejected") {
      await this.output(JSON.stringify({ type: "response", id: mutation.localId, command: mutation.command,
        success: false, error: message.reason }));
    } else {
      throw new Error("Pi mutation outcome is unknown");
    }
  }

  private receivePort = (message: { type?: string; childId?: string; chunk?: Uint8Array }): void => {
    if (this.closed || message.childId !== this.options.registration.childId) return;
    if (message.type === "pi-drained") { this.drain?.resolve(); return; }
    if (message.type !== "pi-input" || !(message.chunk instanceof Uint8Array)) return;
    this.inputReady.resolve();
    void this.input(message.chunk).catch(error => this.fail(error));
  };

  private async input(chunk: Uint8Array): Promise<void> {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(chunk);
    if (!text.endsWith("\n") || text.slice(0, -1).includes("\n")) throw new Error("Invalid controller input frame");
    const raw = text.slice(0, -1);
    const packet: unknown = JSON.parse(raw);
    if (!packet || typeof packet !== "object" || Array.isArray(packet)) throw new Error("Invalid controller input");
    const input = packet as Record<string, unknown>;
    if (typeof input.id !== "string" || !input.id || typeof input.type !== "string") throw new Error("Invalid controller input identity");
    if (input.type === "extension_ui_response") {
      await this.options.send({ type: "pending-ui-response", ...this.options.fence,
        requestId: input.id, byteLength: Buffer.byteLength(raw) }, raw);
      this.port.postMessage({ type: "pi-written", childId: this.options.registration.childId });
      return;
    }
    const piId = `${this.options.fence.brokerGeneration}:${++this.nextMutation}`;
    const wireId = piId;
    const mutation: Mutation = { wireId, localId: input.id, command: input.type };
    this.mutations.set(wireId, mutation);
    this.byPiId.set(piId, mutation);
    const outgoing = JSON.stringify({ ...input, id: piId });
    await this.options.send({ type: "mutation", ...this.options.fence, requestId: wireId,
      byteLength: Buffer.byteLength(outgoing) }, outgoing);
    // The local writable must not wait for the command response: Pi can request UI
    // input while that response is outstanding. A rejection is delivered as an RPC error.
    this.port.postMessage({ type: "pi-written", childId: this.options.registration.childId });
  }

  private async request(message: Extract<SharedPaneBrokerMessage, { type: "controller-start" | "controller-ready" | "controller-stop" }>, signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new Error("Shared controller closed");
    signal?.throwIfAborted();
    const result = deferred<void>();
    this.controls.set(message.requestId, result);
    try { await this.options.send(message); }
    catch (error) { this.controls.delete(message.requestId); throw error; }
    try { await waitFor(result.promise, signal); }
    finally { this.controls.delete(message.requestId); }
  }

  private notify(message: SharedPaneBrokerMessage): void {
    if (!this.closed) void this.options.send(message).catch(error => this.fail(error));
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    const failure = error instanceof Error ? error : new Error("Shared controller failed");
    this.options.onError(failure);
    void this.close();
  }

  /** Detach the controller and reject outstanding work without touching the Pi. */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const error = new Error("Shared controller disconnected");
    this.inputReady.reject(error);
    this.verifiedSession.reject(error);
    this.snapshotReady.reject(error);
    this.dialogsReady.reject(error);
    this.drain?.reject(error);
    for (const pending of this.controls.values()) pending.reject(error);
    this.controls.clear();
    this.mutations.clear();
    this.byPiId.clear();
    this.process.detach();
    this.port.close();
    this.processPort.close();
    this.closePromise = (async () => { await this.controllerClose?.(); })();
    return this.closePromise;
  }
}
