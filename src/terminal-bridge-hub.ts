import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";

/** Environment variables the terminal plugin of Pi Agent IDE reads; keep in sync with its protocol. */
export const BRIDGE_SOCKET_ENV = "PI_AGENT_IDE_TERMINAL_BRIDGE";
export const BRIDGE_TOKEN_ENV = "PI_AGENT_IDE_TERMINAL_BRIDGE_TOKEN";

export const HUB_LIMITS = {
  /** Largest record from the plugin, in UTF-16 code units, excluding LF. */
  maxRecord: 256 * 1024,
  /** The plugin has this long after connecting to introduce itself. */
  helloMs: 2000,
  requestMs: 10_000,
  stopMs: 15_000,
  /** A view whose socket queues more than this loses intermediate terminal records. */
  maxViewQueue: 256 * 1024,
  maxPending: 32,
} as const;

export type TerminalItem = {
  id: string; source: string; name?: string; shell: string; cwd: string; command: string; clipped?: true;
  background: boolean; status: string; startedAt: number; endedAt?: number; exitCode?: number; signal?: number;
  tail: string[]; size: number; origin?: { toolCallId: string; parentToolCallId: string };
};
type Fields = Record<string, unknown>;
type Pending = { resolve: (value: unknown) => void; timer: ReturnType<typeof setTimeout> };

/** What a view receives; the plugin's records pass through with the same shape. */
export type HubEvent =
  | { type: "terminal.state"; connected: boolean }
  | { type: "terminal.snapshot"; generation: string; seq: number; owner: string | null; items: TerminalItem[] }
  | { type: "terminal.changed"; generation: string; seq: number; item: TerminalItem }
  | { type: "terminal.removed"; generation: string; seq: number; id: string }
  | { type: "terminal.output"; id: string; from: number; to: number; text: string; gap?: true };

/**
 * The broker's end of the private terminal channel. The broker owns the listener, so Pi dials out
 * and never listens: no endpoint is discoverable through Pi's output, and the plugin removes the
 * endpoint variables from its environment so shells it starts cannot inherit them.
 */
export class TerminalBridgeHub {
  private readonly server: Server;
  private readonly connections = new Set<Socket>();
  private plugin: Socket | undefined;
  private generation = "";
  private seq = 0;
  private owner: string | null = null;
  private readonly items = new Map<string, TerminalItem>();
  private readonly pending = new Map<string, Pending>();
  private readonly views = new Map<Socket, { stale: boolean; watching: Set<string> }>();
  private readonly watchers = new Map<string, Set<Socket>>();
  private nextRequest = 0;
  readonly token: string;

  readonly path: string;

  private constructor(path: string, token?: string) {
    this.path = path;
    this.token = token ?? randomBytes(16).toString("hex");
    this.server = createServer(socket => {
      this.connections.add(socket);
      socket.once("close", () => this.connections.delete(socket));
      this.accept(socket);
    });
  }

  /** Listen inside `directory`, which the caller created with mode 0700. */
  static async listen(directory: string, onError?: (error: Error) => void, token?: string): Promise<TerminalBridgeHub> {
    if (token !== undefined && !token) throw new Error("Invalid terminal bridge token");
    const hub = new TerminalBridgeHub(join(directory, "t"), token);
    await new Promise<void>((resolve, reject) => {
      let listening = false;
      hub.server.on("error", error => {
        if (!listening) reject(error);
        else if (onError) onError(error);
        else { console.error("Terminal bridge server failed:", error); hub.close(); }
      });
      hub.server.listen(hub.path, () => { listening = true; resolve(); });
    });
    return hub;
  }

  /** Environment for the Pi child. */
  env(): Record<string, string> {
    return { [BRIDGE_SOCKET_ENV]: this.path, [BRIDGE_TOKEN_ENV]: this.token };
  }

  get connected(): boolean { return this.plugin !== undefined; }
  get snapshotReady(): boolean { return this.connected && this.generation !== ""; }

