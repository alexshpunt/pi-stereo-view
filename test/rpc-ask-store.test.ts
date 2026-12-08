import { describe, expect, test, vi } from "vitest";
import { AskStore, sanitizeFlow } from "../herdr/mods/stereo-view/rpc-ask-store.js";
import * as frozen from "./fixtures/ask-bridge-v1/records.ts";

const store = (hooks: object = {}) => new AskStore({ now: () => 1_000_000, ...hooks });

describe("ask bridge v1: the view applies the hub's records", () => {
  test("a snapshot replaces the picture; flows are listed oldest first", () => {
    const changed = vi.fn();
    const asks = store({ onChange: changed });
    expect(asks.receive(frozen.state(true))).toBe(true);
    expect(asks.receive(frozen.snapshot("b.1", 0, [frozen.flow("tool:b", { createdAt: 20 }), frozen.flow("tool:a", { createdAt: 10 })]))).toBe(true);
    expect(asks.open().map(f => f.flowId)).toEqual(["tool:a", "tool:b"]);
    expect(asks.ready).toBe(true);
    expect(asks.stale).toBe(false);
    expect(changed).toHaveBeenCalled();
  });

  test("flow and closed records keep the picture current inside an epoch and remember the outcome", () => {
    const asks = store();
    asks.receive(frozen.snapshot("b.1", 0, []));
    asks.receive(frozen.changed("b.1", 1, frozen.flow("tool:a")));
    asks.receive(frozen.changed("b.1", 2, frozen.flow("tool:a", { revision: 2, draft: { tab: 1 } })));
    expect(asks.get("tool:a")).toMatchObject({ revision: 2, draft: { tab: 1 } });
    asks.receive(frozen.closed("b.1", 3, "tool:a", "answered", "op-1"));
    expect(asks.get("tool:a")).toBeUndefined();
    expect(asks.snapshotForProbe().closed).toEqual([{ flowId: "tool:a", outcome: "answered", opId: "op-1" }]);
  });

  test("a seq jump or a foreign epoch is a lost record: stop applying, mark stale, ask for a snapshot once", () => {
    const resync = vi.fn();
    const asks = store({ onResync: resync });
    asks.receive(frozen.snapshot("b.1", 0, [frozen.flow()]));
    expect(asks.receive(frozen.changed("b.1", 5, frozen.flow("tool:x")))).toBe(false);
    expect(asks.stale).toBe(true);
    expect(asks.receive(frozen.changed("b.1", 6, frozen.flow("tool:y")))).toBe(false);
    expect(asks.get("tool:x")).toBeUndefined();
    expect(resync).toHaveBeenCalledTimes(1);
    asks.receive(frozen.snapshot("b.1", 6, [frozen.flow("tool:x")]));
    expect(asks.stale).toBe(false);
    expect(asks.receive(frozen.changed("b.2", 7, frozen.flow("tool:z")))).toBe(false);
    expect(resync).toHaveBeenCalledTimes(2);
  });

  test("a disconnected extension keeps the last picture, marked stale; the next snapshot clears it", () => {
    const asks = store();
    asks.receive(frozen.state(true));
    asks.receive(frozen.snapshot("b.1", 0, [frozen.flow()]));
    asks.receive(frozen.state(false));
    expect(asks.stale).toBe(true);
    expect(asks.open()).toHaveLength(1);
    asks.receive(frozen.snapshot("b.2", 0, [frozen.flow()]));
    expect(asks.stale).toBe(false);
  });

  test("records of another version or an unknown type are ignored; malformed flows are dropped", () => {
    const asks = store();
    expect(asks.receive({ ...frozen.state(true), v: 2 })).toBe(false);
    expect(asks.receive({ v: 1, type: "ask.other" })).toBe(false);
    asks.receive(frozen.snapshot("b.1", 0, [{ flowId: 7 }, frozen.flow("tool:ok"), { flowId: "x", revision: 1, questions: [{ id: "q" }] }]));
    expect(asks.open().map(f => f.flowId)).toEqual(["tool:ok"]);
    expect(sanitizeFlow(frozen.flow("tool:a", { questions: Array.from({ length: 300 }, (_, i) => ({ ...frozen.QUESTION, id: `q${i}` })) }))!.questions).toHaveLength(100);
  });

  test("file context exposes only the basename in the view and none in the probe", () => {
    const asks = store();
    const question = { ...frozen.QUESTION, context: "Text from a file." };
    asks.receive(frozen.snapshot("b.1", 0, [frozen.flow("tool:a", {
      questions: [
        { ...question, contextSource: { kind: "file", name: "brief.txt", path: "/private/brief.txt" } },
        { ...question, id: "q2", contextSource: { kind: "file", name: String.raw`C:\private\brief.txt` } },
        { ...question, id: "q3", contextSource: { kind: "file", name: "/private/brief.txt" } },
      ],
    })]));
    const [file, windowsPath, unixPath] = asks.get("tool:a")!.questions;
    expect(file.contextSource).toEqual({ kind: "file", name: "brief.txt" });
    expect(windowsPath.contextSource).toBeUndefined();
    expect(unixPath.contextSource).toBeUndefined();
    expect(JSON.stringify(asks.snapshotForProbe())).not.toContain("brief.txt");
  });

  test("the probe snapshot never carries question or answer text", () => {
    const asks = store();
    asks.receive(frozen.snapshot("b.1", 0, [frozen.flow("tool:a", { draft: { secret: "TOPSECRET" } })]));
    expect(JSON.stringify(asks.snapshotForProbe())).not.toMatch(/TOPSECRET|Pick a color/u);
  });
});

