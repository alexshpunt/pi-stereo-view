import { expect, it } from "vitest";
import { RpcPreviewSendQueue } from "../src/rpc-preview-send-queue.ts";

it("keeps queued occurrences separate and uses the order Pi actually dequeues", () => {
  const queue = new RpcPreviewSendQueue();
  queue.update(["same", "other", "same"], ["same"]);
  const ids = queue.rows().map(row => row.id);
  queue.update(["other", "same"], ["same"]);
  expect(queue.rows().map(row => row.id)).toEqual(ids.slice(1));
  expect(queue.messageStarted({ role: "user", content: "same" }, 100)).toEqual({ mode: "steer", at: 100 });

  queue.update(["other", "same"], []);
  expect(queue.rows().map(row => row.id)).toEqual(ids.slice(1, 3));
  expect(queue.messageStarted({ role: "user", content: "same" }, 200)).toEqual({ mode: "followUp", at: 200 });
});

it("reconciles an accepted transformed draft and drops a rejected in-flight attempt", () => {
  const queue = new RpcPreviewSendQueue();
  queue.begin("original draft", "steer");
  const [send] = queue.rows();
  expect(send).toMatchObject({ text: "original draft", pendingSend: { state: "sending", mode: "steer" } });
  queue.update(["transformed draft"], []);
  queue.finish();
  expect(queue.rows()).toEqual([expect.objectContaining({ id: send?.id, text: "transformed draft",
    pendingSend: { state: "queued", mode: "steer" } })]);

  queue.begin("rejected", "followUp");
  queue.finish();
  expect(queue.rows().map(row => row.text)).toEqual(["transformed draft"]);
});

it("does not deliver a cleared item or match a later prompt after Pi settles", () => {
  const queue = new RpcPreviewSendQueue();
  queue.update([], ["can be cleared"]);
  queue.update([], []);
  expect(queue.rows()).toEqual([]);
  queue.settle();
  expect(queue.messageStarted({ role: "user", content: "can be cleared" }, 100)).toBeUndefined();

  queue.update(["unrelated"], []);
  queue.update([], []);
  expect(queue.messageStarted({ role: "user", content: "another prompt" }, 200)).toBeUndefined();
  expect(queue.messageStarted({ role: "user", content: "unrelated" }, 200)).toBeUndefined();
});
