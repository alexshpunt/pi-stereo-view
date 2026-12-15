import { completedAsk } from "./rpc-ask-history.ts";
import type { ContentBlock, ToolRow, ToolStatus } from "./rpc-preview-history.ts";
import type { NestedRow, ToolTree } from "./rpc-preview-nested.ts";
import { singleLine } from "./tool-description.ts";

const record = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : {};
const str = (value: unknown) => typeof value === "string" ? value : undefined;
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const int = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
// Pi IDE prepends the exact envelope and one LF. Remove that separator with
// the envelope, retaining any subsequent whitespace from the tool's output.
// A Code mode text part can contain the envelope after earlier output.
const envelopeLine = /<system-result note="Internal reference; not part of the file\. Do not edit\."><uuid>[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}<\/uuid><\/system-result>(?:\r?\n|(?![\s\S]))/;
const resultEnvelope = new RegExp("^" + envelopeLine.source);
const codeModeEnvelope = new RegExp("(?<![^\\n])" + envelopeLine.source, "g");

function stripResultEnvelope(text: string): string {
  return text.replace(resultEnvelope, "");
}

/** Project a standalone result block for GUI display and Copy. */
export function resultBlockForGui(block: ContentBlock): ContentBlock {
  if (block.type !== "text" || !block.text) return block;
  const text = stripResultEnvelope(block.text);
  return text === block.text ? block : { ...block, text };
}

const textOf = (blocks: readonly ContentBlock[] | undefined) => blocks
  ?.filter(block => block.type === "text").map(block => stripResultEnvelope(block.text ?? "")).join("\n");

export function scriptSource(row: ToolRow) { return str(record(row.originalArgs ?? row.args).code); }

export type SpecializedPart = { kind: "text" | "console" | "error"; text: string } | { kind: "image"; block: ContentBlock };
const header = /^Script (completed|failed)\nWall time \d+(?:\.\d+)? seconds\nOutput:\n$/;
const marker = /^==> text (\d+)\/(\d+) <==\n/gm;

function codemodeFraming(content: readonly ContentBlock[]) {
  const match = content[0]?.type === "text" ? header.exec(content[0].text ?? "") : null;
  const offset = match ? 1 : 0;
  const blocks = content.slice(offset).map(block => ({ ...block }));
  let error: string | undefined;
  let consoleOutput: string | undefined;
  const last = blocks.at(-1);
  if (match && last?.type === "text" && last.text !== undefined) {
    if (match[1] === "failed") {
      const boundary = /(?:^|\n)Script error:\n/.exec(last.text);
      if (boundary) {
        error = last.text.slice(boundary.index + boundary[0].length);
        last.text = last.text.slice(0, boundary.index);
      }
    }
    const console = /(?:^|\n)<console_output>\n([\s\S]*?)\n<\/console_output>$/.exec(last.text);
    if (console) {
      consoleOutput = console[1];
      last.text = last.text.slice(0, console.index);
    }
  }
  if (match) {
    // Pi emits a temp-file label just before each native image. It is not a
    // script text() item. Keep unrecognized labels (including write failures).
    for (const [index, block] of blocks.entries()) {
      const next = blocks[index + 1];
      if (block.type !== "text" || !block.text || next?.type !== "image") continue;
      const label = /(?:^|\n)\[Image saved to [^\n]+ \((image\/(?:png|jpeg|gif|webp)), \d+(?:\.\d+)? [A-Za-z]+\)\]$/.exec(block.text);
      if (label && label[1] === next.mimeType) block.text = block.text.slice(0, label.index);
    }
  }
  const segments = match ? blocks.flatMap(block => block.type === "text" ? [...(block.text ?? "").matchAll(marker)] : []) : [];
  const numbered = segments.length > 1 && segments.every((part, i) =>
    Number(part[1]) === i + 1 && Number(part[2]) === segments.length);
  return { offset, blocks, numbered, consoleOutput, error };
}

function codemodeTextRanges(text: string, numbered: boolean) {
  const items = numbered ? [...text.matchAll(marker)] : [];
  const first = items[0];
  if (!first) return text ? [{ start: 0, end: text.length }] : [];
  const prefixEnd = first.index - Number(text[first.index - 1] === "\n");
  const ranges = first.index ? [{ start: 0, end: prefixEnd }] : [];
  items.forEach((item, index) => {
    const next = items[index + 1];
    // Leave the native separator before the next marker outside the text range.
    const start = item.index + item[0].length;
    ranges.push({ start, end: next ? Math.max(start, next.index - 1) : text.length });
  });
  return ranges;
}

function codemodeText(source: string, start: number, end: number): string {
  // A native marker or wrapper can use the LF from an envelope-only part.
  // Match that whole line (including CR, if present), but leave its LF in the framing.
  const separator = source[end] === "\n";
  const text = source.slice(start, end + Number(separator)).replace(codeModeEnvelope, "");
  return separator ? text.slice(0, -1) : text;
}

