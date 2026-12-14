import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { receiveLines } from "./rpc-jsonl.ts";

type Pending = { resolve(value: unknown): void; timer: ReturnType<typeof setTimeout> };

/** Broker-owned authenticated channel for Pi's process registry and mini-GUI actions. */
export class ProcessBridgeHub {
  private readonly server: Server;
  private readonly connections = new Set<Socket>();
  private plugin?: Socket;
  private snapshot?: unknown[];
  private readonly views = new Set<Socket>();
  private readonly pending = new Map<string, Pending>();
  private readonly actions = new Map<string, { resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  get connected(): boolean { return !!this.plugin && !this.plugin.destroyed; }
  get snapshotReady(): boolean { return this.connected && this.snapshot !== undefined; }
  get subscriberCount(): number { return this.views.size; }
  private serial = 0;
  private readonly token: string;
  private readonly path: string;
  private constructor(path: string, token?: string) {
    this.path = path;
    this.token = token ?? randomBytes(24).toString("hex");
    this.server = createServer(socket => {
      this.connections.add(socket);
      socket.once("close", () => this.connections.delete(socket));
      this.accept(socket);
    });
  }
  static async listen(directory: string, token?: string): Promise<ProcessBridgeHub> {
    if (token !== undefined && !token) throw new Error("Invalid process bridge token");
    const hub = new ProcessBridgeHub(join(directory, "p"), token);
    await new Promise<void>((resolve, reject) => { hub.server.once("error", reject); hub.server.listen(hub.path, resolve); });
    return hub;
  }
  env(): Record<string, string> { return { PI_STEREO_PROCESS_SOCKET: this.path, PI_STEREO_PROCESS_TOKEN: this.token }; }
  private write(socket: Socket, value: unknown): void {
    if (!socket.destroyed) {
      if (socket.writableLength > 1024 * 1024) { socket.destroy(); return; }
      socket.write(JSON.stringify(value) + "\n");
    }
  }
  private broadcast(value: unknown): void { for (const view of this.views) this.write(view, value); }
  private accept(socket: Socket): void {
    let greeted = false;
    const timer = setTimeout(() => socket.destroy(), 2000);
    socket.on("error", () => socket.destroy());
    receiveLines(socket, 1024 * 1024, line => {
      let record: Record<string, unknown>;
      try { record = JSON.parse(line); } catch { socket.destroy(); return; }
      if (!record || typeof record !== "object") { socket.destroy(); return; }
      if (!greeted) {
        const token = typeof record.token === "string" ? Buffer.from(record.token) : Buffer.alloc(0);
        const expected = Buffer.from(this.token);
        if (record.type !== "hello" || record.version !== 1 || token.length !== expected.length || !timingSafeEqual(token, expected)) { socket.destroy(); return; }
        greeted = true; clearTimeout(timer);
        const previous = this.plugin;
        if (previous) {
          this.failActions();
          for (const item of this.pending.values()) { clearTimeout(item.timer); item.resolve({ outcome: "failed", message: "Process control disconnected; the outcome is unknown." }); }
          this.pending.clear();
        }
        this.plugin = socket; this.snapshot = undefined; previous?.destroy();
        this.broadcast({ type: "processes.state", connected: true });
      } else if (socket === this.plugin && record.type === "snapshot" && Array.isArray(record.processes)) {
        this.snapshot = record.processes;
        this.broadcast({ type: "processes.snapshot", processes: this.snapshot });
      } else if (socket === this.plugin && record.type === "action-result" && typeof record.id === "string") {
        const action = this.actions.get(record.id);
        if (action) { clearTimeout(action.timer); this.actions.delete(record.id); action.resolve(); }
      } else if (socket === this.plugin && record.type === "kill-result" && typeof record.id === "string") {
        const item = this.pending.get(record.id);
        if (item) {
          clearTimeout(item.timer); this.pending.delete(record.id);
          item.resolve({ outcome: record.outcome, ...(typeof record.message === "string" ? { message: record.message } : {}) });
        }
      }
    }, () => socket.destroy());
    socket.on("close", () => {
      clearTimeout(timer);
      if (this.plugin !== socket) return;
      this.plugin = undefined; this.snapshot = undefined;
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.resolve({ outcome: "failed", message: "Process control disconnected; the outcome is unknown." }); }
      this.pending.clear();
      this.failActions();
      this.broadcast({ type: "processes.state", connected: false });
    });
  }
  subscribe(view: Socket): void {
    if (!this.views.has(view)) { this.views.add(view); view.once("close", () => this.views.delete(view)); }
    this.write(view, { type: "processes.state", connected: !!this.plugin });
    if (this.snapshot) this.write(view, { type: "processes.snapshot", processes: this.snapshot });
    if (this.plugin) this.write(this.plugin, { type: "refresh" });
  }
  private failActions(): void {
    for (const action of this.actions.values()) {
      clearTimeout(action.timer);
      action.reject(new Error("The action may have succeeded, but its notification outcome is unknown."));
    }
    this.actions.clear();
  }
  action(action: "send" | "stop", fields: Record<string, unknown>): Promise<void> {
    if (!this.connected || this.actions.size >= 32) return Promise.reject(new Error("The action may have succeeded, but its notification outcome is unknown."));
    const id = String(++this.serial);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.actions.delete(id);
        reject(new Error("The action may have succeeded, but its notification outcome is unknown."));
      }, 15000);
      this.actions.set(id, { resolve, reject, timer });
      this.write(this.plugin!, { type: "action", id, action, ...fields });
    });
  }
  kill(view: Socket, address: unknown): Promise<unknown> {
    if (!this.views.has(view) || !this.plugin || typeof address !== "string" || !address.trim() || address.length > 4096) return Promise.resolve({ outcome: "failed", message: "Process control is unavailable." });
    if (this.pending.size >= 32) return Promise.resolve({ outcome: "failed", message: "Too many requests." });
    const id = String(++this.serial);
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ outcome: "failed", message: "The stop outcome is unknown." }); }, 15000);
      this.pending.set(id, { resolve, timer });
      this.write(this.plugin!, { type: "kill", id, address });
    });
  }
  close(): Promise<void> {
    const closed = new Promise<void>(resolve => this.server.close(() => resolve()));
    for (const socket of this.connections) socket.destroy();
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.resolve({ outcome: "failed", message: "Process control closed; the outcome is unknown." }); }
    this.pending.clear(); this.views.clear();
    this.failActions();
    return closed;
  }
}
