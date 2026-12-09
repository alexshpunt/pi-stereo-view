export type StartupProjection = {
  configured?: { complete: boolean; entries: string[] };
  quiet?: boolean | "header";
  verbose?: true;
  piVersion?: string;
  scope?: { provider: string; id: string; thinking?: string }[];
};

export function startupAtBeginning(history: unknown): boolean;
export function startupData(value: unknown, sessionId: string): StartupProjection | null;
export function initialStartupOpen(data: Pick<StartupProjection, "quiet" | "verbose"> | null): boolean;
export function initialStartupDetails(data: Pick<StartupProjection, "quiet" | "verbose"> | null): boolean;
export function nextStartupRow(key: string, current: number, count: number, pageRows: number): number | null;
export function visibleStartupTabs(data: Pick<StartupProjection, "configured"> | null): number[];
