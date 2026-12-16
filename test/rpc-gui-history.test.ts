import { describe, expect, it } from "vitest";
import { RpcGuiHistory, type RpcPreviewRow } from "../herdr/mods/stereo-view/rpc-gui-history.js";

import { RpcPreviewHistory, type Message } from "../src/rpc-preview-history.ts";

const sender = "laptop-wsl/t2v5";
const name = "exec-stand";
const input = (id: string, turn: number, text = "Human message"): RpcPreviewRow => ({ id, kind: "user", turn, text });
const work = (id: string, turn: number, kind: "assistant" | "tool" | "reasoning" = "assistant"): RpcPreviewRow =>
  ({ id, turn, kind, text: "Working", version: 3 });
const delivery = (id: string, turn: number, body = "Work update") =>
  input(id, turn, `<hc from="${sender} ${name}">${body}</hc>`);

describe("GUI history projection", () => {
  it("does not let a Chat-only answer change the History turn", () => {
    const user = input("u", 1);
    const next = input("next", 2);
    const answer: RpcPreviewRow = { id: "answer", kind: "session-card", turn: 1, chatOnly: true, text: "Yes" };
    const projection = new RpcGuiHistory();
    const baseline = projection.project([user, next]);
    const withAnswer = projection.project([user, answer, next]);
    expect(withAnswer.filter(row => row.id !== "answer")).toEqual(baseline);
    expect(withAnswer[1]).toMatchObject({ kind: "delivery", chatOnly: true, turn: 1 });
  });

  it("keeps agent deliveries and their replies in the active turn without disturbing order or Copy IDs", () => {
    const body = "  Progress\n\n`file.ts`  ";
    const prefix = "2026-12-05T05:23:00.001Z";
    const raw = delivery("m4", 2, body);
    const original = { ...raw, text: `[${prefix}]\n${raw.text}`, timestamp: Date.parse(prefix) };
    const rows = new RpcGuiHistory().project([
      input("m0", 1), work("m1.0", 1, "reasoning"), work("m2.0", 1, "tool"), work("m3.0", 1),
      original, work("m5.0", 2, "tool"), work("m6.0", 2), delivery("m7", 3), work("m8.0", 3), input("m9", 4),
    ]);

    expect(rows.map(({ id, turn, kind }) => [id, turn, kind])).toEqual([
      ["m0", 1, "user"], ["m1.0", 1, "reasoning"], ["m2.0", 1, "tool"], ["m3.0", 1, "assistant"],
      ["m4", 1, "delivery"], ["m5.0", 1, "tool"], ["m6.0", 1, "assistant"], ["m7", 1, "delivery"],
      ["m8.0", 1, "assistant"], ["m9", 2, "user"],
    ]);
    expect(rows[4]).toMatchObject({ text: original.text, timestamp: original.timestamp, delivery: { address: sender, name, body } });
    expect(original).toMatchObject({ kind: "user", turn: 2 });
    expect(rows[5]).toMatchObject({ version: 3 });
  });

  it("keeps a delivered steer in Chat without an Activity receipt", () => {
    const steer = { ...input("steer", 1, "Change direction"), sendReceipt: { mode: "steer" as const, at: 100 } };
    const followUp = { ...input("follow", 2, "Continue later"), sendReceipt: { mode: "followUp" as const, at: 200 } };
    const rows = new RpcGuiHistory().project([input("human", 1), work("work", 1), steer, followUp]);
    expect(rows.filter(row => row.kind === "user").map(row => row.id)).toEqual(["human", "steer", "follow"]);
    expect(rows.filter(row => row.kind === "send-receipt").map(row => row.id)).toEqual(["follow.send-receipt"]);
  });
  it("keeps deliveries before the first human at turn zero and treats a delivery as work", () => {
    const rows = new RpcGuiHistory().project([
      delivery("m0", 1), delivery("m1", 1), work("m2.0", 1), input("m3", 2),
      input("m4", 2), delivery("m5", 2), input("m6", 2),
    ]);
    expect(rows.map(row => row.turn)).toEqual([0, 0, 0, 1, 1, 1, 2]);
  });

  it("keeps a Plannotator decision and the reaction in the same turn", () => {
    const decision = input("review", 2, "Plannotator: notes.md (pn-12ab) — Feedback · 2 comments.\nTarget: /docs/notes.md\n\nPlease revise.");
    const rows = new RpcGuiHistory().project([input("human", 1), work("before", 1), decision, work("after", 2)]);
    expect(rows.map(row => [row.kind, row.turn])).toEqual([["user", 1], ["assistant", 1], ["delivery", 1], ["assistant", 1]]);
    expect(rows[2]).toMatchObject({ text: decision.text, delivery: { title: "Plannotator", plannotator: { id: "pn-12ab" } } });
    expect(new RpcGuiHistory().project([input("near", 1, "Plannotator: notes.md (pn-12ab) — Approved")])[0]?.kind).toBe("user");
  });

  it.each([
    "Plannotator: notes.md (pn-12ab) — Approved.\nTarget: /docs/notes.md\n\nThe user approved.",
    "Plannotator: notes.md (pn-12ab) — Feedback · 2 comments.\nTarget: /docs/notes.md\n\n## Feedback\n\nPlease revise.",
    "Plannotator: PR #42 (pn-12ab) — Changes requested.\nTarget: https://github.com/example/project/pull/42\n\nPlease update.",
  ])("retains each review decision in History without creating a user turn", text => {
    const review = input("review", 2, text);
    const rows = new RpcGuiHistory().project([input("human", 1), work("before", 1), review, work("after", 2), input("next", 3)]);
    expect(rows.map(({ id, kind, turn }) => [id, kind, turn])).toEqual([
      ["human", "user", 1], ["before", "assistant", 1], ["review", "delivery", 1],
      ["after", "assistant", 1], ["next", "user", 2],
    ]);
    expect(rows[2]).toMatchObject({ text, delivery: { plannotator: { id: "pn-12ab" } } });
  });

  it("does not mistake ordinary text or an invalid envelope for a delivery", () => {
    const rows = [
      input("m0", 1, 'Please quote <hc from="t2v5">anything</hc>'),
      input("m1", 1, '<hc from="t2v5">anything</hc> and also this'),
      input("m2", 1, '<hc from="t2v5" reach="hc send t3 when done or stuck">anything</hc>'),
      work("m3.0", 1),
    ];
    expect(new RpcGuiHistory().project(rows)).toEqual(rows);
  });

  it("retains object identity for an unchanged RPC prefix but remaps changed branches", () => {
    const projection = new RpcGuiHistory();
    const prefix = input("m0", 1);
    const received = delivery("m2", 2);
    const reply = work("m3.0", 2);
    const initial = projection.project([prefix, work("m1.0", 1), received, reply]);
    const updated = projection.project([prefix, work("m1.0", 1), received, reply, work("m4.0", 2, "tool")]);
    expect(updated[0]).toBe(prefix);
    expect(updated[2]).toBe(initial[2]);
    expect(updated[3]).toBe(initial[3]);
    const branch = projection.project([prefix, work("m1.0", 1), input("m2", 2), reply]);
    expect(branch[3]).toBe(reply);
    expect(branch[3]?.turn).toBe(2);
  });

  it("adapts the same active branch used by the real RPC projector", () => {
    const human = (content: string): Message => ({ role: "user", content });
    const answer = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] });
    const messages = [human("Review the build"), answer("Working"), human(delivery("m2", 2).text!),
      answer("I have the result"), human("Next task")];
    const rpc = new RpcPreviewHistory();
    rpc.commit({ leafId: "4", entries: messages.map((message, index) => ({
      type: "message", id: String(index), parentId: index ? String(index - 1) : null, message,
    })) });
    const raw = rpc.rows();
    expect(raw.map(row => row.turn)).toEqual([1, 1, 2, 2, 3]);
    const rows = new RpcGuiHistory().project(raw);
    expect(rows.map(row => [row.id, row.kind, row.turn])).toEqual([
      ["m0", "user", 1], ["m1.0", "assistant", 1], ["m2", "delivery", 1],
      ["m3.0", "assistant", 1], ["m4", "user", 2],
    ]);
    expect(raw[2]).toMatchObject({ kind: "user", copyText: messages[2]?.content });
  });

  it("omits hidden Herdr stop notices and idle reminders from a synthetic saved branch", () => {
    const rpc = new RpcPreviewHistory();
    rpc.commit({ leafId: "3", entries: [
      { type: "message", id: "0", parentId: null, message: { role: "user", content: "Human" } },
      { type: "custom_message", id: "1", parentId: "0", customType: "herdr", display: false, content: "SYNTHETIC STOP NOTICE" },
      { type: "custom_message", id: "2", parentId: "1", customType: "herdr", display: false, content: "SYNTHETIC IDLE REMINDER" },
      { type: "message", id: "3", parentId: "2", message: { role: "user", content: '<hc from="t3nh">DELIVERY</hc>' } },
    ] });
    const rows = new RpcGuiHistory().project(rpc.rows());
    expect(rows.some(row => row.kind === "delivery" && row.text?.includes("DELIVERY"))).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("SYNTHETIC STOP NOTICE");
    expect(JSON.stringify(rows)).not.toContain("SYNTHETIC IDLE REMINDER");
  });

  it("preserves RPC turn changes attributable to hidden history events", () => {
    const rows = new RpcGuiHistory().project([
      input("m0", 1), work("m1.0", 1), work("m2.0", 2), delivery("m3", 4), work("m4.0", 4), input("m5", 5),
    ]);
    expect(rows.map(row => row.turn)).toEqual([1, 1, 2, 3, 3, 4]);
  });
});
