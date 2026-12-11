type Relay = {
  onLine(callback: (line: string) => void): void;
  onExit(callback: () => void): void;
  write(line: string): void;
  kill(): void;
};
type TimerContext = { timer: { after(ms: number, callback: () => void): void } };

export class RpcPreviewClient {
  constructor(spawnStream: (program: string, args: string[], options: { on?: string }) => Relay,
    cx: TimerContext, target: { socket: string; machine?: string },
    changed: (rows: unknown[], busy: boolean, failure: string | undefined, composer: unknown, dialog?: unknown, display?: unknown,
      refreshFailure?: string) => void,
    lost: (error: string) => void, notice?: (message: string) => void, terminal?: (record: { type: string }) => void);
  readonly closed?: boolean;
  readonly supportsReplyDiagrams: true;
  onTerminal?: (record: { type: string }) => void;
  request(op: string, fields: object): Promise<unknown>;
  subscribeTerminals(): void;
  terminal(call: "read" | "watch" | "unwatch" | "input" | "key" | "stop", fields: { id: string; [key: string]: unknown }): Promise<unknown>;
  replyDiagram(id: string, block: { from: number; hash: string }, width: number, theme: import("../../../src/gui-diagram-service.ts").DiagramTheme): Promise<unknown>;
  replyLivePage(id: string, block: { from: number; hash: string }): Promise<unknown>;
  close(kill?: boolean): void;
}
