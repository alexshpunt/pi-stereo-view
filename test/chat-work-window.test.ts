import { describe, expect, test } from "vitest";
// @ts-expect-error Native renderer modules are JavaScript.
import { WorkWindow, renderWorkWindow } from "../herdr/mods/stereo-view/chat-work-window.js";
import { base, Element, kit, defaultTypography, setScrollChange } from "./fixtures/rpc-gui-v2-renderer-host.ts";

function handle() {
  const writes: number[] = [];
  let released = false;
  return { writes, get released() { return released; },
    set_offset({ y }: { x: number; y: number }) { writes.push(y); },
    release() { released = true; },
  };
}
function geometry(offset: number, content: number, viewport = 200) {
  return { offset: { x: 0, y: offset }, content_size: { width: 400, height: content }, viewport_size: { width: 400, height: viewport } };
}

describe("work Window", () => {
  test("follows content growth until the reader scrolls up, then counts and resumes", () => {
    const scroll = handle();
    const window = new WorkWindow(scroll, () => {});
    window.update(["one", "two"], true);
    window.observe(geometry(0, 400));
    expect(scroll.writes).toEqual([200]);
    window.observe(geometry(200, 400));
    window.observe(geometry(150, 400));
    expect(window.follow).toBe(false);
    window.update(["one", "two", "three", "four"], true);
    window.observe(geometry(150, 500));
    expect(scroll.writes).toEqual([200]);
    expect(window.unseen).toBe(2);
    window.resume();
    expect(scroll.writes).toEqual([200, 300]);
    expect(window.follow).toBe(true);
    expect(window.unseen).toBe(0);
    window.dispose();
    expect(scroll.released).toBe(true);
  });

  test("reader movement wins over concurrent growth and clamping does not disengage follow", () => {
    const scroll = handle();
    const window = new WorkWindow(scroll, () => {});
    window.observe(geometry(0, 400));
    window.observe(geometry(200, 400));
    window.observe(geometry(150, 500));
    expect(window.follow).toBe(false);
    expect(scroll.writes).toEqual([200]);
    window.resume();
    window.observe(geometry(300, 500));
    window.observe(geometry(200, 400));
    expect(window.follow).toBe(true);
  });

  test("opening an item from Strip waits for layout and scrolls to its measured position", () => {
    const scroll = handle();
    const window = new WorkWindow(scroll, () => {});
    window.update(["one", "two", "three"], true);
    window.select("three");
    window.measure("one", 30, 3);
    window.measure("two", 40, 3);
    expect(scroll.writes).toEqual([]);
    window.observe(geometry(0, 400));
    expect(scroll.writes).toEqual([76]);
    expect(window.follow).toBe(false);
  });
  test("renders an intrinsic clipped scroller, scrollbar and new-items button", () => {
    setScrollChange(true);
    const scroll = handle();
    const window = new WorkWindow(scroll, () => {});
    window.update(["one"], true);
    window.observe(geometry(0, 400));
    window.observe(geometry(200, 400));
    window.observe(geometry(150, 400));
    window.update(["one", "two"], true);
    const body = new Element("body");
    const result = renderWorkWindow({ div: kit.div, Button: base.Button, Scrollbar: base.Scrollbar }, window,
      { id: "sample", body, maxHeight: 180, theme: { foreground: "#111", background: "#fff", muted: "#888", surface: "#eee" }, role: defaultTypography.roles["chat.body"] }) as Element;
    const viewport = result.byId("chat-work-window-sample");
    expect(viewport.styles.get("max_h")).toEqual([180]);
    expect(viewport.styles.has("overflow_y_scroll")).toBe(true);
    // The full row, including hover fill and copy actions, must end before the App track.
    expect(result.styles.get("pr")).toEqual([16]);
    expect([...viewport.walk()]).toContain(body);
    result.byId("chat-work-new-sample").fire("on_click", {}, { stop_propagation() {} });
    expect(scroll.writes.at(-1)).toBe(200);
    setScrollChange(false);
  });
});
