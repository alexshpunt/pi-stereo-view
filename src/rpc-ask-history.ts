import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { ContentBlock, Entry, ToolRow } from "./rpc-preview-history.ts";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const string = (value: unknown) => typeof value === "string" && value ? value : undefined;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const time = (value: string | undefined) => value === undefined ? NaN : Date.parse(value);
const text = (value: unknown) => typeof value === "string" ? stripTerminalSequences(value) : undefined;

type AskResult = Record<string, unknown> & { cancelled: boolean; questions: unknown[]; answers: Record<string, unknown> };
type Completion = { requestId: string; details: AskResult; entry: Entry; durationMs?: number };

function askResult(value: unknown): AskResult | undefined {
  const data = record(value);
  if (!data || data.error || typeof data.cancelled !== "boolean" || !Array.isArray(data.questions) || !record(data.answers)) return;
  return data as AskResult;
}

export function completedAsk(row: ToolRow): AskResult | undefined {
  return row.name === "ask_user" && row.status !== "failed" ? askResult(row.result?.details) : undefined;
}

export function savedAskCompletions(branch: readonly Entry[]): ReadonlyMap<string, Completion> {
  const requests = new Map<string, { callId?: string; start: number } | null>();
  const results = new Map<string, { details?: AskResult; end: number; entry: Entry } | null>();
  for (const entry of branch) {
    if (entry.type !== "custom" || (entry.customType !== "ask:queued" && entry.customType !== "ask:queue-completed")) continue;
    const data = record(entry.data);
    const requestId = string(data?.requestId);
    if (!data || !requestId) continue;
    if (entry.customType === "ask:queued") {
      if (data.version !== 1) continue;
      requests.set(requestId, requests.has(requestId) ? null : { callId: string(data.toolCallId), start: time(entry.timestamp) });
    } else if (requests.has(requestId)) {
      results.set(requestId, results.has(requestId) ? null : { details: askResult(data.result), end: time(entry.timestamp), entry });
    }
  }
  const byCall = new Map<string, Completion>();
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const [requestId, request] of requests) {
    if (!request?.callId) continue;
    const { callId, start } = request;
    if (seen.has(callId)) ambiguous.add(callId);
    seen.add(callId);
    const outcome = results.get(requestId);
    if (!outcome?.details) continue;
    const durationMs = outcome.end - start;
    byCall.set(callId, { requestId, details: outcome.details, entry: outcome.entry,
      ...(Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs } : {}) });
  }
  for (const callId of ambiguous) byCall.delete(callId);
  return byCall;
}

/** A background result may replace only the receipt that owns its request ID. */
export function withAskCompletion(row: ToolRow, completions: ReadonlyMap<string, Completion>): ToolRow {
  if (row.name !== "ask_user" || !row.callId) return row;
  const saved = completions.get(row.callId);
  const receipt = record(row.result?.details);
  if (!saved || receipt?.status !== "queued" || receipt.requestId !== saved.requestId) return row;
  return { ...row, result: { details: saved.details }, durationMs: saved.durationMs };
}

/** Entries are already validated and de-duplicated by savedAskCompletions. */
export function askAnswerMessages(completions: ReadonlyMap<string, Completion>) {
  return new Map([...completions].map(([callId, completion]) => {
    const preview = askResultPreview(completion.details);
    const lines = completion.details.cancelled ? ["Question cancelled"] : [
      ...preview.questions.map(question => [question.label, question.answer, question.note].filter(Boolean).join(": ")),
      preview.comment,
    ].filter((line): line is string => !!line);
    return [completion.entry.id, { entry: completion.entry, message: {
      role: "custom", display: true, customType: "stereo-ask-answer", content: lines.join("\n") || "Answer received",
      details: { parentToolCallId: callId, requestId: completion.requestId },
    } }] as const;
  }));
}

function own(object: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

export function askResultPreview(details: AskResult) {
  const skipped = new Set(list(details.skippedQuestionIds));
  const questions = details.cancelled ? [] : details.questions.flatMap(value => {
    const question = record(value);
    const id = string(question?.id);
    if (!id) return [];
    const answer = record(own(details.answers, id));
    const labels = list(answer?.labels).filter((label): label is string => typeof label === "string");
    const optionNotes = Object.entries(record(answer?.optionNotes) ?? {}).flatMap(([option, note]) => {
      const clean = text(note);
      if (!clean) return [];
      const index = list(answer?.values).indexOf(option);
      return [{ label: text(index >= 0 ? labels[index] : option), note: clean }];
    });
    return [{ label: text(question?.label) || id, answer: text([...labels, string(answer?.customText)].filter(Boolean).join(" · ")),
      note: text(answer?.note), optionNotes, skipped: skipped.has(id), answered: !!answer }];
  });
  return { title: text(details.title), comment: text(details.comment), questions };
}

/** Blocking results already have image blocks; background journals keep the same images in the answer fields. */
export function askResultImages(details: AskResult, blocks: ContentBlock[] | undefined, limit: number): ContentBlock[] {
  if (details.cancelled) return [];
  if (blocks) return blocks.filter(block => block?.type === "image").slice(0, limit);
  const images: ContentBlock[] = [];
  const seen = new Set<string>();
  for (const value of Object.values(details.answers)) {
    const answer = record(value);
    if (!answer) continue;
    for (const group of [answer.customImages, answer.noteImages, ...Object.values(record(answer.optionNoteImages) ?? {})]) {
      for (const value of list(group)) {
        const image = record(value);
        const id = string(image?.id), data = string(image?.data), mimeType = string(image?.mimeType);
        if (!id || !data || !mimeType || seen.has(id)) continue;
        seen.add(id);
        images.push({ type: "image", data, mimeType });
        if (images.length >= limit) return images;
      }
    }
  }
  return images;
}
