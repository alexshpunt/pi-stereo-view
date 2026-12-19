import type { TreeModel, TreeBody } from "./tree-model.js";
export type AnsiBackground = string | { ansi: number };
export interface AnsiRowMetadata { text: string; background?: AnsiBackground }
export type InspectAnsiRows = (lines: readonly string[]) => AnsiRowMetadata[];
export function fallbackRowRuns(fallback: { lines: readonly string[] }, index: number): { text: string; bg?: AnsiBackground }[];
export function uniformAnsiBackground(runs: readonly { bg?: AnsiBackground }[]): AnsiBackground | undefined;
export function ansiRowBatches(lines: readonly string[], from?: number, to?: number): Generator<{ start: number; end: number; oversized?: boolean }>;
export function imageCols(image: { w: number; h: number }, cols: number): number;
export function imageBox(image: { w: number; h: number }, cols: number, ratio?: number): { cols: number; rows: number };
export function imageRows(image: { w: number; h: number }, cols: number, ratio?: number): number;
export class TreeLayout {
  constructor(model: TreeModel);
  inspectAnsiRows?: InspectAnsiRows;
  cols: number; version: number; touched: Set<number> | null; heights: Int32Array; measured: Uint8Array;
  fallbackRows: Map<string, { rows: number; lines: readonly string[]; cols: number; actionFooter?: boolean; bodyEndBackground?: AnsiBackground; images?: { id: string; row: number; column: number; rows: number; columns: number; mime: string }[] }>;
  readonly count: number; readonly totalRows: number;
  unmeasured: number;
  setPresentation(preferences: Record<string, unknown>, pane: string): void;
  headerRows(item: import("./tree-model.js").TreeHeader): string[];
  bodyCols(item: import("./tree-model.js").TreeHeader): number;
  needsRows(item: import("./tree-model.js").TreeHeader): boolean;
  footer(item: import("./tree-model.js").TreeHeader): boolean;
  chrome(item: import("./tree-model.js").TreeHeader): number;
  rebuild(cols?: number): void;
  splice(at: number, removed: number, inserted: number): void;
  prefix(i: number): number;
  locate(row: number): { index: number; offset: number };
  setHeight(i: number, rows: number): number;
  setRichRows(id: string, rows: number | null): boolean;
  measure(i: number, keep?: boolean): number | undefined;
  measureSlice(budgetMs: number): boolean;
  remeasure(id: string): number;
  unmeasured: number;
  piRows: Map<string, number>;
  /** Whether an image's bitmap is on this machine; only then does its item reserve the image's height (else one line). */
  imageReady: (imageId: string) => boolean;
  /** The bitmap of an image arrived or went away: re-height the item that shows it. Returns the change in rows. */
  imageChanged(imageId: string): number;
  cellRatio: number;
  setCellRatio(ratio: number): void;
  applyPi(cols: number, ids: string[], rows: number[]): boolean;
  rowsOf(item: { id: string }, body: TreeBody, allowStale?: boolean): { parts: { t?: string[]; a?: string[]; o?: string[] }; total: number };
  setFallback(id: string, lines: readonly string[], cols: number, bodyCols?: number, images?: { id: string; row: number; column: number; rows: number; columns: number; mime: string }[]): boolean;
  restoreFallback(id: string, bodyCols: number): boolean;
  window(top: number, rows: number): { index: number; row: number }[];
}
