import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";

/** Environment variables the ask extension (pi-agent-ask `gui-bridge.ts`) reads; keep in sync. */
export const ASK_BRIDGE_SOCKET_ENV = "PI_AGENT_ASK_BRIDGE";
export const ASK_BRIDGE_TOKEN_ENV = "PI_AGENT_ASK_BRIDGE_TOKEN";

export const ASK_HUB_LIMITS = {
  /** Largest record from the extension, in UTF-16 code units, excluding LF. */
  maxRecord: 256 * 1024,
  /** The extension has this long after connecting to introduce itself. */
  helloMs: 2000,
  /** A request the extension has not answered by now has an unknown outcome. */
  requestMs: 10_000,
  /** A view whose socket queues more than this loses intermediate records until it drains. */
  maxViewQueue: 256 * 1024,
  maxPending: 32,
} as const;

type Fields = Record<string, unknown>;
type Pending = { resolve: (value: unknown) => void; timer: ReturnType<typeof setTimeout> };

/** What a view receives; the extension's records pass through with the same shape. */
export type AskHubEvent =
  | { type: "ask.state"; connected: boolean }
  | { type: "ask.owner"; flowId: string; owned: boolean; claimed: boolean }
  | { type: "ask.snapshot"; epoch: string; seq: number; session: string | null; aside: boolean; flows: unknown[] }
  | { type: "ask.flow"; epoch: string; seq: number; flow: { flowId: string } & Fields }
  | { type: "ask.closed"; epoch: string; seq: number; flowId: string; outcome: string; opId?: string };

/** The queue action names no flow; the staged-image calls name the flow holding the image. */
const OPERATIONS = ["claim", "state", "draft", "submit", "cancel", "context", "queue", "image", "image-read", "image-drop", "image-paste"] as const;
const FLOW_MUTATIONS = new Set(["draft", "submit", "cancel", "image", "image-drop", "image-paste"]);
/** Only these fields travel from a view to the extension. */
const REQUEST_FIELDS = ["flowId", "opId", "baseRevision", "draft", "response", "comment", "questionId", "offset", "limit",
  "action", "imageId", "mimeType", "index", "count", "data"] as const;

/**
 * The broker's end of the private ask channel (LPT-2296). It mirrors the terminal hub: the broker
 * owns the listener, the extension dials out, the endpoint travels in Pi's environment. The hub
 * keeps the latest picture so a late or resynchronizing view gets a snapshot, and it never
 * retries a request: a request whose outcome is unknown says so, and the view asks `state`.
 */
export class AskBridgeHub {
  private readonly server: Server;
  private readonly connections = new Set<Socket>();
  private plugin: Socket | undefined;
  private epoch = "";
  private seq = 0;
  private session: string | null = null;
  private aside = false;
  private waitId: string | undefined;
  private readonly flows = new Map<string, { flowId: string } & Fields>();
  private readonly pending = new Map<string, Pending>();
  private readonly owners = new Map<string, Socket>();
  private readonly views = new Map<Socket, { stale: boolean }>();
  private nextRequest = 0;
  readonly token: string;
  readonly path: string;

  private readonly onWaitChanged?: () => void;
  private readonly onClosed?: () => void;

  private constructor(path: string, onWaitChanged?: () => void, onClosed?: () => void, token?: string) {
    this.path = path;
    this.token = token ?? randomBytes(16).toString("hex");
    this.onWaitChanged = onWaitChanged;
    this.onClosed = onClosed;
    this.server = createServer(socket => {
      this.connections.add(socket);
      socket.once("close", () => this.connections.delete(socket));
      this.accept(socket);
    });
  }

  /** Listen inside `directory`, which the caller created with mode 0700. */
  static async listen(directory: string, onWaitChanged?: () => void, onClosed?: () => void,
    onError?: (error: Error) => void, token?: string): Promise<AskBridgeHub> {
    if (token !== undefined && !token) throw new Error("Invalid ask bridge token");
    const hub = new AskBridgeHub(join(directory, "a"), onWaitChanged, onClosed, token);
    await new Promise<void>((resolve, reject) => {
      let listening = false;
      hub.server.on("error", error => {
        if (!listening) reject(error);
        else if (onError) onError(error);
        else { console.error("Ask bridge server failed:", error); hub.close(); }
      });
      hub.server.listen(hub.path, () => { listening = true; resolve(); });
    });
    // The directory is 0700 already; the socket itself must not be group or world accessible either.
    try { chmodSync(hub.path, 0o600); } catch { /* A platform without socket modes relies on the directory. */ }
    return hub;
  }

  /** Environment for the Pi child. */
  env(): Record<string, string> {
    return { [ASK_BRIDGE_SOCKET_ENV]: this.path, [ASK_BRIDGE_TOKEN_ENV]: this.token };
  }

  get connected(): boolean { return this.plugin !== undefined; }
  snapshotReady(session: string): boolean { return this.connected && this.epoch !== "" && (this.session === null || this.session === session); }

  /** A form or pending operation must survive a broker replacement. */
  get hasWork(): boolean { return this.flows.size > 0 || this.pending.size > 0 || !!this.waitId; }

