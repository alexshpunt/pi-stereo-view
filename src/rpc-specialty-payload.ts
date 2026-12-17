import { askResultImages, askResultPreview, completedAsk } from "./rpc-ask-history.ts";
import type { ContentBlock, HistoryRow, ToolRow } from "./rpc-preview-history.ts";
import { compactToolPreview, MAX_TOOL_BLOCKS } from "./rpc-tool-payload.ts";
import { codemodeOutput, nestedHeaders, resultContentForGui, scriptSource, terminalPayload } from "./rpc-tool-specialties.ts";

const SOURCE_INLINE_BYTES = 16 * 1024;
type RegisterImage = (encoded: string) => unknown;

export function requestedTool(root: HistoryRow | undefined, nested: unknown): ToolRow | undefined {
  if (root?.kind !== "tool") return;
  if (nested === undefined) return root;
  if (typeof nested !== "string") return;
  return root.nested?.calls.find(call => call.id === nested);
}

function bitmap(block: ContentBlock, register: RegisterImage, lazy?: (block: ContentBlock) => unknown) {
  return typeof block.data === "string" ? register(block.data) : lazy?.(block);
}

function previewDirectory(path: string | undefined) {
  if (!path || path.length <= 2048) return path;
  const start = path.length - 2047;
  const code = path.charCodeAt(start);
  return "…" + path.slice(code >= 0xDC00 && code <= 0xDFFF ? start + 1 : start);
}

function codemodeArgs(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { code: _code, source: _source, script: _script, ...args } = value as Record<string, unknown>;
  return Object.keys(args).length ? args : undefined;
}

export function previewSpecialty(row: ToolRow, register: RegisterImage, lazy?: (block: ContentBlock) => unknown) {
  const ask = completedAsk(row);
  if (ask) {
    const content = askResultImages(ask, row.result?.content, MAX_TOOL_BLOCKS)
      .map(block => ({ type: "image", bitmap: bitmap(block, register, lazy) }));
    const preview = compactToolPreview({ args: undefined, details: askResultPreview(ask), content });
    return { ...preview, ask: true, originalCopy: true };
  }
  const terminal = terminalPayload(row);
  if (!terminal && row.name !== "codemode") return;
  // Metadata has its own preview budget and cannot mark an unabridged result body as shortened.
  const { args, details } = compactToolPreview({
    args: terminal ? undefined : codemodeArgs(row.args), details: row.result?.details,
  });
  if (terminal) {
    // Limit only the render projection. Copy reads the same original fields from the root row.
    const preview = compactToolPreview({ args: undefined,
      content: [{ type: "text", text: terminal.command }, { type: "text", text: terminal.output }] });
    return { terminal: { ...terminal,
      command: preview.content?.[0]?.text, output: preview.content?.[1]?.text,
      cwd: previewDirectory(terminal.cwd), target: terminal.target?.slice(0, 200),
      shell: terminal.shell.slice(0, 100), status: terminal.status.slice(0, 100), error: terminal.error?.slice(0, 8192),
      truncated: terminal.truncated || preview.truncated }, details, originalCopy: true };
  }
  const source = scriptSource(row);
  const decoded = codemodeOutput(row.result?.content).slice(0, MAX_TOOL_BLOCKS + 1);
  const preview = compactToolPreview({ args: undefined, content: decoded.map(part => part.kind === "image"
    ? { type: "image", bitmap: bitmap(part.block, register, lazy) } : { type: part.kind, text: part.text }) });
  return { codemode: true, source: source !== undefined && Buffer.byteLength(JSON.stringify(source)) <= SOURCE_INLINE_BYTES ? source : undefined,
    sourceLength: source?.length, hasResult: Boolean(row.result),
    nested: row.nested && { calls: nestedHeaders(row.nested), incomplete: row.nested.incomplete },
    parts: preview.content?.map(({ type: kind, ...part }) => ({ kind, ...part })) ?? [],
    args, details, truncated: preview.truncated, originalCopy: true };
}

export function exactSpecialtyField(row: ToolRow, field: unknown): string | undefined {
  if (typeof field === "string") {
    const args = row.originalArgs ?? row.args;
    const content = resultContentForGui(row);
    const details = row.result?.details;
    const object = (value: unknown): Record<string, unknown> | undefined =>
      value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    const text = (value: unknown) => value === undefined ? undefined :
      typeof value === "string" ? value : JSON.stringify(value, null, 2);
    if (field.startsWith("argument:")) {
      const key = field.slice("argument:".length);
      return text(key === "Input" && !object(args) ? args : object(args)?.[key]);
    }
    if (field.startsWith("content:")) return content?.[Number(field.slice("content:".length))]?.text;
    if (field.startsWith("part:") && row.name === "codemode") {
      const part = codemodeOutput(row.result?.content)[Number(field.slice("part:".length))];
      return part && part.kind !== "image" ? part.text : undefined;
    }
    if (field.startsWith("mutation:")) {
      const mutations = object(details)?.mutationRender;
      return text(Array.isArray(mutations) ? mutations[Number(field.slice("mutation:".length))] : undefined);
    }
    if (field === "diff") return text(object(details)?.diff);
  }
  if (field === "details") {
    const details = row.result?.details;
    return details === undefined || details === null ? undefined : JSON.stringify(details, null, 2);
  }
  if (field === "source") return row.name === "codemode" ? scriptSource(row) : undefined;
  if (field === "command") return terminalPayload(row)?.command;
  // Copy the original directory before preview clipping, without the remote machine label.
  if (field === "cwd") return terminalPayload(row)?.cwd;
  if (field === "result") {
    if (row.name === "codemode") {
      return row.result ? JSON.stringify(resultContentForGui(row) ?? []) : undefined;
    }
    return terminalPayload(row, true)?.output;
  }
}
