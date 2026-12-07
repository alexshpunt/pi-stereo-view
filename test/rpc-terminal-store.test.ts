import { describe, expect, test, vi } from "vitest";
import { TerminalStore, sanitizeItem, terminalLabel } from "../herdr/mods/stereo-view/rpc-terminal-store.js";
import * as frozen from "./fixtures/terminal-bridge-v1/records.ts";

const store = (hooks: object = {}, now = 1_000_000) => new TerminalStore({ now: () => now, ...hooks });

describe("terminal bridge v1: the view applies the hub's records", () => {
  test("a snapshot replaces the picture and the dock lists running background terminals in start order", () => {
    const changed = vi.fn();
    const terminals = store({ onChange: changed });
    expect(terminals.receive(frozen.state(true))).toBe(true);
    expect(terminals.receive(frozen.snapshot("g1", 0, [
      frozen.item({ id: "b", startedAt: 20 }),
      frozen.item({ id: "a", startedAt: 10 }),
      frozen.item({ id: "c", startedAt: 5, status: "completed", exitCode: 0 }),
      frozen.item({ id: "d", startedAt: 1, background: false }),
      frozen.item({ id: "e", startedAt: 30, status: "stopping" }),
    ]))).toBe(true);
    expect(terminals.dock().map((item: { id: string }) => item.id)).toEqual(["a", "b", "e"]);
    expect(terminals.all()).toHaveLength(5);
    expect(terminals.ready).toBe(true);
    expect(terminals.stale).toBe(false);
    expect(changed).toHaveBeenCalled();
  });

  test("changed and removed records keep the picture current inside a generation", () => {
    const terminals = store();
    terminals.receive(frozen.snapshot("g1", 0, [frozen.item({ id: "a", startedAt: 1 })]));
    terminals.receive(frozen.changed("g1", 1, frozen.item({ id: "a", startedAt: 1, tail: ["one", "two"] })));
    expect(terminals.get("a")!.tail).toEqual(["one", "two"]);
    terminals.receive(frozen.changed("g1", 2, frozen.item({ id: "a", startedAt: 1, status: "completed", exitCode: 0, endedAt: 9 })));
    expect(terminals.dock()).toEqual([]);
    expect(terminals.get("a")).toMatchObject({ status: "completed", exitCode: 0 });
    terminals.receive(frozen.removed("g1", 3, "a"));
    expect(terminals.get("a")).toBeUndefined();
  });

  test("a snapshot a late view receives carries the current seq and later records continue from it", () => {
    const terminals = store();
    terminals.receive(frozen.snapshot("g1", 7, [frozen.item({ id: "a" })]));
    expect(terminals.receive(frozen.changed("g1", 8, frozen.item({ id: "a", tail: ["x"] })))).toBe(true);
    expect(terminals.desynced).toBe(false);
  });

  test("a seq gap stops applying records and asks for a fresh snapshot once", () => {
    const resync = vi.fn();
    const terminals = store({ onResync: resync });
    terminals.receive(frozen.snapshot("g1", 0, [frozen.item({ id: "a" })]));
    expect(terminals.receive(frozen.changed("g1", 2, frozen.item({ id: "a", tail: ["lost one"] })))).toBe(false);
    expect(terminals.desynced).toBe(true);
    expect(terminals.stale).toBe(true);
    terminals.receive(frozen.changed("g1", 3, frozen.item({ id: "a", tail: ["ignored"] })));
    expect(resync).toHaveBeenCalledTimes(1);
    expect(terminals.get("a")!.tail).toEqual([]);
    terminals.receive(frozen.snapshot("g1", 3, [frozen.item({ id: "a", tail: ["fresh"] })]));
    expect(terminals.desynced).toBe(false);
    expect(terminals.get("a")!.tail).toEqual(["fresh"]);
    expect(terminals.receive(frozen.changed("g1", 4, frozen.item({ id: "a", tail: ["next"] })))).toBe(true);
  });

  test("a record of another generation is dropped and a new generation's snapshot replaces everything", () => {
    const resync = vi.fn();
    const terminals = store({ onResync: resync });
    terminals.receive(frozen.snapshot("g1", 0, [frozen.item({ id: "a" })]));
    expect(terminals.receive(frozen.changed("g0", 1, frozen.item({ id: "a", tail: ["old stream"] })))).toBe(false);
    expect(resync).toHaveBeenCalledTimes(1);
    terminals.receive(frozen.snapshot("g2", 0, [frozen.item({ id: "z" })]));
    expect(terminals.all().map((item: { id: string }) => item.id)).toEqual(["z"]);
    expect(terminals.generation).toBe("g2");
  });

  test("a plugin disconnect keeps the last picture, marks it stale and the next snapshot clears that", () => {
    const terminals = store();
    terminals.receive(frozen.state(true));
    terminals.receive(frozen.snapshot("g1", 0, [frozen.item({ id: "a" })]));
    terminals.receive(frozen.state(false));
    expect(terminals.dock()).toHaveLength(1);
    expect(terminals.stale).toBe(true);
    terminals.receive(frozen.state(true));
    terminals.receive(frozen.snapshot("g2", 0, [frozen.item({ id: "a" })]));
    expect(terminals.stale).toBe(false);
  });

  test("a view without Agent IDE has no terminals and is not stale", () => {
    const terminals = store();
    terminals.receive(frozen.state(false));
    expect(terminals.dock()).toEqual([]);
    expect(terminals.ready).toBe(false);
  });

  test("reset forgets everything, as a lost or restarted relay does", () => {
    const terminals = store();
    terminals.receive(frozen.snapshot("g1", 0, [frozen.item({ id: "a" })]));
    terminals.reset();
    expect(terminals.all()).toEqual([]);
    expect(terminals.ready).toBe(false);
    expect(terminals.receive(frozen.changed("g1", 1, frozen.item({ id: "a" })))).toBe(false);
  });

  test("elapsed time uses the hub's clock, so a skewed view clock does not show a wrong age", () => {
    // The hub (and Pi) say it is 10_000 and the item started at 4_000; this view's clock says 1_000_000.
    const terminals = store({}, 1_000_000);
    terminals.receive({ ...frozen.snapshot("g1", 0, [frozen.item({ id: "a", startedAt: 4_000 })]), at: 10_000 });
    expect(terminals.elapsed(terminals.get("a")!, 1_000_000)).toBe(6_000);
    expect(terminals.elapsed(terminals.get("a")!, 1_005_000)).toBe(11_000);
    // Never negative.
    expect(terminals.elapsed({ startedAt: 99_999_999 } as never, 1_000_000)).toBe(0);
  });

  test("live output reaches the terminal's watcher and never changes the dock picture", () => {
    const terminals = store();
    const seen: string[] = [];
    const stop = terminals.watch("a", (record: { text: string }) => seen.push(record.text));
    expect(terminals.receive(frozen.output("a", 0, 5, "hello"))).toBe(false);
    stop();
    terminals.receive(frozen.output("a", 5, 10, "again"));
    expect(seen).toEqual(["hello"]);
  });

  test("records of an unknown kind or version are ignored", () => {
    const terminals = store();
    expect(terminals.receive({ v: 2, type: "terminal.snapshot", generation: "g", seq: 0, items: [] })).toBe(false);
    expect(terminals.receive({ v: 1, type: "terminal.future" })).toBe(false);
    expect(terminals.receive(null)).toBe(false);
    expect(terminals.ready).toBe(false);
  });
});

