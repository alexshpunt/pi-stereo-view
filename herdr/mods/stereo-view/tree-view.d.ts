import type { TreeClient } from "./tree-client.js";
import type { TreeChange } from "./tree-model.js";
import type { TreeLayout } from "./tree-layout.js";
export class TreeView {
  constructor(client: Pick<TreeClient, "model" | "closed" | "get" | "rows">, options?: { viewport?: number; cols?: number; budgetMs?: number; maxExpandedChars?: number });
  client: TreeClient; model: import("./tree-model.js").TreeModel; viewport: number; layout: TreeLayout; anchor: { index: number; offset: number }; following: boolean;
  bufferPending: boolean; cacheEpoch: number; expanded: Set<string>;
  inBuffer(id: string): boolean;
  readonly top: number; readonly maxTop: number; readonly exact: boolean; readonly settled: boolean; maxExpandedChars: number; busy: number;
  changed(change: TreeChange): void;
  setViewport(rows: number): void;
  setCols(cols: number): void;
  awaitingPi: number;
  applyHeights(message: { cols: number; ids: string[]; h: number[]; last: boolean }): boolean;
  scrollTo(row: number): void; scrollBy(rows: number): void; toTop(): void; toBottom(): void; toItem(index: number): void; toItemId(id: string): boolean;
  expand(id: string): Promise<boolean>; fold(id: string): boolean; fullBody(id: string): Promise<import("./tree-model.js").TreeBody | undefined>;
  frame(afterBuffer?: () => boolean): { top: number; total: number; window: { index: number; row: number }[]; pending: number[]; blank: number[]; spentMs: number; measuredCount: number };
}