/** Decode the native framing for display without changing the saved result. */
export function codemodeOutput(content: readonly ContentBlock[] = []): SpecializedPart[] {
  const { offset, blocks, numbered, consoleOutput, error } = codemodeFraming(content);
  const parts: SpecializedPart[] = [];
  for (const [index, block] of blocks.entries()) {
    if (block.type === "image") { parts.push({ kind: "image", block }); continue; }
    if (block.type !== "text" || !block.text) continue;
    const source = content[index + offset]!.text!;
    for (const { start, end } of codemodeTextRanges(block.text, numbered)) {
      parts.push({ kind: "text", text: codemodeText(source, start, end) });
    }
  }
  if (consoleOutput !== undefined) parts.push({ kind: "console", text: consoleOutput });
  if (error !== undefined) parts.push({ kind: "error", text: error });
  return parts;
}

/** Retain the original result block structure and native formatting for Copy. */
export function resultContentForGui(row: ToolRow): ContentBlock[] | undefined {
  const content = row.result?.content;
  if (!content) return;
  if (row.name !== "codemode") return content.map(resultBlockForGui);

  const { offset, blocks, numbered } = codemodeFraming(content);
  return content.map((block, index) => {
    const body = blocks[index - offset]?.text;
    if (block.type !== "text" || !block.text || !body) return block;
    const kept: string[] = [];
    let cursor = 0;
    for (const { start, end } of codemodeTextRanges(body, numbered)) {
      const text = codemodeText(block.text, start, end);
      if (text.length === end - start) continue;
      kept.push(block.text.slice(cursor, start), text);
      cursor = end;
    }
    return cursor ? { ...block, text: kept.join("") + block.text.slice(cursor) } : block;
  });
}

type NestedHeader = { id: string; parent: string; depth: number; name: string; status: ToolStatus;
  count?: number } & Partial<ToolCallHeader>;

/** Same contiguous, same-parent runs as NestedTree. RPC gives us recorded names, not a tool catalogue. */
export function nestedHeaders({ root, calls }: ToolTree): NestedHeader[] {
  const siblings = new Map<string, NestedRow[]>();
  for (const call of calls) {
    const list = siblings.get(call.parent) ?? [];
    list.push(call); siblings.set(call.parent, list);
  }
  const headers: NestedHeader[] = [];
  const seen = new Set([root]);
  const visit = (actualParent: string, parent: string, depth: number) => {
    const runs: NestedRow[][] = [];
    for (const call of siblings.get(actualParent) ?? []) {
      if (seen.has(call.id)) continue;
      seen.add(call.id);
      const run = runs.at(-1);
      if (run?.[0]?.name === call.name) run.push(call); else runs.push([call]);
    }
    for (const run of runs) {
      const first = run[0]!;
      const group = run.length > 1 ? "group:" + first.id : undefined;
      const projected = run.map(call => ({ call, header: toolCallHeader(call) }));
      if (group) {
        const status = (["failed", "running", "queued", "no-result", "completed"] as const)
          .find(status => projected.some(({ header }) => header.status === status))!;
        headers.push({ id: group, parent, depth, name: first.name.slice(0, 100), status, count: run.length });
      }
      for (const { call, header } of projected) {
        const level = depth + Number(Boolean(group));
        headers.push({ id: call.id, parent: group ?? parent, depth: level, name: call.name.slice(0, 100), ...header });
        visit(call.id, call.id, level + 1);
      }
    }
  };
  visit(root, "", 0);
  return headers;
}

const SHELL_NAMES = new Set(["bash", "remote_bash", "powershell", "remote_powershell", "sh", "zsh", "fish", "shell", "cmd", "pwsh"]);
const shellFamilies = new Set(["posix", "powershell", "cmd"]);
const EXIT_FOOTER = /(?:^|\n\n)Command exited with code (-?\d+)$/;
const MAIN_ARGUMENTS = ["command", "query", "pattern", "url", "path", "file_path", "file", "description", "code"];
const HEADER_BUDGET = 360;

