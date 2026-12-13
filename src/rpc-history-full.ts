import { HistorySnapshot, type HistorySpan, type SessionBoundary } from "./rpc-history-jsonl.ts";
import { historyStringFragments } from "./rpc-history-record.ts";
import { projectHistoryWindow, type ContentBlock, type Entry, type HistoryRow } from "./rpc-preview-history.ts";


/** Resolve the full text of one saved projected row without reading unrelated image or tool bodies. */
export async function fullSavedHistoryRow(path: string, boundary: SessionBoundary, entry: Entry, rowId: string,
  signal?: AbortSignal): Promise<HistoryRow | undefined> {
  const row = projectHistoryWindow([entry]).find(value => value.id === rowId);
  if (!row || row.kind === "tool" || row.kind === "extension-notice" || row.streaming) return;
  if (!row.textSpans?.length) return row;

  const message = entry.message && { ...entry.message };
  const exact: Entry = { ...entry, message };
  const content = message?.content;
  let blocks: ContentBlock[] | undefined;
  if (Array.isArray(content)) {
    blocks = content.map(block => block && { ...block });
    message!.content = blocks;
  }
  let customBlocks: ContentBlock[] | undefined;
  if (Array.isArray(entry.content)) {
    customBlocks = entry.content.map(block => block && { ...block });
    exact.content = customBlocks;
  }
  const snapshot = await HistorySnapshot.open(path, { boundary, allowAppend: true });
  const read = async (span: HistorySpan) => {
    const fragments: string[] = [];
    for await (const fragment of historyStringFragments(snapshot, span, signal)) {
      fragments.push(fragment);
    }
    return fragments.join("");
  };
  try {
    if (message?.errorMessageSpan) message.errorMessage = await read(message.errorMessageSpan);
    if (exact.summarySpan) exact.summary = await read(exact.summarySpan);
    if (exact.contentSpan) exact.content = await read(exact.contentSpan);
    if (customBlocks) for (const block of customBlocks) {
      if (block?.type === "text" && block.textSpan) block.text = await read(block.textSpan);
    }
    if (message?.contentSpan) message.content = await read(message.contentSpan);
    if (blocks) {
      // A user row can combine several text blocks; an assistant row is one block.
      const part = message?.role === "assistant" ? Number(/\.(\d+)$/.exec(rowId)?.[1]) : undefined;
      for (const [index, block] of blocks.entries()) {
        if (!block?.textSpan || (part !== undefined && index !== part)) continue;
        if (block.type === "thinking") block.thinking = await read(block.textSpan);
        else if (block.type === "text") block.text = await read(block.textSpan);
      }
    }
    await snapshot.verify();
  } finally { await snapshot.close(); }
  return projectHistoryWindow([exact]).find(value => value.id === rowId);
}
