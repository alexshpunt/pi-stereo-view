import { describe, expect, test } from "vitest";
import { formatWorkDuration, workDotFrame, workDurationCells, WorkLineClock } from "../herdr/mods/stereo-view/chat-work-line-model.js";
// @ts-expect-error The native view is JavaScript loaded by Herdr.
import { renderWorkLine, workLinePresentation, WorkDigitMetrics } from "../herdr/mods/stereo-view/chat-work-line.js";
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

test("a cut freezes the old work part and times the continuation from the cut", () => {
  const before = { state: "done", label: "worked", startedAt: 1000, duration: 180000 };
  const after = { state: "running", label: "working", startedAt: 181000 };
  expect(workLinePresentation(before, 200000)).toEqual({ live: false, label: "Worked for", milliseconds: 180000 });
  expect(workLinePresentation(after, 200000)).toEqual({ live: true, label: "Working for", milliseconds: 19000 });
  expect(workLinePresentation(after, 181500)).toEqual({ live: true, label: "Working", milliseconds: undefined });
  const finished = { ...after, state: "done", label: "worked", duration: 19000 };
  expect(workLinePresentation(finished, 500000).milliseconds + before.duration).toBe(199000);
});

test("work disclosure owns input and shows its original body only when open", () => {
  const metrics = new WorkDigitMetrics(() => {});
  let toggles = 0;
  const body = new Element("body");
  const props = {
    id: "turn-1", label: "Worked for", milliseconds: 12000, live: false, open: false, hovered: false, frame: 0,
    t: { background: "#fff", foreground: "#111", muted: "#888", accent: "#00f", surface: "#eee" },
    role: defaultTypography.roles["chrome.tab"], metrics, focus: null,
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

test("opened work frames offer shared view controls and a group-only whole override", () => {
  const body = new Element("body");
  const changes: string[] = [];
  let toggles = 0;
  let stopped = 0;
  const props = {
    id: "viewport", label: "Working", milliseconds: undefined, live: true, open: true, hovered: false, frame: 0,
    t: { background: "#fff", foreground: "#111", muted: "#888", accent: "#00f", surface: "#eee", border: "#ccc", hover: "#ddd" },
    role: defaultTypography.roles["chrome.tab"], metrics: new WorkDigitMetrics(() => {}), focus: null,
    onHover: () => {}, onToggle: () => { toggles++; }, body, inBubble: true,
    view: "window", effectiveView: "window", onViewChange: (view: string) => changes.push(view),
    onShowWhole: () => changes.push("this-whole"), onBackToStrip: () => changes.push("back"),
  };
  const view = renderWorkLine(props) as Element;
  expect([...view.walk()]).toContain(body);
  expect(view.byId("chat-work-viewport-frame").styles.has("border_1")).toBe(true);
  for (const mode of ["window", "whole", "strip"]) {
    const control = view.byId(`chat-work-viewport-view-${mode}`);
    expect(control.styles.has("tooltip")).toBe(true);
    control.fire("on_click", {}, { stop_propagation: () => { stopped++; } });
  }
  view.byId("chat-work-viewport-show-whole").fire("on_click", {}, { stop_propagation: () => { stopped++; } });
  view.byId("chat-work-viewport-collapse").fire("on_click", {}, { stop_propagation: () => { stopped++; } });
  expect(changes).toEqual(["window", "whole", "strip", "this-whole"]);
  expect(toggles).toBe(1);
  expect(stopped).toBe(5);
  expect([...view.byId("chat-work-viewport").walk()].some(node => node.kind === "svg")).toBe(false);

  const whole = renderWorkLine({ ...props, effectiveView: "whole" }) as Element;
  expect([...whole.walk()].some(node => node.identifier === "chat-work-viewport-show-whole")).toBe(false);
  const returned = renderWorkLine({ ...props, view: "strip", backToStrip: true }) as Element;
  returned.byId("chat-work-viewport-back-strip").fire("on_click", {}, { stop_propagation() {} });
  expect(changes.at(-1)).toBe("back");

  const closed = renderWorkLine({ ...props, open: false }) as Element;
  expect([...closed.walk()]).not.toContain(body);
  expect([...closed.walk()].some(node => node.identifier === "chat-work-viewport-frame")).toBe(false);
  expect([...closed.walk()].some(node => node.kind === "Button")).toBe(false);

  const pinned = renderWorkLine({ ...props, headerOnly: true, stuck: true }) as Element;
  expect(pinned.identifier).toBe("chat-work-viewport-sticky-header");
  expect(pinned.styles.has("border_b_1")).toBe(true);
  expect([...pinned.walk()]).not.toContain(body);
  pinned.byId("chat-work-viewport-sticky-collapse").fire("on_click", {}, { stop_propagation() {} });
  expect(toggles).toBe(2);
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

test("duration uses the label font and equal-width digit cells", () => {
  const role = defaultTypography.roles["chrome.tab"];
  const metrics = new WorkDigitMetrics(() => {});
  const key = metrics.select(role, role.weight);
  for (let digit = 0; digit < 10; digit++) metrics.record(key, String(digit), 5 + digit / 10);
  const view = renderWorkLine({
    id: "font", label: "Worked for", milliseconds: 12000, live: false, open: false, hovered: false, frame: 0,
    t: { background: "#fff", foreground: "#111", muted: "#888", accent: "#00f", surface: "#eee" },
    role, metrics, focus: null, onHover: () => {}, onToggle: () => {}, body: new Element("body"), inBubble: true,
  }) as Element;
  const heading = view.byId("chat-work-font");
  const label = [...heading.walk()].find(node => node.nodes.includes("Worked for "))!;
  const durationRow = heading.nodes.find(node => node instanceof Element && node.nodes.some(child =>
    child instanceof Element && child.nodes.includes("s"))) as Element;
  const cells = durationRow.nodes.filter((node): node is Element => node instanceof Element);
  expect(cells).toHaveLength(3);
  for (const cell of cells.slice(0, 2)) {
    expect(cell.styles.get("w")).toEqual([5.9]);
    expect(cell.styles.has("justify_center")).toBe(true);
  }
  const ink = cells.map(cell => cell.nodes.find(node => node instanceof Element) ?? cell) as Element[];
  expect(ink.map(node => node.nodes[0])).toEqual(["1", "2", "s"]);
  for (const node of ink) {
    for (const style of ["font_family", "font_weight", "text_size", "line_height"]) {
      expect(node.styles.get(style)).toEqual(label.styles.get(style));
    }
    expect(node.styles.has("italic")).toBe(false);
  }
});

test("live dots are round, three DIP, and rise to the text baseline", () => {
  const role = defaultTypography.roles["chrome.tab"];
  const view = renderWorkLine({
    id: "dots", label: "Thinking", milliseconds: undefined, live: true, open: false, hovered: false, frame: 0,
    t: { background: "#fff", foreground: "#111", muted: "#888", accent: "#00f", surface: "#eee" },
    role, metrics: new WorkDigitMetrics(() => {}), focus: null,
    onHover: () => {}, onToggle: () => {}, body: new Element("body"), inBubble: true,
  }) as Element;
  const heading = view.byId("chat-work-dots");
  expect(heading.styles.has("items_baseline")).toBe(true);
  const row = [...heading.walk()].find(node => node.nodes.filter(child =>
    child instanceof Element && child.styles.has("rounded_full")).length === 3)!;
  expect(row.styles.has("items_baseline")).toBe(true);
  expect(row.styles.get("gap")).toEqual([2.5]);
  for (const dot of row.nodes as Element[]) {
    expect(dot.styles.get("size")).toEqual([3]);
    expect(dot.styles.has("rounded_full")).toBe(true);
    expect(dot.styles.get("top")).toEqual([-3]);
  }
});

test("the open disclosure follows the live dots without moving them", () => {
  const role = defaultTypography.roles["chrome.tab"];
  const props = {
    id: "order", label: "Working for", milliseconds: 17000, live: true, hovered: false, frame: 0,
    t: { background: "#fff", foreground: "#111", muted: "#888", accent: "#00f", surface: "#eee" },
    role, metrics: new WorkDigitMetrics(() => {}), focus: null,
    onHover: () => {}, onToggle: () => {}, body: new Element("body"), inBubble: true,
  };
  const heading = (open: boolean) => (renderWorkLine({ ...props, open }) as Element).byId("chat-work-order");
  const closed = heading(false);
  const expanded = heading(true);
  const children = (node: Element) => node.nodes.filter((child): child is Element => child instanceof Element);
  const hasFold = (node: Element) => [...node.walk()].some(child => child.kind === "svg");
  const closedChildren = children(closed);
  const openChildren = children(expanded);
  expect(closedChildren.some(hasFold)).toBe(false);
  expect(openChildren.findIndex(hasFold)).toBe(openChildren.length - 1);
  const dots = openChildren.at(-2)!;
  const fold = openChildren.at(-1)!;
  const timer = openChildren.at(-3)!;
  const timerText = [...timer.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string")).join("");
  expect(timerText).toContain("17");
  expect([...dots.walk()].filter(node => node.styles.has("rounded_full"))).toHaveLength(3);
  expect(dots.snapshot()).toBe(closedChildren.at(-1)!.snapshot());
  expect(dots.styles.get("ml")).toEqual(closedChildren.at(-1)!.styles.get("ml"));
  expect(fold.styles.get("ml")).toEqual(dots.styles.get("ml"));
  expect(expanded.styles.has("items_baseline")).toBe(true);
  expect(fold.styles.get("top")).toEqual([-5]);
});
