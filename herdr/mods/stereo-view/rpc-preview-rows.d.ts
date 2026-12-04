interface PreviewRow {
  id: string;
  kind: string;
  text?: string;
  streaming?: boolean;
  saved?: boolean;
  rich?: boolean;
  name?: string;
  hint?: string;
  status?: string;
  version?: number;
  finishedText?: boolean;
}

export function reconcilePreviewRows(previous: PreviewRow[], received: PreviewRow[], expanded: ReadonlySet<string>): PreviewRow[];
