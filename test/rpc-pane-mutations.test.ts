import { describe, expect, it } from "vitest";
// @ts-expect-error This source is staged into the supervisor.
import { createPaneMutations } from "../src/rpc-pane-mutations.mjs";

const command = (id: string, type = "prompt") => JSON.stringify({ type, id, message: "hello" });
const response = (id: string) => JSON.stringify({ type: "response", command: "prompt", id, success: true });

describe("stub mutation ownership", () => {
  it("writes a command unchanged once and associates the exact Pi response", () => {
    const writes: string[] = [];
    const pending = createPaneMutations(8, (raw: string) => writes.push(raw));
    pending.connect("generation");
    expect(pending.accept("generation:1", command("generation:1"))).toBeUndefined();
    expect(writes).toEqual([command("generation:1") + "\n"]);
    expect(pending.complete(response("other"))).toBeUndefined();
    expect(pending.complete(response("generation:1"))).toEqual({ requestId: "generation:1", outcome: "completed", raw: response("generation:1") });
    expect(pending.complete(response("generation:1"))).toBeUndefined();
  });

  it("accepts parallel commands and matches out-of-order responses independently", () => {
    const writes: string[] = [];
    const pending = createPaneMutations(3, (raw: string) => writes.push(raw));
    pending.connect("g");
    for (const id of ["g:1", "g:2", "g:3"]) expect(pending.accept(id, command(id))).toBeUndefined();
    expect(writes).toHaveLength(3);
    expect(pending.complete(response("g:2"))).toMatchObject({ requestId: "g:2", outcome: "completed" });
    expect(pending.complete(response("g:1"))).toMatchObject({ requestId: "g:1", outcome: "completed" });
    expect(pending.disconnect()).toEqual([{ requestId: "g:3", outcome: "unknown" }]);
  });

  it("reports unanswered writes unknown on disconnect and fences old generations", () => {
    const writes: string[] = [];
    const pending = createPaneMutations(8, (raw: string) => writes.push(raw));
    pending.connect("old");
    pending.accept("old:1", command("old:1"));
    expect(pending.disconnect()).toEqual([{ requestId: "old:1", outcome: "unknown" }]);
    expect(pending.unsettled()).toBe(1);
    expect(() => pending.connect("new")).toThrow(/unsettled/);
    expect(pending.complete(response("other"))).toBeUndefined();
    expect(pending.unsettled()).toBe(1);
    expect(pending.complete(response("old:1"))).toBeUndefined();
    expect(pending.unsettled()).toBe(0);
    pending.connect("new");
    expect(pending.accept("old:1", command("old:1"))).toMatchObject({ outcome: "rejected" });
    expect(pending.accept("new:1", command("new:1"))).toBeUndefined();
    expect(writes).toHaveLength(2);
  });

  it("rejects repeated or non-monotonic IDs without retaining completed requests", () => {
    const pending = createPaneMutations(1, () => {});
    pending.connect("g");
    pending.accept("g:1", command("g:1"));
    expect(pending.accept("g:2", command("g:2"))).toMatchObject({ outcome: "rejected" });
    pending.complete(response("g:1"));
    expect(pending.accept("g:1", command("g:1"))).toMatchObject({ outcome: "rejected" });
    expect(pending.accept("g:2", command("g:2"))).toBeUndefined();
    pending.disconnect();
    pending.complete(response("g:2"));
    pending.connect("g");
    expect(pending.accept("g:2", command("g:2"))).toMatchObject({ outcome: "rejected" });
  });

  it("treats a write failure as uncertain, never as safely rejected", () => {
    const pending = createPaneMutations(8, () => { throw new Error("pipe failed"); });
    pending.connect("g");
    expect(pending.accept("g:1", command("g:1"))).toEqual({ requestId: "g:1", outcome: "unknown" });
    expect(pending.unsettled()).toBe(1);
    expect(() => pending.connect("new")).toThrow(/unsettled/);
    expect(pending.accept("g:1", command("g:1"))).toMatchObject({ outcome: "rejected" });
  });

  it("waits for uncertain writes or aborts the recovery wait", async () => {
    const pending = createPaneMutations(2, () => {});
    pending.connect("g");
    pending.accept("g:1", command("g:1"));
    pending.disconnect();
    const cancel = new AbortController();
    const cancelled = pending.waitForSettled(cancel.signal);
    cancel.abort(new Error("deadline"));
    await expect(cancelled).rejects.toThrow("deadline");
    let settled = false;
    const wait = pending.waitForSettled().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    pending.complete(JSON.stringify({ type: "response", id: "g:1" }));
    await wait;
    expect(settled).toBe(true);
    pending.connect("new");
  });
  it("permits only verified recovery reads before reattachment", () => {
    const writes: string[] = [];
    const pending = createPaneMutations(8, (raw: string) => writes.push(raw));
    pending.connect("g");
    expect(pending.accept("g:1", JSON.stringify({ type: "get_state", id: "g:1" }), true)).toBeUndefined();
    expect(pending.accept("g:2", command("g:2"), true)).toMatchObject({ outcome: "rejected" });
    const checkpoint = (id: string, message: string, extra = {}) => JSON.stringify({ type: "prompt", id, message, ...extra });
    const valid = `/herdr-stereo-history-checkpoint ${JSON.stringify({ request: "2c61a459-73cb-482a-9860-c5e9469cb0b1", baseLeaf: null })}`;
    expect(pending.accept("g:2", checkpoint("g:2", valid), true)).toMatchObject({ outcome: "rejected" });
    expect(pending.accept("g:2", JSON.stringify({ type: "get_state", id: "g:2", extra: true }), true)).toMatchObject({ outcome: "rejected" });
    expect(writes).toHaveLength(1);
  });

  it("rejects malformed, mismatched and dialog commands before they reach Pi", () => {
    const writes: string[] = [];
    const pending = createPaneMutations(8, (raw: string) => writes.push(raw));
    pending.connect("g");
    for (const raw of ["[]", "{}", "{invalid}", JSON.stringify({ type: "prompt", id: 1 }), command("g:2"), command("g:1", "extension_ui_response")]) {
      expect(pending.accept("g:1", raw)).toMatchObject({ outcome: "rejected" });
    }
    for (const id of ["g:0", "g:01", "g:-1", "g:1e2", "g:9007199254740992"]) {
      expect(pending.accept(id, command(id))).toMatchObject({ outcome: "rejected" });
    }
    expect(writes).toHaveLength(0);
  });
});
