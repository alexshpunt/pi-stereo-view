import { afterEach, describe, expect, it, vi } from "vitest";
import { RpcDialogs } from "../src/rpc-dialogs.ts";

afterEach(() => vi.useRealTimers());

describe("pending Pi dialogs", () => {
  it("keeps an updated dialog until its own timeout", () => {
    vi.useFakeTimers();
    const dialogs = new RpcDialogs(() => {});
    dialogs.add({ id: "one", method: "confirm", timeout: 100 });
    vi.advanceTimersByTime(50);
    dialogs.add({ id: "one", method: "confirm", timeout: 200 });
    vi.advanceTimersByTime(50);
    expect(dialogs.current?.id).toBe("one");
    vi.advanceTimersByTime(150);
    expect(dialogs.current).toBeUndefined();
    dialogs.close();
  });
});
