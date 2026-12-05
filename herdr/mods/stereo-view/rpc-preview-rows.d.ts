interface PreviewRow {
  id: string;
  kind: string;
  text?: string;
  streaming?: boolean;
  saved?: boolean;
  rich?: boolean;
  name?: string;
  hint?: string;
  durationMs?: number;
  exitCode?: number;
  status?: string;
  version?: number;
  finishedText?: boolean;
  turn?: number;
  clock?: string;
  timestamp?: number;
  startedAt?: number;
  startSource?: string;
  duration?: string;
  usage?: string;
}

export function reconcilePreviewRows(previous: PreviewRow[], received: PreviewRow[], expanded: ReadonlySet<string>): PreviewRow[];
