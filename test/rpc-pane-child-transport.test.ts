import { once } from "node:events";
import { MessageChannel } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { RpcPaneProcess } from "../src/rpc-pane-process.ts";

describe("supervised RPC process transport", () => {
  it("routes each launch and its pipe events by child identity", async () => {
    const { port1, port2 } = new MessageChannel();
    try {
      const firstLaunch = once(port2, "message");
      const first = new RpcPaneProcess(port1, "pi", ["first"], {}, "/first");
      const [launch1] = await firstLaunch;
      expect(launch1.cwd).toBe("/first");
      expect(typeof launch1.childId).toBe("string");
      const firstClosed = once(first, "close");
      port2.postMessage({ type: "pi-closed", childId: launch1.childId, code: 0, signal: null });
      await firstClosed;

      const secondLaunch = once(port2, "message");
      const second = new RpcPaneProcess(port1, "pi", ["second"], {}, "/second");
      const [launch2] = await secondLaunch;
      expect(launch2.cwd).toBe("/second");
      expect(launch2.childId).not.toBe(launch1.childId);
      const spawned = once(second, "spawn");
      port2.postMessage({ type: "pi-spawned", childId: launch1.childId, pid: 123 });
      port2.postMessage({ type: "pi-spawned", childId: launch2.childId, pid: 456 });
      await spawned;
      expect(second.pid).toBe(456);
      const output = once(second.stdout, "data");
      port2.postMessage({ type: "pi-output", childId: launch1.childId, chunk: Buffer.from("old") });
      port2.postMessage({ type: "pi-output", childId: launch2.childId, chunk: Buffer.from("new") });
      expect(Buffer.from((await output)[0]).toString()).toBe("new");
      const secondClosed = once(second, "close");
      port2.postMessage({ type: "pi-closed", childId: launch1.childId, code: 1, signal: null });
      port2.postMessage({ type: "pi-closed", childId: launch2.childId, code: 0, signal: null });
      expect((await secondClosed)[0]).toBe(0);
    } finally {
      port1.close();
      port2.close();
    }
  });
});
