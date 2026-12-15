export type ToolCopyParts = { name: string; command: string; output: string };
export type WorkCopyMember = { id: string; kind: string; name?: string; sourceId?: string };
export function toolCopyParts(name: string, source: string): ToolCopyParts;
export function formatToolCopy(parts: ToolCopyParts, format: "command" | "output" | "markdown"): string;
export function formatWorkCopy(members: readonly WorkCopyMember[], format: "markdown" | "commands",
  read: (member: WorkCopyMember) => Promise<string>): Promise<string>;
