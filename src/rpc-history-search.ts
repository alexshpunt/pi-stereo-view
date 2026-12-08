import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { compileSearchCondition, compileSearchQuery, satisfiesSearchCondition } from "./search-query.ts";
import { historyExcerpt } from "./rpc-history-packets.ts";
import { projectHistoryWindow, type HistoryRow } from "./rpc-preview-history.ts";
import type { HistoryWindow } from "./rpc-history-window.ts";

export type SearchLane = "chat" | "activity" | "all";
export type HistoryHit = { id: string; entry: string; lane: Exclude<SearchLane, "all">; snippet: string };

export function historyMatch(query: string) {
  const pattern = new RegExp(compileSearchQuery(query), "iu");
  const condition = compileSearchCondition(query);
  const terms = new Map<string, RegExp>();
  return (value: string): string | undefined => {
    const clean = stripTerminalSequences(value);
    for (const line of clean.split("\n")) {
      const match = pattern.exec(line);
      if (!match || (condition && !satisfiesSearchCondition(condition, key => {
        let term = terms.get(key);
        if (!term) { term = new RegExp(key, "iu"); terms.set(key, term); }
        return term.test(line);
      }))) continue;
      return historyExcerpt(line.slice(Math.max(0, match.index - 48)), 176);
    }
    return undefined;
  };
}

function rowFields(row: HistoryRow): string[] {
  if (row.kind !== "tool") return [row.text];
  const args = row.args && typeof row.args === "object" ? row.args as Record<string, unknown> : {};
  return [row.name, ...Object.values(args).filter((value): value is string => typeof value === "string"),
    ...(row.result?.content ?? []).flatMap(block => block?.type === "text" && block.text ? [block.text] : [])];
}

export function searchHistoryWindow(window: HistoryWindow, lane: SearchLane, match: ReturnType<typeof historyMatch>) {
  const hits: HistoryHit[] = [];
  let count = 0;
  const rows = projectHistoryWindow(window.entries);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (!row.entryId) continue;
    const target = row.kind === "tool" || row.kind === "reasoning" || row.kind === "session-card" ? "activity" : "chat";
    if (lane !== "all" && lane !== target) continue;
    let snippet: string | undefined;
    for (const text of rowFields(row)) {
      snippet = match(text);
      if (snippet !== undefined) break;
    }
    if (snippet === undefined) continue;
    count++;
    if (hits.length < 32) hits.push({ id: row.id, entry: row.entryId, lane: target, snippet });
  }
  return { hits, count };
}