  /** Present only while a connected extension has an explicit answer wait. */
  get answerWaitId(): string | undefined { return this.waitId; }

  private setWait(waitId: string | undefined): void {
    if (this.waitId === waitId) return;
    this.waitId = waitId;
    this.onWaitChanged?.();
  }

  /** Drop the extension's connection; it dials again by itself. */
  disconnectPlugin(): void { this.plugin?.destroy(); }

  close(): Promise<void> {
    const closed = new Promise<void>(resolve => this.server.close(() => resolve()));
    for (const socket of this.connections) socket.destroy();
    this.views.clear();
    this.owners.clear();
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.resolve(unknownOutcome("The ask channel closed")); }
    this.pending.clear();
    return closed;
  }

  // Extension side ------------------------------------------------------------------------

  private accept(socket: Socket): void {
    let pending = "";
    let greeted = false;
    const timer = setTimeout(() => { if (!greeted) socket.destroy(); }, ASK_HUB_LIMITS.helloMs);
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.on("data", (text: string) => {
      pending += text;
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        let record: Record<string, unknown>;
        try { record = JSON.parse(line); } catch { socket.destroy(); return; }
        if (!record || typeof record !== "object") { socket.destroy(); return; }
        if (!greeted) {
          if (record.type !== "hello" || record.v !== 1 || !this.validToken(record.token)) { socket.destroy(); return; }
          greeted = true;
          clearTimeout(timer);
          this.attach(socket);
        } else if (!this.receive(socket, record)) { socket.destroy(); return; }
      }
      if (pending.length > ASK_HUB_LIMITS.maxRecord) socket.destroy();
    });
    socket.on("close", () => {
      clearTimeout(timer);
      if (this.plugin === socket) this.detach();
    });
  }

  private validToken(value: unknown): boolean {
    if (typeof value !== "string") return false;
    const given = Buffer.from(value);
    const expected = Buffer.from(this.token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private attach(socket: Socket): void {
    // A reconnect replaces the earlier connection, e.g. after Pi reloaded its extensions.
    const previous = this.plugin;
    this.plugin = socket;
    previous?.destroy();
    this.owners.clear();
    this.flows.clear();
    this.aside = false;
    this.epoch = "";
    this.setWait(undefined);
    this.broadcast({ type: "ask.state", connected: true });
  }

  private detach(): void {
    this.plugin = undefined;
    for (const [id, item] of this.pending) { clearTimeout(item.timer); item.resolve(unknownOutcome("The ask channel was lost")); this.pending.delete(id); }
    this.owners.clear();
    this.flows.clear();
    this.aside = false;
    this.epoch = "";
    this.setWait(undefined);
    this.broadcast({ type: "ask.state", connected: false });
  }

  /** False means a protocol violation; the connection is dropped and the extension dials again. */
  private receive(socket: Socket, record: Record<string, unknown>): boolean {
    if (socket !== this.plugin) return true;
    const { type } = record;
    if (type === "snapshot") {
      if (typeof record.epoch !== "string" || record.seq !== 0 || !Array.isArray(record.flows)) return false;
      this.epoch = record.epoch;
      this.seq = 0;
      this.session = typeof record.session === "string" ? record.session : null;
      this.aside = record.aside === true;
      this.setWait(typeof record.waitId === "string" && record.waitId ? record.waitId : undefined);
      this.owners.clear();
      this.flows.clear();
      for (const flow of record.flows as Array<{ flowId?: unknown }>) {
        if (typeof flow?.flowId !== "string") return false;
        this.flows.set(flow.flowId, flow as { flowId: string });
      }
      this.broadcast({ type: "ask.snapshot", epoch: this.epoch, seq: 0, session: this.session, aside: this.aside, flows: [...this.flows.values()] });
      for (const flowId of this.flows.keys()) this.broadcastOwner(flowId);
    } else if (type === "flow" || type === "closed") {
      if (record.epoch !== this.epoch || record.seq !== this.seq + 1) return false;
      this.seq = record.seq as number;
      if (type === "flow") {
        const flow = record.flow as { flowId?: unknown };
        if (typeof flow?.flowId !== "string") return false;
        this.flows.set(flow.flowId, flow as { flowId: string });
        this.broadcast({ type: "ask.flow", epoch: this.epoch, seq: this.seq, flow: flow as { flowId: string } });
      } else {
        const flowId = String(record.flowId);
        this.flows.delete(flowId);
        this.owners.delete(flowId);
        this.broadcast({ type: "ask.closed", epoch: this.epoch, seq: this.seq, flowId, outcome: String(record.outcome),
          ...(typeof record.opId === "string" ? { opId: record.opId } : {}) });
        this.onClosed?.();
      }
    } else if (typeof record.requestId === "string") {
      const item = this.pending.get(record.requestId);
      if (item) {
        clearTimeout(item.timer);
        this.pending.delete(record.requestId);
        item.resolve(record.ok === true ? record.result ?? {} : { error: record.error });
      }
    } else return false;
    return true;
  }

  // View side -----------------------------------------------------------------------------

  /** Register a view socket; it gets the current state and then every change. */
  subscribe(view: Socket): void {
    if (this.views.has(view)) {
      // Subscribing again is how a view that saw a gap asks for a fresh picture.
      this.sendTo(view, { type: "ask.state", connected: this.connected }, true);
      this.sendSnapshot(view);
      return;
    }
    this.views.set(view, { stale: false });
    view.once("close", () => this.drop(view));
    this.sendTo(view, { type: "ask.state", connected: this.connected });
    this.sendSnapshot(view);
  }

  drop(view: Socket): void {
    this.views.delete(view);
    for (const [flowId, owner] of this.owners) {
      if (owner === view) { this.owners.delete(flowId); this.broadcastOwner(flowId); }
    }
  }

  private sendSnapshot(view: Socket): void {
    if (!this.epoch) return;
    this.sendTo(view, { type: "ask.snapshot", epoch: this.epoch, seq: this.seq, session: this.session, aside: this.aside, flows: [...this.flows.values()] }, true);
    for (const flowId of this.flows.keys()) this.sendOwner(view, flowId, true);
  }

  private sendOwner(view: Socket, flowId: string, force = false): void {
    const owner = this.owners.get(flowId);
    this.sendTo(view, { type: "ask.owner", flowId, owned: owner === view, claimed: owner !== undefined }, force);
  }

  private broadcastOwner(flowId: string): void {
    for (const view of this.views.keys()) this.sendOwner(view, flowId);
  }

  private broadcast(event: AskHubEvent): void { for (const view of this.views.keys()) this.sendTo(view, event); }

  /** A saturated view loses intermediate records and gets a fresh snapshot once it drains. */
  private sendTo(view: Socket, event: AskHubEvent, force = false): void {
    const state = this.views.get(view);
    if (!state || view.destroyed) return;
    if (!force && state.stale) return;
    if (!force && view.writableLength > ASK_HUB_LIMITS.maxViewQueue) {
      state.stale = true;
      view.once("drain", () => { state.stale = false; this.sendSnapshot(view); });
      return;
    }
    // `at` is this host's clock, as in the terminal channel.
    view.write(JSON.stringify({ v: 1, at: Date.now(), ...event }) + "\n");
  }

  /**
   * Forward one view request. Never retried: `not-connected` means nothing was sent (safe to try
   * again); `unknown-outcome` means it was sent and the answer was lost, so the view asks `state`.
   */
  async request(view: Socket, call: string, fields: Fields): Promise<unknown> {
    if (!this.views.has(view)) return { error: { code: "failed", message: "Subscribe first" } };
    if (!(OPERATIONS as readonly string[]).includes(call)) return { error: { code: "bad-request", message: "Unknown operation" } };
    if (call === "queue" && fields.action !== "aside" && fields.action !== "resume") {
      return { error: { code: "bad-request", message: "Unknown queue action" } };
    }
    if (call !== "queue" && typeof fields.flowId !== "string") return { error: { code: "bad-request", message: "Missing flow id" } };
    if (call === "claim" || FLOW_MUTATIONS.has(call)) {
      if (!this.plugin || !this.epoch) return { error: { code: "not-connected", message: "The ask channel is not ready" } };
      const flowId = fields.flowId as string;
      if (!this.flows.has(flowId)) return { error: { code: "closed", message: "The flow is closed" } };
      if (call === "claim") {
        if (fields.ifUnclaimed === true && this.owners.has(flowId) && this.owners.get(flowId) !== view) {
          return { error: { code: "not-owner", message: "Another view owns this form" } };
        }
        this.owners.set(flowId, view);
        this.broadcastOwner(flowId);
        return { owned: true };
      }
      if (this.owners.get(flowId) !== view) return { error: { code: "not-owner", message: "Another view owns this form" } };
    }
    return this.forward(call, pick(fields));
  }

  /** Internal: call only after Pi acknowledged a composer message queued during this exact wait. */
  async deferAnswerWait(waitId: string): Promise<unknown> {
    if (!this.plugin) return unknownOutcome("The ask channel was lost");
    if (waitId !== this.waitId) return {};
    return this.forward("queue", { action: "user-message", waitId });
  }

  private async forward(call: string, fields: Fields): Promise<unknown> {
    const plugin = this.plugin;
    if (!plugin) return { error: { code: "not-connected", message: "The ask channel is not connected" } };
    if (this.pending.size >= ASK_HUB_LIMITS.maxPending) return { error: { code: "busy", message: "Too many requests" } };
    const requestId = `${++this.nextRequest}`;
    return new Promise<unknown>(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve(unknownOutcome("The extension did not answer in time"));
      }, ASK_HUB_LIMITS.requestMs);
      this.pending.set(requestId, { resolve, timer });
      plugin.write(JSON.stringify({ v: 1, requestId, op: call, ...fields }) + "\n");
    });
  }
}

function unknownOutcome(message: string): { error: { code: string; message: string } } {
  return { error: { code: "unknown-outcome", message } };
}

function pick(fields: Fields): Fields {
  const out: Fields = {};
  for (const key of REQUEST_FIELDS) if (fields[key] !== undefined) out[key] = fields[key];
  return out;
}
