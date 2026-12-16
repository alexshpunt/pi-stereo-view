import { describe, expect, it } from "vitest";
// @ts-expect-error The mod is JavaScript loaded directly by Herdr.
import { PeekFit } from "../herdr/mods/stereo-view/rpc-peek-fit.js";

describe("ask peek height", () => {
  it("coalesces measurements until the next render and sends only changes", () => {
    const sent: number[] = [];
    let wakes = 0;
    const fit = new PeekFit((height: number) => sent.push(height), () => wakes++);
    fit.measure(100);
    fit.measure(120);
    fit.measure(120);
    expect(sent).toEqual([]);
    expect(wakes).toBe(1);
    fit.flush();
    expect(sent).toEqual([120]);
    fit.measure(120);
    fit.flush();
    expect(sent).toEqual([120]);
    fit.measure(150);
    fit.measure(120);
    fit.flush();
    expect(sent).toEqual([120]);
    fit.measure(95.5);
    fit.flush();
    expect(sent).toEqual([120, 95.5]);
  });

  it("ignores invalid heights and pending measurements after close", () => {
    const sent: number[] = [];
    const fit = new PeekFit((height: number) => sent.push(height), () => {});
    for (const height of [0, -1, NaN, Infinity]) fit.measure(height);
    fit.flush();
    fit.measure(100);
    fit.close();
    fit.flush();
    fit.measure(200);
    fit.flush();
    expect(sent).toEqual([]);
  });
});