  /** The terminals the plugin has reported so far. */
  current(): TerminalItem[] { return [...this.items.values()]; }

  /** Drop the plugin's connection; it reconnects by itself. */
  disconnectPlugin(): void { this.plugin?.destroy(); }

  close(): Promise<void> {
    const closed = new Promise<void>(resolve => this.server.close(() => resolve()));
    for (const socket of this.connections) socket.destroy();
    for (const view of this.views.keys()) this.views.delete(view);
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.resolve({ error: { code: "failed", message: "The terminal channel closed" } }); }
    this.pending.clear();
    return closed;
  }

  // Plugin side ---------------------------------------------------------------------------

  private accept(socket: Socket): void {
    let pending = "";
    let greeted = false;
    const timer = setTimeout(() => { if (!greeted) socket.destroy(); }, HUB_LIMITS.helloMs);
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
      if (pending.length > HUB_LIMITS.maxRecord) socket.destroy();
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
    this.items.clear();
    this.generation = "";
    this.broadcast({ type: "terminal.state", connected: true });
  }

  private detach(): void {
    this.plugin = undefined;
    for (const [id, item] of this.pending) { clearTimeout(item.timer); item.resolve({ error: { code: "failed", message: "The terminal channel was lost" } }); this.pending.delete(id); }
    this.items.clear();
    this.generation = "";
    this.watchers.clear();
    for (const view of this.views.values()) view.watching.clear();
    this.broadcast({ type: "terminal.state", connected: false });
  }

  /** False means a protocol violation; the connection is dropped and the plugin reconnects. */
  private receive(socket: Socket, record: Record<string, unknown>): boolean {
    if (socket !== this.plugin) return true;
    const { type } = record;
    if (type === "snapshot") {
      if (typeof record.generation !== "string" || record.seq !== 0 || !Array.isArray(record.items)) return false;
      this.generation = record.generation;
      this.seq = 0;
      this.owner = typeof record.owner === "string" ? record.owner : null;
      this.items.clear();
      for (const item of record.items as TerminalItem[]) this.items.set(item.id, item);
      // Watches belong to the previous generation; views re-watch after a snapshot with a new one.
      this.broadcast({ type: "terminal.snapshot", generation: this.generation, seq: 0, owner: this.owner, items: [...this.items.values()] });
    } else if (type === "changed" || type === "removed") {
      if (record.generation !== this.generation || record.seq !== this.seq + 1) return false;
      this.seq = record.seq as number;
      if (type === "changed") {
        const item = record.item as TerminalItem;
        this.items.set(item.id, item);
        this.broadcast({ type: "terminal.changed", generation: this.generation, seq: this.seq, item });
      } else {
        const id = String(record.id);
        this.items.delete(id);
        this.watchers.delete(id);
        this.broadcast({ type: "terminal.removed", generation: this.generation, seq: this.seq, id });
      }
    } else if (type === "output") {
      if (record.generation !== this.generation || typeof record.id !== "string") return false;
      const event: HubEvent = { type: "terminal.output", id: record.id, from: record.from as number, to: record.to as number,
        text: String(record.text), ...(record.gap ? { gap: true as const } : {}) };
      for (const view of this.watchers.get(record.id) ?? []) this.sendTo(view, event);
    } else if (typeof record.requestId === "string") {
      const item = this.pending.get(record.requestId);
      if (item) {
        clearTimeout(item.timer);
        this.pending.delete(record.requestId);
        item.resolve(record.ok === true ? record.result ?? null : { error: record.error });
      }
    } else return false;
    return true;
  }

  // View side -----------------------------------------------------------------------------

  /** Register a view socket; it gets the current state and then every change. */
  subscribe(view: Socket): void {
    if (this.views.has(view)) {
      // Subscribing again is how a view that saw a gap asks for a fresh picture.
      this.sendTo(view, { type: "terminal.state", connected: this.connected }, true);
      this.sendSnapshot(view);
      return;
    }
    this.views.set(view, { stale: false, watching: new Set() });
    view.once("close", () => this.drop(view));
    this.sendTo(view, { type: "terminal.state", connected: this.connected });
    this.sendSnapshot(view);
  }

  drop(view: Socket): void {
    const state = this.views.get(view);
    this.views.delete(view);
    for (const id of state?.watching ?? []) this.unwatch(view, id);
  }

  private sendSnapshot(view: Socket): void {
    if (!this.generation) return;
    this.sendTo(view, { type: "terminal.snapshot", generation: this.generation, seq: this.seq, owner: this.owner, items: [...this.items.values()] }, true);
  }

  private broadcast(event: HubEvent): void { for (const view of this.views.keys()) this.sendTo(view, event); }

  /**
   * Send one record unless the view is saturated. A saturated view loses intermediate records and
   * gets a fresh snapshot once its queue has drained; its socket is never destroyed for this.
   */
  private sendTo(view: Socket, event: HubEvent, force = false): void {
    const state = this.views.get(view);
    if (!state || view.destroyed) return;
    if (!force && state.stale) return;
    if (!force && view.writableLength > HUB_LIMITS.maxViewQueue) {
      if (event.type === "terminal.output") return; // The client sees the offset jump and reads again.
      state.stale = true;
      view.once("drain", () => { state.stale = false; this.sendSnapshot(view); });
      return;
    }
    // `at` is this host's clock: the view corrects for any clock difference when it shows an item's elapsed time.
    view.write(JSON.stringify({ v: 1, at: Date.now(), ...event }) + "\n");
  }

  /** Forward one view request to the plugin. The reply is the plugin's result or `{ error }`. */
  async request(view: Socket, call: string, fields: Fields): Promise<unknown> {
    const plugin = this.plugin;
    if (!plugin) return { error: { code: "failed", message: "Terminal control is not available" } };
    if (!this.views.has(view)) return { error: { code: "failed", message: "Subscribe first" } };
    if (typeof fields.id !== "string") return { error: { code: "bad-request", message: "Missing terminal id" } };
    if (call === "watch") this.addWatcher(view, fields.id);
    if (call === "unwatch") { this.unwatch(view, fields.id); return {}; }
    if (!["read", "watch", "input", "key", "stop"].includes(call)) return { error: { code: "bad-request", message: "Unknown operation" } };
    if (this.pending.size >= HUB_LIMITS.maxPending) return { error: { code: "busy", message: "Too many requests" } };
    const requestId = `${++this.nextRequest}`;
    const answer = await new Promise<unknown>(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve({ error: { code: "failed", message: "The terminal did not answer" } });
      }, call === "stop" ? HUB_LIMITS.stopMs : HUB_LIMITS.requestMs);
      this.pending.set(requestId, { resolve, timer });
      const record = JSON.stringify({ v: 1, requestId, op: call, ...pick(fields) }) + "\n";
      plugin.write(record);
    });
    if (call === "watch" && (answer as { error?: unknown })?.error) this.unwatch(view, fields.id);
    return answer;
  }

  private addWatcher(view: Socket, id: string): void {
    const set = this.watchers.get(id) ?? new Set<Socket>();
    this.watchers.set(id, set);
    set.add(view);
    this.views.get(view)?.watching.add(id);
  }

  private unwatch(view: Socket, id: string): void {
    this.views.get(view)?.watching.delete(id);
    const set = this.watchers.get(id);
    set?.delete(view);
    if (set && set.size === 0) {
      this.watchers.delete(id);
      void this.request2("unwatch", id);
    }
  }

  private request2(op: string, id: string): void {
    this.plugin?.write(JSON.stringify({ v: 1, requestId: `h${++this.nextRequest}`, op, id }) + "\n");
  }
}

/** Only the fields the plugin defines pass through. */
function pick(fields: Fields): Fields {
  const out: Fields = {};
  for (const key of ["id", "before", "limit", "data", "key"]) if (fields[key] !== undefined) out[key] = fields[key];
  return out;
}
