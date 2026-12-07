import { describe, expect, test } from "vitest";
import { RpcPreviewHistory, type Entry } from "../src/rpc-preview-history.ts";
import { savedTerminalEnds } from "../src/rpc-terminal-notices.ts";
import { TerminalStore } from "../herdr/mods/stereo-view/rpc-terminal-store.js";
import { rowTerminals, shownRow, shownRowKey, signalName, terminalRowState } from "../herdr/mods/stereo-view/rpc-terminal-rows.js";
// @ts-expect-error The Herdr mod is plain JavaScript.
import { callDisclosureLabel, callMetrics } from "../herdr/mods/stereo-view/tool-renderers/call-label.js";
import * as frozen from "./fixtures/terminal-bridge-v1/records.ts";

// How the tool row of a call that started background terminals tells how they ended (LPT-2256, mockup preset 3).

const call = (id: string, name = "bash") => ({ type: "toolCall", id, name, arguments: { command: "npm run dev", background: true } });
const t = (text: string) => ({ type: "text", text });
const assistant = (id: string, parentId: string | null, ...calls: ReturnType<typeof call>[]): Entry =>
  ({ id, parentId, type: "message", message: { role: "assistant", content: calls } });
const result = (id: string, parentId: string, toolCallId: string): Entry =>
  ({ id, parentId, type: "message", message: { role: "toolResult", toolCallId, isError: false, content: [t("started")] } });
const notice = (id: string, parentId: string, parentToolCallId: string | undefined, ...sessions: unknown[]): Entry =>
  ({ id, parentId, type: "custom", customType: "terminal-completion-display",
    data: { sessions, ...(parentToolCallId ? { parentToolCallId } : {}) } });
const ended = (id: string, status: string, extra: object = {}) =>
  ({ id, source: `shell:${id}`, command: "npm run dev", cwd: "/w", shell: "Bash", background: true, status, startedAt: 1_000,
    endedAt: 13_000, elapsedMs: 12_000, output: "secret output", ...extra });

const rowsOf = (entries: Entry[]) => {
  const history = new RpcPreviewHistory();
  history.commit({ entries, leafId: entries.at(-1)!.id });
  return history.rows().flatMap(row => row.kind === "tool" ? [row] : []);
};
const live = (terminals: object[], hooks: object = {}) => {
  const store = new TerminalStore(hooks as never);
  store.receive(frozen.snapshot("g1", 0, terminals as never));
  return store;
};
const launched = (id: string, call: string, extra: object = {}) =>
  frozen.item({ id, origin: { toolCallId: call, parentToolCallId: call }, ...extra });

