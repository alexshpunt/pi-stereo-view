export const CLOCK_INK_PAD: number;
export const CLOCK_FOCUS_OFFSET: number;
export const CLOCK_FOCUS_STROKE: number;
export const CLOCK_OUTSET: number;
export const CLOCK_TO_FOLD_GAP: number;
export function activityClockSample(compact: boolean): string;
export function activityClockParts(digits: string): [leading: string, trailing: string];
export function renderActivityClock<Element extends object>(render: {
  slot: (height: number, sizingInk: Element, overlay?: Element) => Element;
  sizingInk: (sample: string) => Element;
  pill: (clock: { digits: string; approximate: boolean }, right: number) => Element;
}, compact: boolean, clock: string, height: number): Element;
