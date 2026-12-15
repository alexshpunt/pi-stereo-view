import { describe, expect, test } from "vitest";
// @ts-expect-error Herdr loads the native view as JavaScript.
import { renderWorkStrip, WorkStripView } from "../herdr/mods/stereo-view/chat-work-strip-render.js";
import { base, Element, kit } from "./fixtures/rpc-gui-v2-renderer-host.ts";

function fixture() {
  let time = 0;
  let wakeCount = 0;
  let timer: { at: number; callback: () => void } | undefined;
  const state = new WorkStripView({
    now: () => time, scale: () => 1, wake: () => { wakeCount++; },
    after: (delay: number, callback: () => void) => {
      const task = { at: time + delay, callback };
      timer = task;
      return { cancel: () => { if (timer === task) timer = undefined; } };
    },
  });
  const selected: string[] = [];
  const render = (ids: string[], activity = "same") => renderWorkStrip({ div: kit.div, v_flex: base.v_flex }, state, {
    id: "turn", items: ids.map(id => ({ id, element: new Element("item", [id]) })),
    activity, lineHeight: 20, gap: 0, onSelect: (id: string) => selected.push(id),
  }) as Element;
  const tick = (at: number) => {
    time = at;
    if (timer && timer.at <= at) { const task = timer; timer = undefined; task.callback(); }
  };
  return { state, render, tick, selected, wakes: () => wakeCount, timer: () => timer };
}

describe("live work strip", () => {
  test("grows to six lines and clips older content from the top", () => {
    const f = fixture();
    const short = f.render(["a", "b", "c"]);
    expect(short.styles.get("h")).toEqual([60]);
    const full = f.render(["a", "b", "c", "d", "e", "f", "g", "h"]);
    expect(full.styles.get("h")).toEqual([120]);
    expect(full.byId("chat-work-strip-turn-content").styles.get("top")).toEqual([-40]);
    f.state.dispose();
  });

  test("keeps its full height while differently sized work arrives", () => {
    const f = fixture();
    const ids = ["a", "b", "c", "d", "e", "f"];
    for (const id of ids) f.state.measure(id, { height: id === "a" ? 40 : 20 });
    expect(f.render(ids).styles.get("h")).toEqual([140]);

    const next = [...ids, "g"];
    expect(f.render(next).styles.get("h")).toEqual([140]);
    f.state.measure("g", { height: 20 });
    expect(f.render(next).styles.get("h")).toEqual([140]);
    const after = [...next, "h"];
    expect(f.render(after).styles.get("h")).toEqual([140]);
    f.state.measure("h", { height: 40 });
    expect(f.render(after).styles.get("h")).toEqual([140]);
    f.state.dispose();
  });

  test("trims exactly the visible part of the oldest row and retains the newest", () => {
    const f = fixture();
    const ids = ["a", "b", "c", "d", "e", "f", "g"];
    for (const id of ids.slice(0, 6)) f.state.measure(id, { height: 20 });
    f.render(ids.slice(0, 6));
    let strip = f.render(ids);
    // The first visible row has only 20 DIP visible after the top clip.
    strip.byId("chat-work-strip-turn-item-b").fire("on_size_change", { height: 30 });
    strip = f.render(ids);
    expect(strip.styles.get("h")).toEqual([120]);
    f.tick(5000);
    strip = f.render(ids);
    expect(strip.styles.get("h")).toEqual([120]);
    f.tick(5225);
    strip = f.render(ids);
    expect(strip.styles.get("h")?.[0]).toBeCloseTo(110);
    expect(strip.byId("chat-work-strip-turn-item-b").styles.get("opacity")?.[0]).toBeCloseTo(0.5);
    f.tick(5450);
    strip = f.render(ids);
    expect(strip.styles.get("h")).toEqual([100]);
    expect([...strip.walk()].some(node => node.identifier === "chat-work-strip-turn-item-b")).toBe(false);
    expect(strip.byId("chat-work-strip-turn-item-g")).toBeDefined();
    f.state.dispose();
  });

  test("hover holds the trim clock and clicking an item opens that item", () => {
    const f = fixture();
    const ids = ["a", "b"];
    let strip = f.render(ids);
    f.tick(4000);
    strip.fire("on_hover", true);
    expect(f.timer()).toBeUndefined();
    f.tick(10000);
    strip = f.render(ids);
    expect(strip.styles.get("h")).toEqual([40]);
    strip.byId("chat-work-strip-turn-item-b").fire("on_click", {}, { stop_propagation() {} });
    expect(f.selected).toEqual(["b"]);
    strip.fire("on_hover", false);
    f.tick(11000);
    strip = f.render(ids);
    f.tick(11225);
    strip = f.render(ids);
    expect(strip.styles.get("h")?.[0]).toBeCloseTo(30);
    f.state.dispose();
  });

  test("new streamed text interrupts a fade and restarts the quiet interval", () => {
    const f = fixture();
    const ids = ["a", "b", "c"];
    f.render(ids);
    f.tick(5000);
    f.render(ids);
    f.tick(5225);
    expect(f.render(ids).styles.get("h")?.[0]).toBeCloseTo(50);
    const renewed = f.render(ids, "updated");
    expect(renewed.styles.get("h")).toEqual([60]);
    expect(f.timer()?.at).toBe(10225);
    f.state.dispose();
    expect(f.timer()).toBeUndefined();
  });
});
