type Kind = "plain" | "chip" | "code" | "json" | "markdown" | "terminal" | "diff" | "image";
interface Block { kind: Kind; text?: string; language?: string; label?: string; field?: string; fieldTitle?: string; command?: boolean; path?: boolean; verbatim?: boolean; numbered?: boolean; rows?: { kind: string; text: string }[]; bitmap?: unknown }
interface Details { arguments: Block[]; output: Block[]; details?: Block; hasResult: boolean; truncated: boolean }
interface Result { args?: unknown; content?: { type: string; text?: string; bitmap?: unknown }[]; details?: unknown; truncated?: boolean; excerpt?: string }
export function toolProfile(name: string): string;
export function detectText(text: string, options?: { mode?: string; language?: string }): Block;
export function describeToolDetails(name: string, result: Result, failed?: boolean): Details;
export function detailsFor(row: { id: string; name: string; status?: string }, result: Result): { id: string; model: Details };
