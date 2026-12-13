import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { compileSearchCondition, compileSearchQuery, satisfiesSearchCondition } from "./search-query.ts";
import { historyExcerpt } from "./rpc-history-packets.ts";
import { projectHistoryWindow, type HistoryRow } from "./rpc-preview-history.ts";
import type { HistoryWindow } from "./rpc-history-window.ts";
import type { HistorySnapshot, HistorySpan } from "./rpc-history-jsonl.ts";
import { historyStringFragments } from "./rpc-history-record.ts";
import type { SearchCondition } from "./search-query.ts";

export type SearchLane = "chat" | "activity" | "all";
export type HistoryHit = { id: string; entry: string; lane: Exclude<SearchLane, "all">; snippet: string };

function termsIn(condition: SearchCondition | undefined): string[] {
  return !condition ? [] : condition.kind === "term" ? [condition.value] : [...termsIn(condition.left), ...termsIn(condition.right)];
}

export function historyMatch(query: string) {
  const pattern = new RegExp(compileSearchQuery(query), "iu");
  const condition = compileSearchCondition(query);
  const terms = new Map(termsIn(condition).map(term => [term, new RegExp(term, "iu")]));
  const snippet = (line: string, index: number) => historyExcerpt(line.slice(Math.max(0, index - 48)), 176);
  const line = (value: string): string | undefined => {
    const match = pattern.exec(value);
    if (!match || condition && !satisfiesSearchCondition(condition, key => terms.get(key)!.test(value))) return;
    return snippet(value, match.index);
  };
  return {
    text(value: string) {
      for (const part of stripTerminalSequences(value).split("\n")) {
        const match = line(part);
        if (match !== undefined) return match;
      }
    },
    async fragments(fragments: AsyncIterable<string>, progress?: () => void) {
      let overlap = "";
      let sample: string | undefined;
      const seen = new Set<string>();
      const finish = () => sample !== undefined && (!condition || satisfiesSearchCondition(condition, key => seen.has(key))) ? sample : undefined;
      for await (const fragment of fragments) {
        const parts = stripTerminalSequences(fragment).split("\n");
        for (const [i, part] of parts.entries()) {
          const value = overlap + part;
          const match = pattern.exec(value);
          if (match && sample === undefined) sample = snippet(value, match.index);
          if (!condition && sample !== undefined) return sample;
          for (const [key, term] of terms) if (!seen.has(key) && term.test(value)) seen.add(key);
          if (i < parts.length - 1) {
            const found = finish();
            if (found !== undefined) return found;
            sample = undefined;
            overlap = "";
            seen.clear();
          } else overlap = value.slice(-Math.max(1, query.length * 2));
        }
        progress?.();
      }
      return finish();
    },
  };
}

function rowFields(row: HistoryRow): string[] {
  if (row.kind !== "tool") return [row.text];
  const args = row.args && typeof row.args === "object" ? row.args as Record<string, unknown> : {};
  return [row.name, ...Object.values(args).filter((value): value is string => typeof value === "string"),
    ...(row.result?.content ?? []).flatMap(block => block?.type === "text" && block.text ? [block.text] : [])];
}

export async function searchHistoryWindow(window: HistoryWindow, lane: SearchLane, match: ReturnType<typeof historyMatch>,
  snapshot?: HistorySnapshot, signal?: AbortSignal, progress?: () => void,
  archiveSnapshot?: (span: HistorySpan) => Promise<HistorySnapshot>) {
  const hits: HistoryHit[] = [];
  let count = 0;
  const rows = projectHistoryWindow(window.entries, window.initialTurn, window.tools);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (!row.entryId) continue;
    const target = row.kind === "tool" || row.kind === "reasoning" || row.kind === "session-card" ? "activity" : "chat";
    if (lane !== "all" && lane !== target) continue;
    let snippet: string | undefined;
    for (const text of rowFields(row)) {
      snippet = match.text(text);
      if (snippet !== undefined) break;
    }
    if (snippet === undefined && snapshot) {
      const blocks = row.kind === "tool" ? row.result?.content ?? [] : [];
      const spans: HistorySpan[] = [...row.textSpans ?? [], ...blocks.flatMap(block => block?.textSpan ? [block.textSpan] : [])];
      for (const span of spans) {
        const source = span.archive && archiveSnapshot ? await archiveSnapshot(span) : snapshot;
        if (span.archive && !archiveSnapshot) throw new Error("Archived history is unavailable.");
        snippet = await match.fragments(historyStringFragments(source, span, signal), progress);
        if (snippet !== undefined) break;
      }
    }
    if (snippet === undefined) continue;
    count++;
    if (hits.length < 32) hits.push({ id: row.id, entry: row.entryId, lane: target, snippet });
  }
  return { hits, count };
}
