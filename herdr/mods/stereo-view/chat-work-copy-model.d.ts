export type ToolCopyKind = "command" | "path" | "query" | "arguments";
export type ToolCopyParts = { name: string; command: string; output: string; main: string; kind: ToolCopyKind };
export type WorkCopyMember = { id: string; kind: string; name?: string; sourceId?: string };
export function toolCopyKind(name: string): ToolCopyKind;
export function toolCopyFormats(name: string): { id: "main" | "output" | "markdown"; label: string }[];
export function toolCopyParts(name: string, source: string): ToolCopyParts;
export function formatToolCopy(parts: ToolCopyParts, format: "main" | "command" | "output" | "markdown"): string;
export function formatWorkCopy(members: readonly WorkCopyMember[], format: "markdown" | "commands",
  read: (member: WorkCopyMember) => Promise<string>): Promise<string>;
