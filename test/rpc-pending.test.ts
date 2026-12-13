import { expect, it, vi } from "vitest";
import { RpcPending } from "../scripts/serve-herdr-rpc-preview.ts";

it("accepts a Pi response after the old deadline", async () => {
  vi.useFakeTimers();
  try {
    const pending = new RpcPending();
    const result = pending.wait("1", "get_state");
    const checked = expect(result).resolves.toEqual({ ready: true });
    await vi.advanceTimersByTimeAsync(59_000);
    pending.respond("1", { success: true, data: { ready: true } });
    await checked;
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("bounds unanswered requests and names the operation", async () => {
  vi.useFakeTimers();
  try {
    const pending = new RpcPending();
    const result = pending.wait("1", "get_state");
    const checked = expect(result).rejects.toThrow("get_state");
    await vi.advanceTimersByTimeAsync(60_000);
    await checked;
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("cancels outstanding requests immediately when the pane closes", async () => {
  vi.useFakeTimers();
  try {
    const pending = new RpcPending();
    const checked = expect(pending.wait("1", "get_state")).rejects.toBeInstanceOf(Error);
    pending.cancelAll("closed");
    await checked;
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
