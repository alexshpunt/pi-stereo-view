export interface SemanticLine { ansi: string; continuation: string; background?: string; minWidth?: number }
export interface SemanticRun { text: string; fg?: string | { ansi: number }; bg?: string | { ansi: number }; bold?: boolean; italic?: boolean; underline?: boolean; dim?: boolean; inverse?: boolean; link?: string }
export interface SemanticRow { text: string; runs: SemanticRun[]; background?: string; start: number; end: number; prefixCells: number }
export function wrapSemanticLines(lines: readonly SemanticLine[], cols: number): SemanticRow[];
