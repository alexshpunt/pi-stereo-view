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
export function historyGaps(window?: HistoryWindow, heightPerEntry?: number): (HistoryGap | null)[];
export function joinPages<Row>(earlier: HistoryWindow & { rows: Row[] }, later: HistoryWindow & { rows: Row[] }): HistoryWindow & { rows: Row[] };
export function seekOldestHistory<Row>(request: (query: HistoryWindowQuery) => Promise<(HistoryWindow & { rows: Row[] }) | null | { pending: boolean } | { error: string }>,
  hasLaneRows: (rows: Row[]) => boolean, isCurrent: () => boolean, enough?: (rows: Row[]) => boolean):
  Promise<(HistoryWindow & { rows: Row[]; firstInLane?: boolean }) | null | { pending: boolean } | { error: string }>;
export function seekLaneHistory<Row>(request: (query: HistoryWindowQuery) => Promise<(HistoryWindow & { rows: Row[] }) | null | { pending: boolean } | { error: string }>,
  query: HistoryWindowQuery, direction: "earlier" | "newer", hasLaneRows: (rows: Row[]) => boolean, isCurrent: () => boolean, enough?: (rows: Row[]) => boolean):
  Promise<(HistoryWindow & { rows: Row[]; firstInLane?: boolean; lastInLane?: boolean }) | null | { pending: boolean } | { error: string }>;
export type HistoryScrollSample = { offset: number; height: number; extent: number };
export function historyScrollDirection(previous: HistoryScrollSample | undefined, current: HistoryScrollSample,
  programmatic: boolean): "earlier" | "newer" | null;
export function historyRequest(window: HistoryWindow | undefined, first: HistoryGap | { kind: string } | undefined,
  last: HistoryGap | { kind: string } | undefined, offset: number, viewport: number, extent: number,
  direction: "earlier" | "newer" | null): HistoryWindowQuery | null;
