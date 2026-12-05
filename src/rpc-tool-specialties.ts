import type { ContentBlock, ToolRow, ToolStatus } from "./rpc-preview-history.ts";
import type { NestedRow, ToolTree } from "./rpc-preview-nested.ts";
import { singleLine } from "./tool-description.ts";

const record = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : {};
const str = (value: unknown) => typeof value === "string" ? value : undefined;
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const int = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
const textOf = (blocks: readonly ContentBlock[] | undefined) => blocks
  ?.filter(block => block.type === "text").map(block => block.text ?? "").join("\n");

export function scriptSource(row: ToolRow) { return str(record(row.originalArgs ?? row.args).code); }

export type SpecializedPart = { kind: "text" | "console" | "error"; text: string } | { kind: "image"; block: ContentBlock };
const header = /^Script (completed|failed)\nWall time \d+(?:\.\d+)? seconds\nOutput:\n$/;
const marker = /^==> text (\d+)\/(\d+) <==\n/gm;

/** Decode only markers emitted by the native formatter. The return value has no surviving tag. */
export function codemodeOutput(content: readonly ContentBlock[] = []): SpecializedPart[] {
  const match = content[0]?.type === "text" ? header.exec(content[0].text ?? "") : null;
  const blocks = (match ? content.slice(1) : content).map(block => ({ ...block }));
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
  const parts: SpecializedPart[] = [];
  for (const block of blocks) {
    if (block.type === "image") { parts.push({ kind: "image", block }); continue; }
    if (block.type !== "text" || !block.text) continue;
    const text = block.text;
    const items = numbered ? [...text.matchAll(marker)] : [];
    if (!items.length) { parts.push({ kind: "text", text }); continue; }
    if (items[0]!.index) parts.push({ kind: "text", text: text.slice(0, items[0]!.index).replace(/\n$/, "") });
    items.forEach((item, i) => {
      const next = items[i + 1];
      // The newline before the next marker is the native separator.
      const end = next ? next.index - 1 : text.length;
      parts.push({ kind: "text", text: text.slice(item.index + item[0].length, end) });
    });
  }
  if (consoleOutput !== undefined) parts.push({ kind: "console", text: consoleOutput });
  if (error !== undefined) parts.push({ kind: "error", text: error });
  return parts;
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
      const match = EXIT_FOOTER.exec(last.length > 64 ? last.slice(-64) : last);
      if (match) exitCode = int(Number(match[1]));
    }
  }
  // Older recordings can omit isError even though the runner reports failure.
  const status: ToolStatus = exitCode !== undefined && exitCode !== 0 ? "failed" : row.status;
  return { details, structured, family, output, durationMs, exitCode, explicitExit, status };
}

export type ToolCallHeader = { status: ToolStatus; hint: string; durationMs?: number; exitCode?: number };

/** A bounded, single-line projection of the retained arguments. Put supplied
 * options first so a long primary value cannot hide all of them. */
export function toolCallHeader(row: ToolRow): ToolCallHeader {
  const terminal = shellResult(row);
  const input = row.originalArgs ?? row.args;
  const args = record(input);
  const preview = (value: string, limit: number) => singleLine(value.slice(0, limit + 1)).slice(0, limit);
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
  return { status: terminal?.status ?? row.status, hint: parts.filter(Boolean).join(" · ").slice(0, HEADER_BUDGET),
    durationMs: terminal?.durationMs ?? row.durationMs, exitCode: terminal?.exitCode };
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
