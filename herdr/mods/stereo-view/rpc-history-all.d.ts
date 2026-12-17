import type { HistoryWindow } from "./rpc-history-window.js";

type SourceWindow = HistoryWindow & { sessionId?: string; branch?: string; aliases?: Record<string, string> };
type Page<Row> = SourceWindow & { rows: Row[]; omitted?: number };
type Response<Row> = Page<Row> | { pending: boolean } | { error: string } | null;

export class HistoryAll<Row extends { id: string }> {
  startAt?: number;
  constructor(options: {
    request: (query: { kind: "at"; start: number } | { kind: "tail" }) => Promise<Response<Row>>;
    wait: (ms: number) => Promise<void>;
    isCurrent: () => boolean;
    changed: () => void;
  });
  updateLive(window: SourceWindow | undefined, rows: Row[]): Row[];
  rows(): Row[];
  start(window: SourceWindow | undefined): Promise<void>;
}
