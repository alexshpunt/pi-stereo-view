import { afterEach, describe, expect, test, vi } from "vitest";
// @ts-expect-error The mod is JavaScript loaded directly by Herdr.
import { HeadlessMiniView } from "../herdr/mods/stereo-view/headless-mini-view.js";
import { setRpcMountHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";

describe("headless mini view", () => {
  afterEach(() => {
    vi.useRealTimers();
    setRpcMountHost();
  });
  test("removes expired feedback from an idle pane without held processes", () => {
    vi.useFakeTimers();
    setRpcMountHost({ checking: true });
    const notify = vi.fn();
    const cx = { notify, timer: { after: (ms: number, fn: () => void) => setTimeout(fn, ms) } };
    const view = new HeadlessMiniView(cx, () => {}, () => true, { name: "helper" });
    view.client = { close() {} };
    view.toast = { text: "feedback", until: Date.now() + 6000 };
    view.tick();
    vi.advanceTimersByTime(5750);
    notify.mockClear();
    vi.advanceTimersByTime(250);
    expect(view.toast).toBeUndefined();
    expect(notify).toHaveBeenCalled();
    view.close();
  });
});
