import { afterEach, expect, test, vi } from "vitest";
import { Element, setScrollChange, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);

// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcStartupView } from "../herdr/mods/stereo-view/rpc-startup-view.js";

const theme = { background: "#101010", muted: "#aaaaaa", surface: "#222222", hover: "#333333", accent: "#ffffff" };
const storage = { getItem: () => null, setItem: () => {} };

function fixture() {
  vi.stubGlobal("window", windowHost);
  const wake = vi.fn();
  const view = new RpcStartupView(viewContext(), "test", wake, () => {}, () => {});
  view.tabScroll.set_offset = () => {};
  view.open = true;
  view.details = true;
  view.tab = -1;
  view.data = {};
  const render = () => view.render(theme, 12, storage, false) as Element;
  return { view, wake, render };
}

function fades(root: Element) {
  return [...root.walk()].filter(node => node.kind === "paint_path").map(node =>
    node.styles.has("left_0") ? "start" : "end");
}

function position(x: number, content = 300, viewport = 100) {
  return { offset: { x, y: 0 }, content_size: { width: content, height: 28 }, viewport_size: { width: viewport, height: 28 } };
}

afterEach(() => { setScrollChange(false); vi.unstubAllGlobals(); });

test("startup list keeps entries out of the overlay track", () => {
  const { view, render } = fixture();
  view.tab = 0;
  view.context = { complete: true, entries: [{ source: "context", name: "example" }] };
  expect(render().byId("rpc-startup-command-list").styles.get("pr")).toEqual([16]);
});

test("fades follow actual scroll geometry, including programmatic movement and resize", () => {
  setScrollChange(true);
  const { wake, render } = fixture();
  let root = render();
  const emit = (value: ReturnType<typeof position>) => root.byId("rpc-startup-tabs").fire("on_scroll_change", value);
  expect(fades(root)).toEqual([]);
  emit(position(0));
  expect(wake).toHaveBeenCalledTimes(1);
  root = render(); expect(fades(root)).toEqual(["end"]);
  emit(position(60));
  root = render(); expect(fades(root)).toEqual(["start", "end"]);
  emit(position(100));
  expect(wake).toHaveBeenCalledTimes(2);
  emit(position(200));
  root = render(); expect(fades(root)).toEqual(["start"]);
  emit(position(0, 100, 100));
  root = render(); expect(fades(root)).toEqual([]);
  expect(wake).toHaveBeenCalledTimes(4);
  expect(root.byId("rpc-startup-tabs").handlers.has("on_scroll_wheel")).toBe(false);
});


test("old hosts do not display stale fades when scroll change is unsupported", () => {
  setScrollChange(true);
  const { render } = fixture();
  let root = render();
  root.byId("rpc-startup-tabs").fire("on_scroll_change", position(40));
  expect(fades(render())).toEqual(["start", "end"]);
  setScrollChange(false, true);
  root = render();
  expect(root.byId("rpc-startup-tabs").handlers.has("on_scroll_change")).toBe(false);
  expect(fades(root)).toEqual([]);
});

test("keyboard reveal uses measured visible tab widths and keeps the fade clear", () => {
  setScrollChange(true);
  vi.stubGlobal("settings", () => ({ zoom: 2 }));
  const { view, render } = fixture();
  let x = 0;
  let viewport = 180;
  const setOffset = vi.fn((point: { x: number; y: number }) => { x = point.x; });
  const scrollItem = vi.fn();
  view.tabScroll = { offset: () => ({ x, y: 0 }), viewport_size: () => ({ width: viewport }),
    content_size: () => ({ width: 400 }), set_offset: setOffset, scroll_to_item: scrollItem };
  let root = render();
  const widths = [70, 80, 90, 75, 85]; // Extensions is absent.
  const ids = [0, 1, 2, 4, 5];
  ids.forEach((id, i) => root.byId(`rpc-startup-tab-${id}`).fire("on_size_change", { width: widths[i] * 2, height: 56 }));
  const key = (id: number, direction: string) => root.byId(`rpc-startup-tab-${id}`).fire("on_key_down", { key: direction }, { stop_propagation() {} });
  key(1, "right");
  expect(x).toBe(88); // 70 + 80 + 90 + 28 - 180
  key(2, "left");
  expect(x).toBe(42); // 70 - 28
  key(0, "left");
  expect(x).toBe(220); // Last tab reaches the true content edge.
  key(5, "right");
  expect(x).toBe(0); // First tab reaches the true start.
  viewport = 300;
  key(1, "right");
  expect(x).toBe(0); // Already clear; no needless movement.
  expect(scrollItem).not.toHaveBeenCalled();

  // A changed visible set uses the configured tab's actual width, not its index.
  view.data = { configured: { complete: true, entries: ["a"] } };
  root = render();
  root.byId("rpc-startup-tab-3").fire("on_size_change", { width: 120, height: 56 });
  viewport = 180;
  view.tabScroll.content_size = () => ({ width: 460 });
  key(3, "right");
  expect(x).toBe(223); // 70 + 80 + 90 + 60 + 75 + 28 - 180
});

test("partial host support retains the native item reveal", () => {
  setScrollChange(true);
  const { view, render } = fixture();
  const scrollItem = vi.fn();
  delete view.tabScroll.set_offset;
  view.tabScroll.scroll_to_item = scrollItem;
  view.tabFadeStart = true;
  view.tabFadeEnd = true;
  const root = render();
  expect(root.byId("rpc-startup-tabs").handlers.has("on_scroll_change")).toBe(false);
  expect(fades(root)).toEqual([]);
  root.byId("rpc-startup-tab-1").fire("on_key_down", { key: "right" }, { stop_propagation() {} });
  expect(scrollItem).toHaveBeenCalledWith(2);
});
