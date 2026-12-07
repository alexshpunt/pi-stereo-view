import { describe, expect, it } from "vitest";
// @ts-expect-error The mod is JavaScript loaded directly by Herdr.
import { ANSWER_OPS, answerRouteOf, composerAlive, composerFieldCommand, composerRoute, createAnswerTransport, normalizeAnswerReply, registerAnswerRoute } from "../herdr/mods/stereo-view/composer-route.js";

describe("composer navigation", () => {
  it("accepts a navigation request only for its own pane", () => {
    expect(composerRoute("composer:pane%2Fone:pageup", "pane/one")).toBe("pageup");
    expect(composerRoute("composer:pane%2Fone:pageup", "pane/two")).toBeUndefined();
    expect(composerRoute("composer:pane%2Fone:dialog-focus", "pane/one")).toBe("dialog-focus");
    expect(composerRoute("composer:pane%2Fone:dialog-focus", "pane/two")).toBeUndefined();
    expect(composerRoute("composer:pane%2Fone:delete", "pane/one")).toBeUndefined();
    expect(composerRoute("composer:%invalid:pageup", "pane/one")).toBeUndefined();
    for (const action of ["pageup", "pagedown", "home", "end", "search"]) {
      expect(composerRoute(`composer:pane%2Fone:${action}`, "pane/one")).toBe(action);
    }
  });
  it("addresses the keyboard handover to one pane's composer, only while its label is fresh", () => {
    expect(composerFieldCommand("pane/one")).toBe("paste-composer.field:pane%2Fone:focus");
    expect(composerFieldCommand(undefined)).toBeUndefined();
    expect(composerAlive({ "herdr.composer": "100000" }, 105000)).toBe(true);
    expect(composerAlive({ "herdr.composer": "100000" }, 200000)).toBe(false);
    expect(composerAlive({}, 105000)).toBe(false);
    expect(composerAlive({ "herdr.composer": "x" }, 105000)).toBe(false);
  });
});

describe("answer mode link", () => {
  it("reads broker replies as acknowledgements, stale edits or uncertain deliveries", () => {
    expect(normalizeAnswerReply(ANSWER_OPS.edit, { revision: 4 })).toEqual({ ok: true, revision: 4 });
    expect(normalizeAnswerReply(ANSWER_OPS.edit, { error: "stale", current: { revision: 7, text: "newer" } })).toEqual({ ok: false, code: "stale", current: { revision: 7, text: "newer" } });
    expect(normalizeAnswerReply(ANSWER_OPS.commit, { error: "not-found" })).toMatchObject({ ok: false, code: "not-found" });
    expect(normalizeAnswerReply(ANSWER_OPS.commit, {})).toEqual({ ok: true });
    expect(normalizeAnswerReply(ANSWER_OPS.complete, { items: ["a.md", 3, "b/"] })).toEqual(["a.md", "b/"]);
    expect(() => normalizeAnswerReply(ANSWER_OPS.edit, undefined)).toThrow();
    expect(() => normalizeAnswerReply(ANSWER_OPS.edit, {})).toThrow();
  });
  it("maps the editor's transport onto one request function and never onto a prompt", async () => {
    const calls: unknown[] = [];
    const transport = createAnswerTransport(async (op: string, fields: unknown) => {
      calls.push([op, fields]);
      return op === "ask-edit" ? { revision: 2 } : {};
    });
    expect(await transport.edit({ opId: "a" })).toEqual({ ok: true, revision: 2 });
    await transport.commit({ opId: "b" });
    await transport.complete("src/");
    expect(calls.map(call => (call as string[])[0])).toEqual(["ask-edit", "ask-commit", "ask-complete"]);
    expect(calls.some(call => (call as string[])[0] === "prompt")).toBe(false);
  });
  it("keeps one route per pane for every copy of the mod", () => {
    const route = {};
    const release = registerAnswerRoute("pane/one", route);
    expect(answerRouteOf("pane/one")).toBe(route);
    expect(answerRouteOf("pane/two")).toBeUndefined();
    release();
    expect(answerRouteOf("pane/one")).toBeUndefined();
  });
});
