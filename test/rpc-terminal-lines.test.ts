import { describe, expect, it } from "vitest";
import { TerminalTranscript, cellWidth, textWidth, wrapLine } from "../herdr/mods/stereo-view/rpc-terminal-lines.js";

const rows = (t: TerminalTranscript, cols = 80) => Array.from({ length: t.rowCount(cols) }, (_, i) => t.rowAt(i, cols));

describe("terminal transcript rows", () => {
  it("splits lines and keeps the unfinished tail", () => {
    const t = new TerminalTranscript();
    t.append("one\ntwo\nthr");
    expect(rows(t)).toEqual(["one", "two", "thr"]);
    t.append("ee\n");
    expect(rows(t)).toEqual(["one", "two", "three", ""]);
  });

  it("lets a carriage return overwrite a progress bar and keeps the longer old tail", () => {
    const t = new TerminalTranscript();
    t.append("[##########] 100%\r[#         ]  10%\r\n");
    t.append("abc\rX");
    expect(rows(t)).toEqual(["[#         ]  10%", "Xbc"]);
    // A shorter rewrite leaves the rest of the old text, as a terminal does.
    const u = new TerminalTranscript();
    u.append("long line here\rshort\n");
    expect(rows(u)[0]).toBe("shortline here");
  });

  it("handles backspace and tabs by cell", () => {
    const t = new TerminalTranscript();
    t.append("ab\b\bXY\n");
    t.append("a\tb\n");
    expect(rows(t)).toEqual(["XY", "a       b", ""]);
  });

  it("drops escapes and controls, repairs lone surrogates, also across chunks", () => {
    const t = new TerminalTranscript();
    t.append("a\u001b[31mb\u0007c\u0000d\u007f\u0085e\n");
    expect(rows(t)[0]).toBe("a[31mbcde");
    const pair = "😀";
    t.append(`x${pair[0]}`);
    t.append(`${pair[1]}y\u{d800}z\udc00!\n`);
    expect(rows(t)[1]).toBe("x😀y\uFFFDz\uFFFD!");
    t.append("end\ud83d");
    expect(rows(t).at(-1)).toBe("end");
  });

  it("counts wide characters as two cells and never splits one", () => {
    expect(cellWidth("漢".codePointAt(0)!)).toBe(2);
    expect(cellWidth("😀".codePointAt(0)!)).toBe(2);
    expect(cellWidth(0x301)).toBe(0);
    expect(textWidth("a漢b")).toBe(4);
    expect(wrapLine("漢漢漢", 5)).toEqual(["漢漢", "漢"]);
    expect(wrapLine("abcdef", 4)).toEqual(["abcd", "ef"]);
    expect(wrapLine("", 4)).toEqual([""]);
  });

  it("wraps at the requested width and rewraps when it changes", () => {
    const t = new TerminalTranscript();
    t.append("0123456789\nab\n");
    expect(rows(t, 4)).toEqual(["0123", "4567", "89", "ab", ""]);
    expect(rows(t, 20)).toEqual(["0123456789", "ab", ""]);
  });

  it("appends incrementally without losing rows", () => {
    const t = new TerminalTranscript();
    expect(t.rowCount(10)).toBe(1);
    for (let i = 0; i < 500; i++) t.append(`line ${i}\n`);
    expect(t.rowCount(10)).toBe(501);
    expect(t.rowAt(499, 10)).toBe("line 499");
  });

  it("evicts the oldest lines past the budget and counts them", () => {
    const t = new TerminalTranscript({ maxChars: 1000 });
    for (let i = 0; i < 400; i++) t.append(`line ${String(i).padStart(4, "0")}\n`);
    expect(t.chars).toBeLessThanOrEqual(1000);
    expect(t.dropped).toBeGreaterThan(0);
    expect(t.rowAt(t.rowCount(80) - 2, 80)).toBe("line 0399");
    expect(t.rowAt(0, 80)).toBe(`line ${String(t.dropped).padStart(4, "0")}`);
  });

  it("prepends an older page and reports the rows it added", () => {
    const t = new TerminalTranscript();
    t.append("new1\nnew2\n");
    const added = t.prepend("old1\nold2\n", 80);
    expect(added).toBe(2);
    expect(rows(t)).toEqual(["old1", "old2", "new1", "new2", ""]);
  });

  it("keeps wrapped rows exact through eviction and prepend while they are cached", () => {
    const line = (i: number) => `${i} ${"x".repeat(i % 37)} \u6f22\u5b57`;
    const cached = new TerminalTranscript({ maxChars: 2000 });
    const all: string[] = [];
    for (let i = 0; i < 300; i++) {
      all.push(line(i));
      cached.append(`${line(i)}\n`);
      if (i % 7 === 0) cached.rowCount(20); // Keep the wrap cache alive between appends.
    }
    const fresh = new TerminalTranscript({ maxChars: 2000 });
    fresh.append(`${all.join("\n")}\n`);
    expect(cached.dropped).toBeGreaterThan(0);
    expect(rows(cached, 20)).toEqual(rows(fresh, 20));
    const added = cached.prepend("older one\nolder two that is quite long for the width\n", 20);
    const reference = new TerminalTranscript();
    reference.append(`older one\nolder two that is quite long for the width\n${fresh.text()}`);
    expect(added).toBe(cached.rowCount(20) - (fresh.rowCount(20)));
    expect(rows(cached, 20)).toEqual(rows(reference, 20));
  });

  it("exports the retained text for copy", () => {
    const t = new TerminalTranscript();
    t.append("a\r\nb\nc");
    expect(t.text()).toBe("a\nb\nc");
  });
});
