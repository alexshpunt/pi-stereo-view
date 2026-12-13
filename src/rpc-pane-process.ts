import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { MessagePort } from "node:worker_threads";

/** The broker's end of an RPC child owned by the kept pane, not this worker. */
export class RpcPaneProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stdin: Writable;
  pid?: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private written?: (error?: Error | null) => void;
  private readonly port: MessagePort;
  private readonly childId = randomUUID();

  constructor(port: MessagePort, program: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
    super();
    this.port = port;
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        this.written = done;
        port.postMessage({ type: "pi-input", childId: this.childId, chunk });
      },
      final: done => {
        port.postMessage({ type: "pi-end", childId: this.childId });
        done();
      },
    });
    port.on("message", this.receive);
    port.postMessage({ type: "pi-launch", childId: this.childId, program, args, env, cwd });
  }

  private receive = (message: { type: string; childId?: string; pid?: number; chunk?: Uint8Array; error?: string;
    code?: number | null; signal?: NodeJS.Signals | null }): void => {
    if (message.childId !== this.childId) return;
    switch (message.type) {
      case "pi-spawned":
        this.pid = message.pid;
        this.emit("spawn");
        break;
      case "pi-output":
        this.stdout.write(message.chunk!, () => this.port.postMessage({ type: "pi-drained", childId: this.childId }));
        break;
      case "pi-written": {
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

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    this.port.postMessage({ type: "pi-kill", childId: this.childId, signal });
  }
}
