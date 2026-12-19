export interface TableCopyData {
  markdown: string;
  headers: string[];
  rows: string[][];
}

export function formatTableCopy(table: TableCopyData, format: "markdown" | "tsv"): string;
