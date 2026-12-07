export type TerminalStatus = "running" | "stopping" | "completed" | "failed" | "stopped" | "cancelled" | "lost";

/** A terminal as the view keeps it: the bridge's item, checked and bounded. */
export interface TerminalItem {
  id: string;
  source: string;
  name?: string;
  shell: string;
  family?: "posix" | "powershell" | "cmd";
  cwd: string;
  command: string;
  clipped?: true;
  background: boolean;
  status: TerminalStatus;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  signal?: number;
  tail: string[];
  size: number;
  origin?: { toolCallId: string; parentToolCallId: string };
}

export interface TerminalOutput { id: string; from: number; to: number; text: string; gap?: true }

export const ACTIVE_STATUSES: ReadonlySet<string>;
export function sanitizeItem(raw: unknown): TerminalItem | null;
export function terminalLabel(item: Pick<TerminalItem, "name" | "source">): string;

export class TerminalStore {
  constructor(hooks?: { onChange?: () => void; onResync?: () => void; now?: () => number });
  hubConnected: boolean;
  subscribed: boolean;
  generation: string;
  seq: number;
  owner: string | null;
  desynced: boolean;
  skew: number;
  revision: number;
  readonly stale: boolean;
  readonly ready: boolean;
  reset(): void;
  receive(record: unknown): boolean;
  watch(id: string, listener: (record: TerminalOutput) => void): () => void;
  get(id: string): TerminalItem | undefined;
  byToolCall(callId: string | undefined): TerminalItem | undefined;
  all(): TerminalItem[];
  dock(): TerminalItem[];
  /** The background terminals one tool call started (by Pi's call id), in the order they started. */
  forCall(callId: string): TerminalItem[];
  elapsed(item: TerminalItem, now?: number): number;
  snapshotForProbe(): {
    connected: boolean; stale: boolean; generation: string; seq: number; revision: number;
    items: Pick<TerminalItem, "id" | "name" | "status" | "background" | "startedAt" | "tail" | "size" | "exitCode" | "signal">[];
  };
}
