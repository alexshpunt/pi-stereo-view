import { expect, it, vi } from "vitest";
import { RpcPending, RpcWaitStatus } from "../scripts/serve-herdr-rpc-preview.ts";

it("exposes the oldest active wait and its start time, then restores the next wait", () => {
  const changed = vi.fn();
  let now = new Date("2026-01-02T03:04:05.000Z");
  const status = new RpcWaitStatus(changed, () => now);
  const first = status.start("Pi get_state");
  now = new Date("2026-01-02T03:04:06.000Z");
  const second = status.start("history page");
  expect(status.current()).toContain("Pi get_state");
  expect(status.current()).toContain("2026-01-02T03:04:05.000Z");
  first();
  expect(status.current()).toContain("history page");
  expect(status.current()).toContain("2026-01-02T03:04:06.000Z");
  second();
  second();
  expect(status.current()).toBeUndefined();
  expect(changed).toHaveBeenCalledTimes(4);
  expect(changed.mock.calls[0]?.[0]).toContain("Pi get_state");
  expect(changed.mock.calls[2]?.[0]).toContain("history page");
  expect(changed.mock.calls[3]?.[0]).toBeUndefined();
});

it("delivers a late bash response after the caller times out, once only", async () => {
  vi.useFakeTimers();
  try {
    const pending = new RpcPending();
    const late = vi.fn();
    const result = pending.wait("bash-1", "bash", 60_000, late);
    const rejection = expect(result).rejects.toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;
    expect(late).not.toHaveBeenCalled();
    pending.respond("bash-1", { success: true, data: { exitCode: 0 } });
    pending.respond("bash-1", { success: true });
    expect(late).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledWith({ success: true, data: { exitCode: 0 } });
  } finally { vi.useRealTimers(); }
});

it("drops late-response observers when the pane closes", async () => {
  vi.useFakeTimers();
  try {
    const pending = new RpcPending();
    const late = vi.fn();
    const rejection = expect(pending.wait("bash-1", "bash", 60_000, late)).rejects.toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;
    pending.cancelAll("closed");
    pending.respond("bash-1", { success: true });
    expect(late).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
