import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The renderer is JavaScript loaded by the native host.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { defaults } from "../src/preferences.ts";
import { Element, setHostTheme, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";

// Only the APIs supplied by Herdr's native host are substituted.
vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const theme = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };
const viewportHeight = 100;

function fixtureContext() {
  const afterLayout: Array<() => void> = [];
  const context = { ...viewContext(), timer: { after: (ms: number, callback: () => void) => {
    if (ms === 0) afterLayout.push(callback);
  } } };
  return { context, flushLayout: () => { for (const callback of afterLayout.splice(0)) callback(); } };
}

function broker() {
  let receive = (_line: string) => {};
  const stream = {
    onLine: (listener: typeof receive) => { receive = listener; },
    onExit: () => {},
    write: () => {},
    kill: () => {},
  };
  const send = (packet: object) => receive(JSON.stringify(packet));
  return {
    stream,
    publish() {
      const rows = Array.from({ length: 30 }, (_, i) => [
        { id: `u${i}`, kind: "user", text: `Question ${i}`, turn: i + 1, saved: true },
        { id: `r${i}`, kind: "reasoning", text: `Activity ${i}`, turn: i + 1, saved: true },
      ]).flat();
      send({ type: "reset" });
      send({ type: "rows", at: 0, rows });
      send({ type: "ready", count: rows.length, display: defaults, composer: { writable: true },
        history: { sessionId: "reload-follow-fixture", branch: 1, start: 0, total: rows.length, before: null } });
    },
  };
}

// The native list owns the scroll handle. Model its viewport and clamp here;
// the renderer and its saved reload picture remain real.
function layout(column: any, initial: number) {
  let y = initial;
  column.scroll.viewport_size = () => ({ width: 500, height: viewportHeight });
  column.scroll.content_size = () => ({ width: 500, height: column.starts.at(-1) });
  column.scroll.offset = () => ({ x: 0, y });
  column.scroll.scroll_to_offset = (next: number) => {
    y = Math.max(0, Math.min(next, column.starts.at(-1) - viewportHeight));
  };
  return () => y;
}

beforeEach(() => {
  vi.stubGlobal("window", windowHost);
  vi.stubGlobal("__stereoReloadPictures", new Map());
  setHostTheme(theme, 520);
});
afterEach(() => vi.unstubAllGlobals());

describe("following history across a hot reload", () => {
  for (const browsing of ["chat", "activity"] as const) {
    it(`preserves the ${browsing} reading position while the other column follows the new end`, () => {
      const firstBroker = broker();
      const firstContext = fixtureContext();
      const first = new RpcPreviewView(firstContext.context, () => firstBroker.stream, { get: () => undefined }, () => true);
      let restored: any;
      try {
        first.render();
        firstBroker.publish();
        const initial: Element = first.render();
        initial.byId("rpc-history-area").fire("on_size_change", { width: 1168, height: 500 });
        expect(first.chat.rows.length).toBeGreaterThan(0);
        expect(first.activity.rows.length).toBeGreaterThan(0);
        layout(first.chat, browsing === "chat" ? 200 : 400);
        layout(first.activity, browsing === "activity" ? 200 : 400);
        const beforeReload: Element = first.render();
        beforeReload.byId(`${first[browsing].id}-viewport`).fire("on_scroll_wheel", { delta: { y: 1 } });
        expect(first[browsing].follow).toBe(false);
        expect(first[browsing === "chat" ? "activity" : "chat"].follow).toBe(true);
        // Rendering records the picture that a replacement view receives.
        first.render();

        const secondContext = fixtureContext();
        const secondBroker = broker();
        restored = new RpcPreviewView(secondContext.context, () => secondBroker.stream, { get: () => undefined }, () => true);
        first.close();
        const chatPosition = layout(restored.chat, 0);
        const activityPosition = layout(restored.activity, 0);
        restored.render();
        secondContext.flushLayout();

        const positions = { chat: chatPosition(), activity: activityPosition() };
        const following = browsing === "chat" ? "activity" : "chat";
        expect(restored[browsing].follow).toBe(false);
        expect(positions[browsing]).toBe(200);
        expect(restored[following].follow).toBe(true);
        expect(positions[following]).toBe(restored[following].starts.at(-1) - viewportHeight);
        expect(positions[following]).toBeGreaterThan(400);
      } finally {
        restored?.close();
        first.close();
      }
    });
  }
});