describe("saved endings of background terminals", () => {
  test("a notice finds its row whether it was saved before or after the launch's result", () => {
    const after = rowsOf([assistant("a", null, call("c1")), result("r", "a", "c1"), notice("n", "r", "c1", ended("t1", "failed", { exitCode: 1 }))]);
    const before = rowsOf([assistant("a", null, call("c1")), notice("n", "a", "c1", ended("t1", "failed", { exitCode: 1 })), result("r", "n", "c1")]);
    for (const [row] of [after, before]) {
      expect(row).toMatchObject({ callId: "c1", terminals: [{ id: "t1", status: "failed", exitCode: 1, elapsedMs: 12_000 }] });
    }
  });

  test("keeps only what a row needs: no command, cwd, output or source", () => {
    const [row] = rowsOf([assistant("a", null, call("c1")), result("r", "a", "c1"), notice("n", "r", "c1", ended("t1", "completed", { exitCode: 0 }))]);
    expect(JSON.stringify(row!.terminals)).not.toMatch(/secret|npm run|shell:/);
    expect(Object.keys(row!.terminals![0]!).sort()).toEqual(["elapsedMs", "endedAt", "exitCode", "id", "startedAt", "status"]);
  });

  test("a call that started two terminals lists both, and a later notice replaces an earlier one of the same terminal", () => {
    const [row] = rowsOf([assistant("a", null, call("c1")), result("r", "a", "c1"),
      notice("n1", "r", "c1", ended("t1", "completed", { exitCode: 0 }), ended("t2", "failed", { exitCode: 2 })),
      notice("n2", "n1", "c1", ended("t2", "stopped"))]);
    expect(row!.terminals!.map(end => [end.id, end.status])).toEqual([["t1", "completed"], ["t2", "stopped"]]);
  });

  test("a notice of another session, or one that names no call, belongs to no row", () => {
    const [row] = rowsOf([assistant("a", null, call("c1")), result("r", "a", "c1"),
      notice("n", "r", undefined, ended("t1", "completed", { exitCode: 0 })),
      notice("m", "n", "other-call", ended("t2", "completed", { exitCode: 0 }))]);
    expect(row!.terminals).toBeUndefined();
  });

  test("a call id that two calls share names no row, so no terminal can land on the wrong one", () => {
    const rows = rowsOf([assistant("a", null, call("same"), call("same")), notice("n", "a", "same", ended("t1", "completed", { exitCode: 0 }))]);
    expect(rows.map(row => [row.callId, row.terminals])).toEqual([[undefined, undefined], [undefined, undefined]]);
  });

  test("a call id reused between the saved and the live part of the history names no row", () => {
    const history = new RpcPreviewHistory();
    history.commit({ leafId: "a", entries: [assistant("a", null, call("c1"))] });
    history.receive({ type: "message_end", message: { role: "assistant", content: [call("c1")] } });
    expect(history.rows().flatMap(row => row.kind === "tool" ? [row.callId] : [])).toEqual([undefined, undefined]);
  });

  test("ignores malformed, oversized and unfinished sessions in a notice", () => {
    const ends = savedTerminalEnds([notice("n", "x", "c1", ended("ok", "completed", { exitCode: 0 }), ended("run", "running"),
      { id: 5, status: "completed" }, { id: "x".repeat(65), status: "completed" }, "text", null, ended("nan", "completed", { exitCode: "1" }),
      ...Array.from({ length: 40 }, (_, i) => ended(`m${i}`, "completed", { exitCode: 0 })))]);
    expect(ends.get("c1")!.length).toBe(16);
    expect(ends.get("c1")![0]).toMatchObject({ id: "ok", exitCode: 0 });
    expect(ends.get("c1")!.some(end => end.id === "run")).toBe(false);
    // A number that is not a number is dropped; the ending itself is still true.
    expect(ends.get("c1")!.find(end => end.id === "nan")).toEqual({ id: "nan", status: "completed", startedAt: 1_000, endedAt: 13_000, elapsedMs: 12_000 });
  });

  test("an old visible completion message counts like the UI entry", () => {
    const ends = savedTerminalEnds([{ id: "m", parentId: null, type: "custom_message", customType: "terminal-completion", display: true,
      details: { parentToolCallId: "c1", sessions: [ended("t1", "completed", { exitCode: 0 })] } }]);
    expect(ends.get("c1")).toEqual([{ id: "t1", status: "completed", exitCode: 0, startedAt: 1_000, endedAt: 13_000, elapsedMs: 12_000 }]);
  });
});