describe("ask bridge v1: operations are identified and never retried on a guess", () => {
  test("ids are unique per operation; a done reply and a refusal are told apart from a lost one", () => {
    const asks = store();
    const a = asks.begin("submit", "tool:a");
    const b = asks.begin("submit", "tool:a");
    expect(a).not.toBe(b);
    expect(asks.settle(a, { outcome: "answered" })).toBe("done");
    expect(asks.settle(b, { error: { code: "invalid_answer" } })).toBe("refused");
    expect(asks.settle("nope", {})).toBe("unknown-op");
  });

  test("a lost reply or unknown-outcome is uncertain, not-connected is safe to send again, and state resolves it", () => {
    const asks = store();
    const lost = asks.begin("submit", "tool:a");
    expect(asks.settle(lost, null)).toBe("uncertain");
    const unknown = asks.begin("cancel", "tool:a");
    expect(asks.settle(unknown, { error: { code: "unknown-outcome" } })).toBe("uncertain");
    const idle = asks.begin("submit", "tool:a");
    expect(asks.settle(idle, { error: { code: "not-connected" } })).toBe("not-sent");
    expect(asks.uncertain().map(op => op.opId)).toEqual([lost, unknown]);
    // The extension says the flow closed by this very operation: it took effect.
    expect(asks.resolve(lost, { status: "closed", outcome: "answered", opId: lost })).toBe("done");
    // Closed by another operation: this one did not.
    expect(asks.resolve(unknown, { status: "closed", outcome: "answered", opId: "someone-else" })).toBe("refused");
  });

  test("an uncertain draft is resolved by the revision: advanced past its base means it arrived", () => {
    const asks = store();
    const arrived = asks.begin("draft", "tool:a", { baseRevision: 1 });
    const lost = asks.begin("draft", "tool:a", { baseRevision: 2 });
    asks.settle(arrived, null);
    asks.settle(lost, null);
    expect(asks.resolve(arrived, { status: "open", revision: 2 })).toBe("done");
    expect(asks.resolve(lost, { status: "open", revision: 2 })).toBe("not-applied");
  });

  test("a relay reset forgets the picture but keeps uncertain operations for resolution", () => {
    const asks = store();
    asks.receive(frozen.snapshot("b.1", 0, [frozen.flow()]));
    const op = asks.begin("submit", "tool:a");
    asks.settle(op, null);
    asks.reset();
    expect(asks.open()).toEqual([]);
    expect(asks.uncertain().map(o => o.opId)).toEqual([op]);
  });
});
