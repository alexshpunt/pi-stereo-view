export function formatWorkDuration(milliseconds: number): string;
export function workDurationCells(milliseconds: number): Array<{ text: string; digit: boolean }>;
export function workDotFrame(milliseconds: number, hovered: boolean): Array<{ opacity: number; lift: number }>;

export class WorkLineClock {
  constructor(options: {
    after: (milliseconds: number, callback: () => void) => { cancel(): void };
    wake: () => void;
    now?: () => number;
  });
  setActive(active: boolean): void;
  frame(): number;
  dispose(): void;
}
