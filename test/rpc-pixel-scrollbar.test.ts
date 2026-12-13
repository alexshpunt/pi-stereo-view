import { describe, expect, it } from "vitest";
import type { Element } from "./fixtures/rpc-gui-v2-renderer-host.ts";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { paintLogicalScrollbar } from "../herdr/mods/stereo-view/rpc-logical-scroll.js";

function history(total: number, viewport: number) {
  let height = total;
  let offset = 0;
  const timers: (() => void)[] = [];
  const column = {
    id: "history", starts: [0, total], follow: false,
    scroll: {
      content_size: () => ({ height }), viewport_size: () => ({ height: viewport }),
      offset: () => ({ y: offset }),
    },
  };
  const view = {
    activity: column, closed: false, historyLoadComplete: true, bodyRole: () => ({ lineHeightDip: 20 }),
    cx: { timer: { after: (_ms: number, fn: () => void) => timers.push(fn) } },
    wake() {}, logScroll() {}, setColumnFollow: (_column: unknown, follow: boolean) => { column.follow = follow; },
    scrollColumnTo: (_column: unknown, target: number) => { offset = Math.max(0, Math.min(height - viewport, target)); },
  };
  const render = () => paintLogicalScrollbar(view, column, { muted: "#888" }, viewport) as Element;
  const thumb = () => {
    const node = render().nodes[0] as Element;
    return { top: node.styles.get("top")![0] as number, size: node.styles.get("h")![0] as number };
  };
  return { column, render, thumb, setOffset: (value: number) => { offset = value; },
    setHeight: (value: number) => { height = value; }, finishGesture: () => { for (const fn of timers.splice(0)) fn(); } };
}

describe("history scrollbar", () => {
  it("represents pixel length and position throughout a tall final message, including the last step", () => {
    const viewport = 400, total = 2200;
    const h = history(total, viewport);
    const offsets = [200, 600, 1000, 1799, 1800];
    const thumbs = offsets.map(offset => { h.setOffset(offset); return h.thumb(); });
    for (const [i, thumb] of thumbs.entries()) {
      expect(thumb.size).toBeCloseTo(viewport * viewport / total);
      expect(thumb.top).toBeCloseTo((viewport - thumb.size) * offsets[i] / (total - viewport));
      if (i) expect(thumb.top).toBeGreaterThan(thumbs[i - 1].top);
    }
    expect(thumbs.at(-1)!.top).toBeCloseTo(viewport - thumbs[0].size);
  });

  it("maps dragging across one taller-than-viewport message to its pixel offset", () => {
    const h = history(2000, 400);
    const rail = h.render();
    const down = rail.handlers.get("on_mouse_down")!;
    const move = rail.handlers.get("on_window_mouse_move")!;
    down({ local_position: { y: 40 }, position: { y: 40 } }, { stop_propagation() {} });
    move({ position: { y: 200 }, pressed_button: "left" });
    expect(h.column.scroll.offset().y).toBeCloseTo(800);
    expect(h.thumb().top).toBeCloseTo(160);
    move({ position: { y: 360 }, pressed_button: "left" });
    expect(h.column.scroll.offset().y).toBeCloseTo(1600);
    expect(h.column.follow).toBe(true);
  });

  it.each(["wheel", "drag"])("holds thumb length while row heights change during a %s gesture", (gesture: string) => {
    const h = history(2000, 400);
    const rail = h.render();
    const before = h.thumb().size;
    if (gesture === "wheel") rail.handlers.get("on_scroll_wheel")!({ delta: { y: -50 } });
    else rail.handlers.get("on_mouse_down")!({ local_position: { y: 40 }, position: { y: 40 } }, { stop_propagation() {} });
    h.setHeight(3000);
    expect(Math.abs(h.thumb().size - before)).toBeLessThanOrEqual(1);
    if (gesture === "drag") rail.handlers.get("on_window_mouse_up")!();
    h.finishGesture();
    expect(h.thumb().size).toBeCloseTo(400 * 400 / 3000);
  });
});
