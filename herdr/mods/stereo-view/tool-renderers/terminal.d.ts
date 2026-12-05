export function terminalRows(block: object, source: string, columns: number, tabStops?: boolean): string[];
export function changeRows(rows: { kind: string; text: string }[], columns: number): string[];
export function terminalCommandAction(commandWidth: number, viewportWidth: number, offset: number, target: number): {
  revealAt: number;
  position: number;
  masksText: boolean;
};
