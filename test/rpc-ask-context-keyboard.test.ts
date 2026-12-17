import { describe, expect, test, vi } from "vitest";
import { Element, defaultTypography, renderInHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
// @ts-expect-error The native mod ships as JavaScript.
import { contextViewport } from "../herdr/mods/stereo-view/rpc-ask-context-viewport.js";
// @ts-expect-error The native mod ships as JavaScript.
import { askFocusKeys } from "../herdr/mods/stereo-view/rpc-ask-form.js";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

describe("question context keyboard access", () => {
  test("the form creates a focus handle for its context", () => {
    expect(askFocusKeys({ questions: [{ options: [] }] })).toContain("rpc-ask-context-reader");
  });
  test("context is a tab stop and scrolls with the keyboard", () => {
    let offset = 0;
    const scroll = {
      offset: () => ({ x: 0, y: offset }),
      viewport_size: () => ({ width: 300, height: 100 }),
      content_size: () => ({ width: 300, height: 500 }),
      set_offset: (point: { y: number }) => { offset = point.y; },
    };
    const controller = { after: (_delay: number, fn: () => void) => fn(), wake: vi.fn() };
    const ctx = {
      t: { background: "#fff", foreground: "#000", muted: "#777" },
      flow: { flowId: "flow" }, controller, contextScroll: scroll, typography: defaultTypography,
      lineHeight: 20, palette: { form: "#eee" }, ring: { accent: "#000" }, peekMeasureId: (id: string) => id,
      text: () => new Element("div"), track: (element: Element, id: string) => {
        element.styles.set("track_focus", [id]);
        element.styles.set("tab_stop", [true]);
        return element;
      },
    };
    const tree = renderInHost(() => contextViewport(ctx, { id: "q", context: "Context" }, "reader") as Element);
    const reader = tree.byId("reader");
    expect(reader.styles.get("track_focus")).toBeDefined();
    expect(reader.styles.get("tab_stop")).toEqual([true]);
    const stop = vi.fn();
    reader.fire("on_key_down", { key: "pagedown" }, { stop_propagation: stop });
    expect(offset).toBe(100);
    expect(stop).toHaveBeenCalled();
    reader.fire("on_key_down", { key: "down" }, { stop_propagation: stop });
    expect(offset).toBe(120);
    reader.fire("on_key_down", { key: "up" }, { stop_propagation: stop });
    expect(offset).toBe(100);
    reader.fire("on_key_down", { key: "end" }, { stop_propagation: stop });
    expect(offset).toBe(400);
    reader.fire("on_key_down", { key: "home" }, { stop_propagation: stop });
    expect(offset).toBe(0);
  });
});
