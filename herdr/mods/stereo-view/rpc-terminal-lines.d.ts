export function cellWidth(codePoint: number): number;
export function textWidth(text: string): number;
export function wrapLine(line: string, cols: number): string[];
export class TerminalTranscript {
  constructor(options?: { maxChars?: number });
  readonly lines: string[];
  readonly head: number;
  readonly chars: number;
  readonly dropped: number;
  readonly revision: number;
  readonly lineCount: number;
  readonly current: string;
  append(text: string): boolean;
  prepend(text: string, cols: number): number;
  rowCount(cols: number): number;
  rowAt(index: number, cols: number): string;
  text(): string;
}
