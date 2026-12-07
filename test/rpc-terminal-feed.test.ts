import { describe, expect, test, vi } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { ENTER, MAX_INPUT_CHARS, TerminalFeed, outcome, terminalState } from "../herdr/mods/stereo-view/rpc-terminal-feed.js";
import { TerminalStore } from "../herdr/mods/stereo-view/rpc-terminal-store.js";
import * as frozen from "./fixtures/terminal-bridge-v1/records.ts";

const ID = "a1b2c3d4e5f6";
type Call = { call: string; fields: Record<string, unknown> };

/** A fake broker with a log of `text`, answering watch/read like the plugin does (byte offsets = string length here). */
function bridge(log: string, replies: Partial<Record<string, (fields: any) => unknown>> = {}) {
  const calls: Call[] = [];
  const client = {
    terminal: vi.fn(async (call: string, fields: Record<string, unknown>) => {
      calls.push({ call, fields });
      if (replies[call]) return replies[call]!(fields);
      if (call === "watch") return { at: log.length, cursor: `b:${log.length}` };
      if (call === "read") {
        const end = typeof fields.before === "string" ? Number(fields.before.slice(2)) : log.length;
        const start = Math.max(0, end - Number(fields.limit ?? 65536));
        return { text: log.slice(start, end), from: start, to: end, ...(start > 0 ? { nextBefore: `b:${start}` } : {}), size: log.length, ended: false };
      }
      return {};
    }),
  };
  return { client, calls };
}

function feedOf(log: string, replies: Parameters<typeof bridge>[1] = {}) {
  const store = new TerminalStore();
  store.receive(frozen.state(true));
  store.receive(frozen.snapshot("g1", 0, [frozen.item({ id: ID })]));
  const { client, calls } = bridge(log, replies);
  const outputs: { text: string; skipped: number }[] = [];
  const feed = new TerminalFeed({ id: ID, store, client, onOutput: (o: { text: string; skipped: number }) => outputs.push(o) });
  return { feed, store, calls, outputs, client };
}

describe("bridge replies", () => {
  test("a plugin error keeps its code and gets a fixed sentence, never the plugin's text", () => {
    expect(outcome({ error: { code: "expired", message: "secret /path" } })).toMatchObject({ ok: false, code: "expired", uncertain: false,
      message: "The output of this terminal is no longer kept." });
    expect(outcome({ error: { code: "failed", message: "secret" } })).toMatchObject({ ok: false, uncertain: true });
    expect(outcome({ error: "Another view owns the composer" })).toMatchObject({ ok: false, uncertain: false, message: "Another view owns the composer" });
  });

  test("no answer at all is uncertain: an input or a stop is never retried by the popup", () => {
    expect(outcome(null)).toMatchObject({ ok: false, code: "unavailable", uncertain: true });
  });
});

describe("opening", () => {
  test("watches first, then reads the newest page before the watch cursor", async () => {
    const { feed, calls } = feedOf("one\ntwo\nthree\n");
    const page = await feed.open();
    expect(page).toMatchObject({ ok: true, text: "one\ntwo\nthree\n", ended: false });
    expect(calls.map(c => c.call)).toEqual(["watch", "read"]);
    expect(calls[1].fields).toMatchObject({ id: ID, before: "b:14" });
    expect(feed.end).toBe(14);
  });

  test("live output that arrives while the page loads follows it, once and in order", async () => {
    const { feed, store, outputs } = feedOf("abc\n", {
      read: () => {
        store.receive(frozen.output(ID, 4, 8, "def\n"));
        store.receive(frozen.output(ID, 8, 12, "ghi\n"));
        return { text: "abc\n", from: 0, to: 4, size: 4, ended: false };
      },
    });
    await feed.open();
    expect(outputs).toEqual([{ text: "def\n", skipped: 0 }, { text: "ghi\n", skipped: 0 }]);
  });

  test("a record that the first page already covers is dropped", async () => {
    const { feed, store, outputs } = feedOf("abcd\n");
    await feed.open();
    store.receive(frozen.output(ID, 0, 5, "abcd\n"));
    expect(outputs).toEqual([]);
  });

  test("a log that is gone says expired and leaves no watcher behind", async () => {
    const { feed, store, calls } = feedOf("", { watch: () => ({ error: { code: "expired", message: "x" } }) });
    expect(await feed.open()).toMatchObject({ ok: false, code: "expired" });
    store.receive(frozen.output(ID, 0, 3, "abc"));
    expect(feed.closed).toBe(true);
    expect(calls.map(c => c.call)).toEqual(["watch"]);
  });

  test("a malformed watch reply is a failure, not a crash", async () => {
    const { feed } = feedOf("", { watch: () => ({ at: "x" }) });
    expect(await feed.open()).toMatchObject({ ok: false, code: "failed" });
  });
});

