import { afterEach, describe, expect, it, vi } from "vitest";
import { createTreePanels } from "../herdr/mods/stereo-view/tree-panel.js";

/** The element builders are never called here: the panels only decide whether they supply a pane. */
const gpui = { div: () => ({}), h_flex: () => ({}), v_flex: () => ({}), v_virtual_list: () => ({}) };

/** A relay that ends at once, as the connection to a Pi without the tree ops does. */
function deadRelay() {
  let spawned = 0;
  const spawnStream = () => {
    spawned++;
    return {
      onLine: () => {}, kill: () => {}, write: () => {},
      onExit: (cb: (info: number) => void) => queueMicrotask(() => cb(1)),
    };
  };
  return { spawnStream, spawned: () => spawned };
}

describe("tree panels fall back to the old pages", () => {
  afterEach(() => vi.useRealTimers());

  it("supplies a pane while its stream is alive or only just died, then hands it to the old pages", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const relay = deadRelay();
    const panels = createTreePanels(gpui, { spawnStream: relay.spawnStream, target: () => ({ socket: "/tmp/stereo-abcdef/s" }) });

    expect(panels.claim("chat")).toBe(true); // opened now
    await Promise.resolve(); await Promise.resolve();
    expect(panels.claim("chat")).toBe(true); // died once: not given up yet, opened again after a pause
    vi.setSystemTime(Date.now() + 2000);
    expect(panels.claim("chat")).toBe(true); // second try, still alive for the moment
    await Promise.resolve(); await Promise.resolve();
    vi.setSystemTime(Date.now() + 4000);
    panels.claim("chat"); // third try
    await Promise.resolve(); await Promise.resolve();
    expect(panels.claim("chat")).toBe(false); // died again and again: the old pages draw this pane
    expect(relay.spawned()).toBeGreaterThanOrEqual(3);
  });

  it("keeps the old pages for a pane whose stream never opens, without waiting for it", () => {
    const panels = createTreePanels(gpui, { spawnStream: () => { throw new Error("no relay"); }, target: () => null });
    expect(panels.claim("chat")).toBe(false);
  });
});
