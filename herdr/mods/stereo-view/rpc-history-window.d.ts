export type HistoryWindow = {
  before: string | null;
  start?: number;
  total?: number;
  sourceCount: number;
  first?: string;
  last?: string;
};
export type HistoryGap = { id: string; kind: "history-gap"; direction: "earlier" | "newer"; remaining?: number; height: number };
export type HistoryWindowQuery = { kind: "oldest" | "tail" } | { kind: "before" | "around"; entry: string } | { kind: "at"; start: number };
export function historyGaps(window?: HistoryWindow): (HistoryGap | null)[];
export function historyRequest(window: HistoryWindow | undefined, first: HistoryGap | { kind: string } | undefined,
  last: HistoryGap | { kind: string } | undefined, offset: number, viewport: number, extent: number): HistoryWindowQuery | null;