describe("items are checked before they are shown", () => {
  test("a malformed item is dropped, never thrown on", () => {
    const terminals = store();
    terminals.receive(frozen.snapshot("g1", 0, [
      null, 3, {}, { id: "x" }, { id: "y", startedAt: 1, status: "weird" }, frozen.item({ id: "ok" }),
    ] as never));
    expect(terminals.all().map((item: { id: string }) => item.id)).toEqual(["ok"]);
  });

  test("text fields are bounded, tails keep the last two lines, optional fields stay optional", () => {
    const item = sanitizeItem({
      ...frozen.item({ id: "a" }), command: "x".repeat(5000), cwd: "y".repeat(5000),
      tail: ["1", "2", "3".repeat(1000)], name: "dev-server", exitCode: 0, signal: 2, endedAt: 5, size: -4,
    });
    expect(item).not.toBeNull();
    expect(item!.command).toHaveLength(1200);
    expect(item!.cwd).toHaveLength(600);
    expect(item!.tail).toHaveLength(2);
    expect(item!.tail[1]).toHaveLength(400);
    expect(item).toMatchObject({ name: "dev-server", exitCode: 0, signal: 2, endedAt: 5, size: 0 });
    expect("name" in sanitizeItem(frozen.item({ id: "b" }))!).toBe(false);
  });

  test("a terminal is labelled by its name, else by the id of its address", () => {
    expect(terminalLabel({ name: "dev-server", source: "shell:dev-server" })).toBe("dev-server");
    expect(terminalLabel({ source: "shell:a1b2c3d4e5f6" })).toBe("a1b2c3d4e5f6");
  });

  test("the probe never carries the command or the cwd", () => {
    const terminals = store();
    terminals.receive(frozen.snapshot("g1", 0, [frozen.item({ id: "a", command: "secret command", cwd: "/secret/dir" })]));
    const text = JSON.stringify(terminals.snapshotForProbe());
    expect(text).not.toContain("secret");
  });
});