describe("live output and gaps", () => {
  test("a jump in the offsets or a gap flag reports the bytes that were skipped", async () => {
    const { feed, store, outputs } = feedOf("abc\n");
    await feed.open();
    store.receive(frozen.output(ID, 4, 8, "def\n"));
    store.receive(frozen.output(ID, 5000, 5004, "xyz\n"));
    store.receive(frozen.output(ID, 5004, 5008, "uvw\n", true));
    expect(outputs).toEqual([{ text: "def\n", skipped: 0 }, { text: "xyz\n", skipped: 4992 }, { text: "uvw\n", skipped: 0 }]);
    expect(feed.end).toBe(5008);
  });

  test("older pages walk back with the cursor until the start of the log", async () => {
    const log = "x".repeat(70_000);
    const { feed } = feedOf(log);
    const first = await feed.open();
    expect(first.text.length).toBe(32 * 1024);
    const second = await feed.older(first.nextBefore);
    expect(second).toMatchObject({ ok: true, nextBefore: undefined });
    expect(first.text.length + second.text.length).toBe(70_000);
    expect(second.text.length).toBe(70_000 - 32 * 1024);
  });

  test("after a reconnect it watches again and reports what went by unseen", async () => {
    let size = 100;
    const { feed, store, outputs, calls } = feedOf("a".repeat(100), { watch: () => ({ at: size, cursor: `b:${size}` }) });
    await feed.open();
    await feed.resync();
    expect(calls.filter(c => c.call === "watch")).toHaveLength(1); // same generation: nothing to do
    store.receive(frozen.snapshot("g2", 0, [frozen.item({ id: ID })]));
    size = 400;
    await feed.resync();
    await feed.resync();
    expect(calls.filter(c => c.call === "watch")).toHaveLength(2);
    expect(outputs).toEqual([{ text: "", skipped: 300 }]);
    expect(feed.end).toBe(400);
  });

  test("it does not resync while the picture is stale", async () => {
    const { feed, store, calls } = feedOf("abc");
    await feed.open();
    store.receive(frozen.state(false));
    store.receive(frozen.snapshot("g9", 0, [frozen.item({ id: ID })]));
    store.receive(frozen.state(false));
    await feed.resync();
    expect(calls.filter(c => c.call === "watch")).toHaveLength(1);
  });
});

describe("control", () => {
  test("input is sent as given; Enter is a carriage return", async () => {
    const { feed, calls } = feedOf("");
    await feed.input(`echo é\u{1F680}${ENTER}`);
    expect(calls.at(-1)).toEqual({ call: "input", fields: { id: ID, data: "echo é\u{1F680}\r" } });
    expect(ENTER).toBe("\r");
  });

  test("empty and oversized input never leave the popup", async () => {
    const { feed, calls } = feedOf("");
    expect(await feed.input("")).toMatchObject({ ok: false, code: "bad-request" });
    expect(await feed.input("x".repeat(MAX_INPUT_CHARS + 2))).toMatchObject({ ok: false, code: "too-large" });
    expect(await feed.input("x".repeat(MAX_INPUT_CHARS) + ENTER)).toMatchObject({ ok: true });
    expect(calls.map(c => c.call)).toEqual(["input"]);
  });

  test("input to an ended terminal is refused for certain, a lost answer is uncertain", async () => {
    const ended = feedOf("", { input: () => ({ error: { code: "not-running", message: "x" } }) });
    expect(await ended.feed.input("a\r")).toMatchObject({ ok: false, code: "not-running", uncertain: false });
    const lost = feedOf("", { input: () => null });
    expect(await lost.feed.input("a\r")).toMatchObject({ ok: false, uncertain: true });
  });

  test("Ctrl+C and Ctrl+D go through key", async () => {
    const { feed, calls } = feedOf("");
    await feed.key("interrupt");
    await feed.key("eof");
    expect(calls.map(c => [c.call, c.fields.key])).toEqual([["key", "interrupt"], ["key", "eof"]]);
  });

  test("stop of a terminal that ended meanwhile is not an error, an expired one is", async () => {
    expect(await feedOf("", { stop: () => ({ error: { code: "not-running" } }) }).feed.stop()).toMatchObject({ ok: true });
    expect(await feedOf("", { stop: () => ({ error: { code: "expired" } }) }).feed.stop()).toMatchObject({ ok: false, code: "expired" });
    expect(await feedOf("", { stop: () => ({ status: "stopped" }) }).feed.stop()).toMatchObject({ ok: true });
  });

  test("closing unwatches once and stops the delivery", async () => {
    const { feed, store, outputs, calls } = feedOf("abc");
    await feed.open();
    feed.close();
    feed.close();
    store.receive(frozen.output(ID, 3, 6, "def"));
    expect(outputs).toEqual([]);
    expect(calls.filter(c => c.call === "unwatch")).toHaveLength(1);
  });
});

