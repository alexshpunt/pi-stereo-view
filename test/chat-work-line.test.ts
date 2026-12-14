import { describe, expect, test } from "vitest";
import { formatWorkDuration, workDotFrame, workDurationCells, WorkLineClock } from "../herdr/mods/stereo-view/chat-work-line-model.js";
// @ts-expect-error The native view is JavaScript loaded by Herdr.
import { renderWorkLine, WorkDigitMetrics } from "../herdr/mods/stereo-view/chat-work-line.js";
import { Element, defaultTypography } from "./fixtures/rpc-gui-v2-renderer-host.ts";

describe("work duration", () => {
  test.each([
    [-1, "0s"], [0, "0s"], [3999, "3s"], [59000, "59s"],
    [60000, "1m 00s"], [252000, "4m 12s"], [3599000, "59m 59s"],
    [3600000, "1h 00m 00s"], [3725000, "1h 02m 05s"], [36000000, "10h 00m 00s"],
  ])("formats %i milliseconds as %s", (duration, expected) => {
    expect(formatWorkDuration(duration)).toBe(expected);
  });

  test("separates each changing digit from the units and spaces", () => {
    const cells = workDurationCells(3725000);
    expect(cells.map(cell => cell.text).join("")).toBe("1h 02m 05s");
    expect(cells.filter(cell => cell.digit).map(cell => cell.text)).toEqual(["1", "0", "2", "0", "5"]);
  });
});

test("dots fade in turn at rest and hop only on hover", () => {
  const rest = workDotFrame(490, false);
  expect(rest[0].opacity).toBeCloseTo(1);
  expect(rest[1].opacity).toBeGreaterThan(rest[2].opacity);
  expect(rest.every(dot => dot.lift === 0)).toBe(true);
  expect(workDotFrame(300, true)[0].lift).toBeCloseTo(3);
});

test("the shared clock does no work while hidden and cancels on disposal", () => {
  let time = 0;
  let calls = 0;
  let pending: (() => void) | undefined;
  let cancels = 0;
  const clock = new WorkLineClock({
    now: () => time,
    wake: () => { calls++; },
    after: (delay: number, callback: () => void) => {
      expect(delay).toBe(200);
      pending = callback;
      return { cancel: () => { pending = undefined; cancels++; } };
    },
  });
  expect(pending).toBeUndefined();
  clock.setActive(true);
  expect(calls).toBe(1);
  time = 200;
  pending?.();
  expect(calls).toBe(2);
  expect(clock.frame()).toBe(200);
  clock.setActive(false);
  expect(cancels).toBe(1);
  expect(pending).toBeUndefined();
  clock.setActive(true);
  clock.dispose();
  expect(cancels).toBe(2);
  expect(pending).toBeUndefined();
});

test("work disclosure owns input and shows its original body only when open", () => {
  const metrics = new WorkDigitMetrics(() => {});
  let toggles = 0;
  const body = new Element("body");
  const props = {
    id: "turn-1", label: "Worked for", milliseconds: 12000, live: false, open: false, hovered: false, frame: 0,
    t: { background: "#fff", foreground: "#111", muted: "#888", accent: "#00f", surface: "#eee" },
    role: defaultTypography.roles["chrome.tab"], semibold: 600, metrics, focus: null,
    onHover: () => {}, onToggle: () => { toggles++; }, body, inBubble: true,
  };
  const closed = renderWorkLine(props) as Element;
  expect([...closed.walk()]).not.toContain(body);
  const heading = closed.byId("chat-work-turn-1");
  heading.fire("on_click");
  heading.fire("on_key_down", { key: "enter" }, { stop_propagation() {} });
  expect(toggles).toBe(2);
  const open = renderWorkLine({ ...props, open: true }) as Element;
  expect([...open.walk()]).toContain(body);
  expect(open.byId("chat-work-turn-1").styles.get("tab_stop")).toEqual([true]);
});

test("the timer uses the widest measured digit and resets on font changes", () => {
  const metrics = new WorkDigitMetrics(() => {});
  const role = defaultTypography.roles["chrome.tab"];
  const key = metrics.select(role, 600);
  for (let digit = 0; digit < 10; digit++) metrics.record(key, String(digit), 5 + digit / 10);
  expect(metrics.width()).toBe(5.9);
  metrics.select({ ...role, sizeDip: role.sizeDip + 1 }, 600);
  metrics.record(key, "0", 50);
  expect(metrics.width()).toBeUndefined();
});