describe("the row of a call that started a terminal", () => {
  const row = (extra: object = {}) => ({ id: "m1.0", kind: "tool", name: "bash", status: "completed", callId: "c1", durationMs: 82, ...extra });

  test("running terminal: the row says running, not the launch's 82 ms", () => {
    const store = live([launched("t1", "c1")]);
    const shown = shownRow(row(), store);
    expect(shown).toMatchObject({ status: "running", durationMs: undefined, terminal: { label: "running", running: true } });
    expect(callMetrics(shown).metrics).toBe("running");
  });

  test("finished, failed and stopped terminals give exit 0, exit 1 and stopped, each with its own run time", () => {
    const cases: [object, string, string, string][] = [
      [{ status: "completed", exitCode: 0, endedAt: 13_000 }, "exit 0", "completed", "12.0 s · exit 0"],
      [{ status: "failed", exitCode: 1, endedAt: 4_000 }, "exit 1", "failed", "3.0 s · exit 1"],
      [{ status: "stopped", exitCode: 130, endedAt: 1_500 }, "stopped", "no-result", "500 ms · stopped"],
      [{ status: "completed", exitCode: 0, signal: 2, endedAt: 2_000 }, "SIGINT", "no-result", "1.0 s · SIGINT"],
      [{ status: "lost", endedAt: 9_000 }, "lost", "no-result", "8.0 s · lost"],
      [{ status: "failed", endedAt: 9_000 }, "failed", "failed", "8.0 s · failed"],
    ];
    for (const [fields, label, status, metrics] of cases) {
      const shown = shownRow(row(), live([launched("t1", "c1", fields)]));
      expect(shown.terminal?.label).toBe(label);
      expect(shown.status).toBe(status);
      expect(callMetrics(shown).metrics).toBe(metrics);
    }
  });

  test("the launching call is never marked ended by its terminal while the call itself still runs", () => {
    const store = live([launched("t1", "c1", { status: "completed", exitCode: 0, endedAt: 2_000 })]);
    for (const status of ["generating", "queued", "running"]) {
      const same = row({ status });
      expect(shownRow(same, store)).toBe(same);
      expect(shownRowKey(same, store)).toBe("");
    }
  });

  test("a terminal is found by its launch's call id and by nothing else: not by name, order or a neighbouring row", () => {
    const store = live([launched("t1", "c1", { name: "web", status: "failed", exitCode: 1, endedAt: 2_000 }),
      launched("t2", "c2", { status: "completed", exitCode: 0, endedAt: 2_000 })]);
    expect(shownRow(row({ callId: "c2" }), store).terminal?.label).toBe("exit 0");
    expect(shownRow(row({ callId: "c1" }), store).terminal?.label).toBe("exit 1");
    const plain = row({ callId: "c3" });
    expect(shownRow(plain, store)).toBe(plain);
    const unlinked = row({ callId: undefined });
    expect(shownRow(unlinked, store)).toBe(unlinked);
  });

  test("a terminal that ran inside a code-mode script lands on the script's row", () => {
    const store = live([frozen.item({ id: "t1", status: "completed", exitCode: 0, endedAt: 2_000,
      origin: { toolCallId: "script/3", parentToolCallId: "c1" } })]);
    expect(shownRow(row(), store).terminal?.label).toBe("exit 0");
  });

  test("a rename changes the terminal's name and nothing about its row", () => {
    const store = new TerminalStore({} as never);
    store.receive(frozen.snapshot("g1", 0, [launched("t1", "c1")]));
    const before = shownRowKey(row(), store);
    store.receive(frozen.changed("g1", 1, launched("t1", "c1", { name: "renamed", source: "shell:renamed" })));
    expect(shownRowKey(row(), store)).toBe(before);
    store.receive(frozen.changed("g1", 2, launched("t1", "c1", { name: "renamed", source: "shell:renamed", status: "completed", exitCode: 0, endedAt: 5_000 })));
    expect(shownRow(row(), store).terminal?.label).toBe("exit 0");
    expect(shownRowKey(row(), store)).not.toBe(before);
  });

  test("a terminal only the saved notice knows still ends its row; the live picture wins when both know it", () => {
    const empty = new TerminalStore({} as never);
    const saved = row({ terminals: [{ id: "t1", status: "failed", exitCode: 3, elapsedMs: 7_000 }] });
    expect(shownRow(saved, empty).terminal?.label).toBe("exit 3");
    expect(callMetrics(shownRow(saved, empty)).metrics).toBe("7.0 s · exit 3");
    const both = live([launched("t1", "c1", { status: "completed", exitCode: 0, endedAt: 2_000 })]);
    expect(rowTerminals(saved, both)).toHaveLength(1);
    expect(shownRow(saved, both).terminal?.label).toBe("exit 0");
  });

  test("the manager forgetting a terminal (log expiry) leaves the saved ending, and without one the plain tool row", () => {
    const store = live([launched("t1", "c1", { status: "completed", exitCode: 0, endedAt: 2_000 })]);
    store.receive(frozen.removed("g1", 1, "t1"));
    const plain = row();
    expect(shownRow(plain, store)).toBe(plain);
    const saved = row({ terminals: [{ id: "t1", status: "completed", exitCode: 0 }] });
    expect(shownRow(saved, store).terminal?.label).toBe("exit 0");
  });

  test("a stale or reconnecting picture keeps the last known state of the row", () => {
    const store = live([launched("t1", "c1", { status: "completed", exitCode: 0, endedAt: 2_000 })]);
    store.receive(frozen.state(false));
    expect(store.stale).toBe(true);
    expect(shownRow(row(), store).terminal?.label).toBe("exit 0");
  });

  test("a terminal that is not in the background is not the row's business", () => {
    const store = live([launched("t1", "c1", { background: false, status: "completed", exitCode: 0, endedAt: 2_000 })]);
    const plain = row();
    expect(shownRow(plain, store)).toBe(plain);
  });

  test("several terminals: running ones first, then a count that names the failures", () => {
    const some = live([launched("t1", "c1", { status: "completed", exitCode: 0, endedAt: 2_000 }), launched("t2", "c1", { startedAt: 2_000 }),
      launched("t3", "c1", { startedAt: 3_000 })]);
    expect(shownRow(row(), some).terminal).toMatchObject({ label: "2 running", openId: "t2" });
    const done = live([launched("t1", "c1", { status: "completed", exitCode: 0, endedAt: 2_000 }),
      launched("t2", "c1", { startedAt: 2_000, status: "failed", exitCode: 1, endedAt: 5_000 })]);
    expect(shownRow(row(), done).terminal).toMatchObject({ label: "2 ended · 1 failed", tone: "bad" });
    expect(shownRow(row(), done).status).toBe("failed");
  });

  test("the accessible label and the marker follow the terminal, and no second status word is added", () => {
    const shown = shownRow(row(), live([launched("t1", "c1", { status: "failed", exitCode: 1, endedAt: 4_000 })]));
    expect(callDisclosureLabel(shown, false)).toBe("Expand bash · 3.0 s · exit 1");
    expect(callDisclosureLabel(shownRow(row(), live([launched("t1", "c1")])), false)).toBe("Expand bash · running");
  });

  test("terminalRowState reads signals by name and says nothing when there is no terminal", () => {
    expect(terminalRowState([])).toBeNull();
    expect(signalName(15)).toBe("SIGTERM");
    expect(signalName(40)).toBe("signal 40");
    expect(terminalRowState([{ id: "a", status: "stopping" }])).toMatchObject({ label: "stopping…", running: true });
  });
});

describe("TerminalStore.forCall", () => {
  test("indexes by the visible owner and the launching call, in start order, and follows every change", () => {
    const store = live([launched("b", "c1", { startedAt: 20 }), launched("a", "c1", { startedAt: 10 }),
      frozen.item({ id: "n", origin: { toolCallId: "x/1", parentToolCallId: "c9" } }), frozen.item({ id: "w" })]);
    expect(store.forCall("c1").map((item: { id: string }) => item.id)).toEqual(["a", "b"]);
    expect(store.forCall("c9").map((item: { id: string }) => item.id)).toEqual(["n"]);
    expect(store.forCall("x/1").map((item: { id: string }) => item.id)).toEqual(["n"]);
    expect(store.forCall("missing")).toEqual([]);
    store.receive(frozen.removed("g1", 1, "a"));
    expect(store.forCall("c1").map((item: { id: string }) => item.id)).toEqual(["b"]);
    store.reset();
    expect(store.forCall("c1")).toEqual([]);
  });
});
