import { afterEach, describe, expect, it, vi } from "vitest";
import { SharedBrokerIdle } from "../src/shared-broker-idle.ts";

afterEach(() => vi.useRealTimers());

describe("shared broker idle retirement", () => {
  it("retires an unused service only after the grace period", () => {
    vi.useFakeTimers();
    const retire = vi.fn();
    const idle = new SharedBrokerIdle(retire, 100);
    idle.start();
    vi.advanceTimersByTime(99);
    expect(retire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(retire).toHaveBeenCalledTimes(1);
    expect(() => idle.connected()).toThrow();
  });

  it("cancels retirement for a new connection and restarts grace after the last closes", () => {
    vi.useFakeTimers();
    const retire = vi.fn();
    const idle = new SharedBrokerIdle(retire, 100);
    idle.start();
    vi.advanceTimersByTime(99);
    idle.connected();
    idle.connected();
    vi.advanceTimersByTime(1000);
    idle.disconnected();
    vi.advanceTimersByTime(1000);
    expect(retire).not.toHaveBeenCalled();
    idle.disconnected();
    vi.advanceTimersByTime(99);
    idle.connected();
    vi.advanceTimersByTime(1000);
    expect(retire).not.toHaveBeenCalled();
    idle.disconnected();
    vi.advanceTimersByTime(100);
    expect(retire).toHaveBeenCalledTimes(1);
  });
});