function shellResult(row: ToolRow) {
  const details = record(row.result?.details);
  const family = str(details.shellFamily);
  if (!SHELL_NAMES.has(row.name) && !(family && shellFamilies.has(family) && typeof details.command === "string")) return;
  const structured = record(row.result?.structuredContent);
  const seconds = num(structured.wall_time_seconds);
  const durationMs = num(details.elapsedMs) ?? row.durationMs ?? (seconds === undefined ? undefined : seconds * 1000);
  const output = str(details.output) ?? str(structured.output);
  const explicitExit = int(details.exitCode) ?? int(structured.exit_code);
  let exitCode = explicitExit;
  if (exitCode === undefined && output === undefined && row.status === "failed") {
    // Match stock Pi's footer without joining or scanning the whole result.
    const blocks = row.result?.content ?? [];
    let last: string | undefined;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i]?.type !== "text") continue;
      last = blocks[i]?.text;
      break;
    }
    if (last !== undefined) {
      const text = stripResultEnvelope(last);
      const match = EXIT_FOOTER.exec(text.length > 64 ? text.slice(-64) : text);
      if (match) exitCode = int(Number(match[1]));
    }
  }
  // Older recordings can omit isError even though the runner reports failure.
  const status: ToolStatus = exitCode !== undefined && exitCode !== 0 ? "failed" : row.status;
  return { details, structured, family, output, durationMs, exitCode, explicitExit, status };
}

export type ToolCallHeader = { status: ToolStatus; hint: string; durationMs?: number; exitCode?: number;
  herdrTerminal?: string; askStatus?: "answered" | "cancelled" };

/** A bounded, single-line projection of the retained arguments. Put supplied
 * options first so a long primary value cannot hide all of them. */
export function toolCallHeader(row: ToolRow): ToolCallHeader {
  const terminal = shellResult(row);
  const input = row.originalArgs ?? row.args;
  const args = record(input);
  const preview = (value: string, limit: number) => singleLine(value.slice(0, limit + 1)).slice(0, limit);
  const ask = completedAsk(row);
  if (ask) return { status: "completed", askStatus: ask.cancelled ? "cancelled" : "answered",
    hint: preview(str(ask.title) || str(args.title) || "Questions", HEADER_BUDGET), durationMs: row.durationMs };
  const primary = MAIN_ARGUMENTS.find(key => typeof args[key] === "string" && args[key]);
  const parts: string[] = [];
  if (typeof input === "string") parts.push(preview(input, HEADER_BUDGET));
  else {
    for (const [key, value] of Object.entries(args)) {
      if (value === undefined || key === primary || (terminal && key === "cwd")) continue;
      const label = preview(key, 40);
      if (!label) continue;
      const valueText = typeof value === "string" ? preview(value, 48) :
        value === null || typeof value !== "object" ? String(value) : Array.isArray(value) ? "[…]" : "{…}";
      parts.push(label + ": " + (valueText || '""'));
      if (parts.length >= 3) break;
    }
    if (primary) parts.push(preview(args[primary] as string, HEADER_BUDGET));
  }
  const address = row.name === "bash" ? record(row.result?.details).herdrTerminal : undefined;
  const herdrTerminal = typeof address === "string" && address.length > 0 && address.length <= 1024 ? address : undefined;
  return { status: terminal?.status ?? row.status, hint: parts.filter(Boolean).join(" · ").slice(0, HEADER_BUDGET),
    durationMs: terminal?.durationMs ?? row.durationMs, exitCode: terminal?.exitCode, ...(herdrTerminal ? { herdrTerminal } : {}) };
}
export type TerminalPayload = {
  shell: string; prompt: string; status: string; command?: string; output?: string;
  cwd?: string; target?: string; elapsedMs?: number; exitCode?: number; truncated?: boolean;
  error?: string;
};

export function terminalPayload(row: ToolRow, original = false): TerminalPayload | undefined {
  const args = record(row.originalArgs ?? row.args);
  const terminal = shellResult(row);
  if (!terminal) return;
  const { details, structured, family, durationMs, exitCode, explicitExit, status } = terminal;
  const shell = str(details.shell) ?? row.name.replace(/^remote_/, "");
  const prompt = family === "powershell" || /^(powershell|pwsh)$/i.test(shell) ? "PS>" : family === "cmd" || shell === "cmd" ? ">" : "$";
  const location = str(details.cwd) ?? str(args.cwd);
  const remote = location?.match(/^ssh:\/\/([^/]+)(?:\/(.*))?$/s);
  const cwd = remote ? remote[2] === undefined ? undefined : /^[A-Za-z]:\//.test(remote[2]) ? remote[2] : "/" + remote[2] : location;
  let output = terminal.output;
  if (output === undefined) {
    output = textOf(row.result?.content);
    if (!original && exitCode !== undefined && explicitExit === undefined && output !== undefined) {
      const footer = EXIT_FOOTER.exec(output);
      if (footer) output = output.slice(0, footer.index);
    }
  }
  return { shell, prompt, command: str(details.command) ?? str(args.command), cwd,
    target: str(record(details.remote).target) ?? remote?.[1], status: status === "failed" ? status : str(details.status) ?? status,
    elapsedMs: durationMs,
    exitCode, output, error: str(details.error),
    truncated: details.truncated ? true : structured.truncated === true || undefined };
}
