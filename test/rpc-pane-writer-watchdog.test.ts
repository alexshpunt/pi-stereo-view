import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { vi } from "vitest";
import { watchPiWriter } from "../src/rpc-pane-writer-watchdog.mjs";

function stat(user: number, kernel: number, started = 54321) {
  // Field 2 is the parenthesized comm, which may contain spaces and closing parentheses.
  return `42 (pi ) rc) S ${Array(10).fill(0).join(" ")} ${user} ${kernel} ${Array(6).fill(0).join(" ")} ${started} 0`;
}

function opening(readStat: () => string | undefined) {
  const onTimeout = vi.fn();
  const watchdog = watchPiWriter({ readStat: async () => readStat(), onTimeout });
  return { ...watchdog, onTimeout };
}

describe("opening a cold Pi RPC writer", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("allows a CPU-busy writer past ten seconds, then times out ten seconds after its last CPU tick", async () => {
    let ticks = 0;
    const writer = opening(() => stat(0, ticks));
    for (let second = 0; second < 16; second++) {
      ticks += 1;
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(writer.onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(writer.onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(writer.onTimeout).toHaveBeenCalledExactlyOnceWith("idle");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts writer output even when procfs is unavailable", async () => {
    const writer = opening(() => undefined);
    await vi.advanceTimersByTimeAsync(9_000);
    writer.output();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(writer.onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(writer.onTimeout).toHaveBeenCalledExactlyOnceWith("idle");
  });

  it("does not count the first sample, malformed samples, regressing CPU, or a reused PID as progress", async () => {
    let value = stat(30, 20);
    const writer = opening(() => value);
    await vi.advanceTimersByTimeAsync(2_000);
    value = "not a stat record";
    await vi.advanceTimersByTimeAsync(2_000);
    value = stat(0, 0);
    await vi.advanceTimersByTimeAsync(2_000);
    value = stat(500, 300, 55555);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(writer.onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(writer.onTimeout).toHaveBeenCalledExactlyOnceWith("idle");
  });

  it("caps continuous CPU and output at ninety seconds", async () => {
    let ticks = 0;
    const writer = opening(() => stat(ticks++, 0));
    for (let second = 0; second < 89; second++) {
      writer.output();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await vi.advanceTimersByTimeAsync(999);
    expect(writer.onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(writer.onTimeout).toHaveBeenCalledExactlyOnceWith("cap");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not restart a timer when an in-flight sample completes after leaving the writer phase", async () => {
    let finishRead: ((value: string) => void) | undefined;
    const onTimeout = vi.fn();
    const writer = watchPiWriter({
      readStat: () => new Promise(resolve => { finishRead = resolve; }),
      onTimeout,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(finishRead).toBeDefined();
    writer.stop();
    finishRead?.(stat(15, 5));
    writer.output();
    await vi.advanceTimersByTimeAsync(100_000);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
