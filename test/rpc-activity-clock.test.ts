import { expect, test } from "vitest";
import { activityClockParts, CLOCK_INK_PAD, CLOCK_TO_FOLD_GAP, renderActivityClock } from "../herdr/mods/stereo-view/rpc-activity-clock.js";

type Ink = { text: string; padding: number };
type Clock = { digits: string; approximate: boolean };
type Pill = { clock: Clock; right: number; height: number };
type Slot = { height: number; sizingInk: Ink; overlay?: Pill };
type Element = Ink | Pill | Slot;

test("Activity clock rounds the same trailing field at both widths", () => {
  // Match the final digits as well as the font; different glyphs need not
  // have the same right bearing, even when their tabular advances match.
  const [fullHead, fullTail] = activityClockParts("08:25:25");
  const [compactHead, compactTail] = activityClockParts("08:25");
  expect([fullHead, compactHead]).toEqual(["08:25", "08"]);
  expect(fullTail).toBe(":25");
  expect(compactTail).toBe(fullTail);
});

test.each([
  { compact: true, sample: "00:00", visible: "18:01" },
  { compact: false, sample: "Sep 30 00:00:00", visible: "18:01:38" },
])("Activity time stays tight at compact=$compact", ({ compact, sample, visible }) => {
  for (const height of [24, 27, 40]) {
    const render = {
      sizingInk: (text: string): Ink => ({ text, padding: CLOCK_INK_PAD }),
      pill: (clock: Clock, right: number): Pill => ({ clock, right, height }),
      slot: (h: number, sizingInk: Element, overlay?: Element): Slot => ({
        height: h,
        sizingInk: sizingInk as Ink,
        overlay: overlay as Pill | undefined,
      }),
    };
    for (const clock of ["", "18:01:38", "~18:01:38"]) {
      const row = renderActivityClock<Element>(render, compact, clock, height) as Slot;
      // Exact, approximate and undisplayed timestamps all reserve only the digits and painted padding.
      expect(row.sizingInk).toEqual({ text: sample, padding: 2 });
      expect(row.height).toBe(height);
      expect(row.overlay).toEqual(clock ? {
        clock: { digits: visible, approximate: clock.startsWith("~") },
        right: -4,
        height,
      } : undefined);
      expect(row.sizingInk.padding + CLOCK_TO_FOLD_GAP).toBe(8);
    }
  }
});