describe("closing while the watch is still being asked", () => {
  test("a popup closed before the first page arrived still unwatches", async () => {
    const { feed, calls } = feedOf("abc");
    const opening = feed.open();
    feed.close();
    await opening;
    expect(calls.filter(c => c.call === "unwatch")).toHaveLength(1);
  });

  test("a watch the hub refused is not unwatched", async () => {
    const { feed, calls } = feedOf("abc", { watch: () => ({ error: { code: "expired" } }) });
    expect(await feed.open()).toMatchObject({ ok: false, code: "expired" });
    expect(calls.filter(c => c.call === "unwatch")).toHaveLength(0);
  });
});

describe("copy of the whole output", () => {
  test("pages come newest first and are joined in order, with carriage returns resolved", async () => {
    const log = `${"first line\n".repeat(20_000)}Downloading 10%\rDownloading 100%\nlast line\n`;
    const { feed } = feedOf(log);
    const progress = vi.fn();
    const result = await feed.readAll({ onProgress: progress });
    expect(result.ok).toBe(true);
    const text: string = result.text;
    expect(text.startsWith("first line\nfirst line")).toBe(true);
    expect(text.endsWith("Downloading 100%\nlast line\n")).toBe(true);
    expect(text).not.toContain("10%");
    expect(text.split("\n").length).toBe(20_000 + 3);
    expect(result.truncated).toBe(false);
    expect(progress.mock.calls.length).toBeGreaterThan(1);
  });

  test("Unicode survives the page borders", async () => {
    const line = "漢字かな交じり 😀🚀 Привет e\u0301\n";
    const log = line.repeat(30_000);
    const { feed } = feedOf(log);
    const result = await feed.readAll();
    expect(result.text).toBe(log);
  });

  test("a log longer than the limit yields its newest part and says so", async () => {
    const log = "0123456789\n".repeat(100_000);
    const { feed } = feedOf(log);
    const result = await feed.readAll({ maxChars: 300_000 });
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBeLessThan(log.length);
    expect(log.endsWith(result.text)).toBe(true);
  });

  test("a log that disappears halfway keeps what was read and says it is incomplete", async () => {
    let reads = 0;
    const { feed } = feedOf("line\n".repeat(100_000), {
      read: (fields: any) => {
        if (++reads === 3) return { error: { code: "expired" } };
        const end = typeof fields.before === "string" ? Number(fields.before.slice(2)) : 500_000;
        const start = Math.max(0, end - 131_072);
        return { text: "line\n".repeat((end - start) / 5), from: start, to: end, nextBefore: `b:${start}`, size: 500_000, ended: true };
      },
    });
    const result = await feed.readAll();
    expect(result).toMatchObject({ ok: true, truncated: true });
  });

  test("a failure on the first page is an error and a cancelled copy returns nothing", async () => {
    expect(await feedOf("", { read: () => ({ error: { code: "expired" } }) }).feed.readAll()).toMatchObject({ ok: false, code: "expired" });
    expect(await feedOf("abc").feed.readAll({ cancelled: () => true })).toMatchObject({ ok: false, code: "cancelled" });
  });
});

describe("state shown by the popup", () => {
  const store = (connected = true) => {
    const s = new TerminalStore();
    s.receive(frozen.snapshot("g", 0, []));
    s.receive(frozen.state(connected));
    return s;
  };
  const state = (overrides: object, expired = false, s = store()) => terminalState(frozen.item({ id: ID, ...overrides }), s, expired);

  test("running accepts input and Stop, nothing else does", () => {
    expect(state({})).toMatchObject({ kind: "running", label: "Running", canInput: true, canStop: true });
    expect(state({ status: "stopping" })).toMatchObject({ kind: "stopping", label: "Stopping…", canInput: false, canStop: false });
  });

  test("ended labels follow the mockup, and show the signal of Ctrl+C", () => {
    expect(state({ status: "completed", exitCode: 0 }).label).toBe("Finished · 0");
    expect(state({ status: "completed", exitCode: 0, signal: 2 }).label).toBe("Finished · 0 · signal 2");
    expect(state({ status: "failed", exitCode: 1 })).toMatchObject({ label: "Failed · 1", tone: "bad", canInput: false, canStop: false });
    expect(state({ status: "stopped" }).label).toBe("Stopped");
    expect(state({ status: "cancelled" }).label).toBe("Cancelled");
    expect(state({ status: "lost" })).toMatchObject({ label: "Lost", tone: "bad" });
  });

  test("a terminal the manager forgot, or one whose log is gone, is expired with input disabled", () => {
    expect(terminalState(undefined, store())).toMatchObject({ kind: "expired", label: "Expired", canInput: false, canStop: false });
    expect(state({ status: "completed", exitCode: 0 }, true)).toMatchObject({ kind: "expired", label: "Finished · 0 · expired", canInput: false });
  });

  test("a lost plugin connection disables control of a live terminal but not the label of an ended one", () => {
    const offline = store(false);
    expect(state({}, false, offline)).toMatchObject({ kind: "offline", canInput: false, canStop: false });
    expect(state({ status: "completed", exitCode: 0 }, false, offline).kind).toBe("ended");
  });
});
