import { once } from "node:events";
import { MessageChannel } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { RpcPaneProcess } from "../src/rpc-pane-process.ts";
import { RPC_PANE_BROKER_PROTOCOL_VERSION } from "../src/rpc-pane-broker-contract.ts";

describe("attached RPC process transport", () => {
  it("exchanges pipe data without taking process ownership on attach or detach", async () => {
    const { port1, port2 } = new MessageChannel();
    const messages: unknown[] = [];
    port2.on("message", message => messages.push(message));
    try {
      const process = RpcPaneProcess.attach(port1, {
        protocolVersion: RPC_PANE_BROKER_PROTOCOL_VERSION, childId: "existing", pid: 123,
      });
      expect(process.pid).toBe(123);
      expect(process.ownership).toBe("attached");
      let closed = false;
      process.on("close", () => { closed = true; });
      const output = once(process.stdout, "data");
      port2.postMessage({ type: "pi-output", childId: "other", chunk: Buffer.from("wrong") });
      port2.postMessage({ type: "pi-output", childId: "existing", chunk: Buffer.from("hello") });
      expect(Buffer.from((await output)[0]).toString()).toBe("hello");
      const wrote = new Promise<void>((resolve, reject) => process.stdin.write("input", error => error ? reject(error) : resolve()));
      await new Promise(resolve => setImmediate(resolve));
      port2.postMessage({ type: "pi-written", childId: "existing" });
      await wrote;
      process.stdin.end();
      process.kill();
      process.detach();
      await new Promise(resolve => setImmediate(resolve));
      expect(messages.map(message => (message as { type: string }).type).sort()).toEqual(["pi-drained", "pi-input"]);
      expect(closed).toBe(false);
    } finally {
      port1.close();
      port2.close();
    }
  });

  it("rejects incompatible versions and invalid identities before touching the port", () => {
    const { port1, port2 } = new MessageChannel();
    try {
      expect(() => RpcPaneProcess.attach(port1, { protocolVersion: 999, childId: "existing", pid: 123 } as never)).toThrow();
      expect(() => RpcPaneProcess.attach(port1, { protocolVersion: RPC_PANE_BROKER_PROTOCOL_VERSION, childId: "", pid: 123 })).toThrow();
      expect(() => RpcPaneProcess.attach(port1, { protocolVersion: RPC_PANE_BROKER_PROTOCOL_VERSION, childId: "existing", pid: 0 })).toThrow();
      expect(port1.listenerCount("message")).toBe(0);
    } finally {
      port1.close();
      port2.close();
    }
  });

  it("fails a pending write and ignores further output on detach", async () => {
    const { port1, port2 } = new MessageChannel();
    try {
      const process = RpcPaneProcess.attach(port1, { protocolVersion: RPC_PANE_BROKER_PROTOCOL_VERSION, childId: "existing", pid: 123 });
      process.stdin.on("error", () => {});
      const written = new Promise<Error | null | undefined>(resolve => process.stdin.write("pending", resolve));
      await once(port2, "message");
      process.detach();
      expect(await written).toBeInstanceOf(Error);
      expect(port1.listenerCount("message")).toBe(0);
    } finally {
      port1.close();
      port2.close();
    }
  });
});

describe("supervised RPC process transport", () => {
  it("routes each launch and its pipe events by child identity", async () => {
    const { port1, port2 } = new MessageChannel();
    try {
      const firstLaunch = once(port2, "message");
      const first = new RpcPaneProcess(port1, "pi", ["first"], {}, "/first");
      const [launch1] = await firstLaunch;
      expect(first.ownership).toBe("launched");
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
