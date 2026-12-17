import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { MessagePort } from "node:worker_threads";
import { RPC_PANE_BROKER_PROTOCOL_VERSION, type RpcPaneAttachment } from "./rpc-pane-broker-contract.ts";

/** A local port adapter for an RPC child owned elsewhere, not this worker. */
export class RpcPaneProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stdin: Writable;
  pid?: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private written?: (error?: Error | null) => void;
  private readonly port: MessagePort;
  private readonly childId: string;
  readonly ownership: "launched" | "attached";
  private detached = false;

  static attach(port: MessagePort, attachment: RpcPaneAttachment): RpcPaneProcess {
    return new RpcPaneProcess(port, attachment);
  }

  constructor(port: MessagePort, program: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string);
  constructor(port: MessagePort, attachment: RpcPaneAttachment);
  constructor(port: MessagePort, programOrAttachment: string | RpcPaneAttachment, args?: string[], env?: NodeJS.ProcessEnv, cwd?: string) {
    super();
    this.port = port;
    this.ownership = typeof programOrAttachment === "string" ? "launched" : "attached";
    if (this.ownership === "attached") {
      const attachment = programOrAttachment as RpcPaneAttachment;
      if (!attachment || typeof attachment !== "object"
        || attachment.protocolVersion !== RPC_PANE_BROKER_PROTOCOL_VERSION
        || typeof attachment.childId !== "string" || attachment.childId.trim().length === 0
        || !Number.isSafeInteger(attachment.pid) || attachment.pid <= 0) {
        throw new Error("Invalid or incompatible RPC pane attachment");
      }
      this.childId = attachment.childId;
      this.pid = attachment.pid;
    } else {
      this.childId = randomUUID();
    }
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        if (this.detached) return done(new Error("Pi RPC detached"));
        this.written = done;
        port.postMessage({ type: "pi-input", childId: this.childId, chunk });
      },
      final: done => {
        if (this.ownership === "launched" && !this.detached) port.postMessage({ type: "pi-end", childId: this.childId });
        done();
      },
    });
    port.on("message", this.receive);
    if (this.ownership === "launched") port.postMessage({ type: "pi-launch", childId: this.childId, program: programOrAttachment, args, env, cwd });
  }

  private receive = (message: { type: string; childId?: string; pid?: number; chunk?: Uint8Array; error?: string;
    code?: number | null; signal?: NodeJS.Signals | null }): void => {
    if (this.detached || !message || typeof message !== "object" || message.childId !== this.childId) return;
    switch (message.type) {
      case "pi-spawned":
        this.pid = message.pid;
        this.emit("spawn");
        break;
      case "pi-output":
        if (!(message.chunk instanceof Uint8Array)) break;
        this.stdout.write(message.chunk, () => {
          if (!this.detached) this.port.postMessage({ type: "pi-drained", childId: this.childId });
        });
        break;
      case "pi-written": {
        if (message.error && (message.code != null || message.signal != null)) {
          this.exitCode = message.code ?? null;
          this.signalCode = message.signal ?? null;
        }
        const done = this.written;
        this.written = undefined;
        done?.(message.error ? new Error(message.error) : null);
        break;
      }
      case "pi-error":
        this.emit("error", new Error(message.error));
        break;
      case "pi-closed":
        this.port.off("message", this.receive);
        this.written?.(new Error("Pi RPC closed"));
        this.written = undefined;
        this.exitCode = message.code ?? null;
        this.signalCode = message.signal ?? null;
        this.stdout.end();
        this.emit("close", this.exitCode, this.signalCode);
        break;
    }
  };

  /** Release this local adapter without ending or killing the child. */
  detach(): void {
    if (this.detached) return;
    this.detached = true;
    this.port.off("message", this.receive);
    const done = this.written;
    this.written = undefined;
    done?.(new Error("Pi RPC detached"));
    this.stdout.end();
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    if (this.ownership === "attached") this.detach();
    else if (!this.detached) this.port.postMessage({ type: "pi-kill", childId: this.childId, signal });
  }
}
