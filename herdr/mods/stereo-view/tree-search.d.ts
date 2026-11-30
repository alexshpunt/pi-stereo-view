import type { TreeModel } from "./tree-model.js";
export class TreeSearch {
  constructor(model: TreeModel, client?: { fetchTransient(ids: string[]): Promise<Record<string, import("./tree-model.js").TreeBody> | null> } | null, wake?: () => void);
  query: string; hits: { index: number; id: string; at: number }[]; done: boolean; missing: number;
  start(query: string): void;
  step(budgetMs?: number): number;
}
