interface PreviewRow {
  id: string;
  kind: string;
  severity?: import("../../../src/rpc-f-notices.ts").NoticeSeverity;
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
  /** Pi's id of a tool call, absent when it is not unique, and how its background terminals ended (saved notices). */
  callId?: string;
  terminals?: { id: string; status: string; exitCode?: number; signal?: number; startedAt?: number; endedAt?: number; elapsedMs?: number }[];
}

export function reconcilePreviewRows(previous: PreviewRow[], received: PreviewRow[], expanded: ReadonlySet<string>): PreviewRow[];
