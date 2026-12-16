import { afterEach, expect, test, vi } from "vitest";
import { defaultTypography, type Element } from "./fixtures/rpc-gui-v2-renderer-host.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", () => ({
  closeOverlay: () => {}, openOverlay: () => 1, settings: () => ({ zoom: 1 }),
  theme: () => ({ background: "#fff", foreground: "#111", muted: "#777", border: "#ddd", accent: "#06c", hover: "#eee" }),
  typography: () => defaultTypography,
}));
// @ts-expect-error The native mod is JavaScript.
import { ChatOverflowZoom } from "../herdr/mods/stereo-view/chat-overflow-zoom.js";

afterEach(() => vi.unstubAllGlobals());

test("expanded content leaves both scrollbar tracks outside the selectable text", () => {
  vi.stubGlobal("window", { viewport_size: () => ({ width: 800, height: 600 }) });
  const host = { snapshot: { title: "Preview", text: "sample", formats: [] }, closed() {} };
  const zoom = new ChatOverflowZoom(1, host, { focus_handle: () => ({ release() {} }) });
  const root: Element = zoom.render();
  const panel = root.byId("chat-overflow-zoom");
  const body = panel.nodes.find((node): node is Element => typeof node !== "string" && [...node.walk()].some(child => child.identifier === "chat-zoom-scroll"))!;
  const scroll = body.byId("chat-zoom-scroll");
  const text = [...scroll.walk()].find(node => node.kind === "TextView.html")!;
  expect(text.styles.get("selectable")).toEqual([true]);
  expect(body.styles.get("pr")).toEqual([16]);
  expect(body.styles.get("pb")).toEqual([16]);
  const vertical = body.nodes.find(node => typeof node !== "string" && node.kind === "Scrollbar.vertical") as Element;
  const horizontal = body.nodes.find(node => typeof node !== "string" && node.kind === "Scrollbar.horizontal") as Element;
  expect(vertical.styles.get("w")).toEqual([16]);
  expect(vertical.styles.get("bottom")).toEqual([16]);
  expect(horizontal.styles.get("h")).toEqual([16]);
  expect(horizontal.styles.get("right")).toEqual([16]);
});
