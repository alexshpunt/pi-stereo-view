import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test } from "vitest";
import { ProcessBridgeHub } from "../src/process-bridge-hub.ts";
import { registerProcessBridge } from "../src/process-bridge.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function records(socket: Socket) {
  const messages: Record<string, any>[] = [];
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (text: string) => {
    buffer += text;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      messages.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
  });
  return messages;
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for bridge event");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test("views receive process changes and a confirmed stop reports one user action", async () => {
  const directory = await mkdtemp(join(tmpdir(), "process-bridge-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const hub = await ProcessBridgeHub.listen(directory);
  cleanup.push(() => hub.close());
  const server = createServer();
  await new Promise<void>(resolve => server.listen(join(directory, "view"), resolve));
  cleanup.push(() => { server.close(); });
  const accepted = new Promise<Socket>(resolve => server.once("connection", resolve));
  const client = connect(join(directory, "view"));
  cleanup.push(() => { client.destroy(); });
  const messages = records(client);
  const view = await accepted;
  cleanup.push(() => { view.destroy(); });
  expect(hub.subscriberCount).toBe(0);
  hub.subscribe(view);
  expect(hub.subscriberCount).toBe(1);
  await until(() => messages.some(message => message.type === "processes.state"));
  expect(messages).not.toContainEqual(expect.objectContaining({ type: "processes.snapshot" }));

  const bus = new EventEmitter();
  bus.on("agent-ide:processes:request", payload => {
    expect(payload).toEqual({ version: 1 });
    bus.emit("agent-ide:processes", { version: 1, processes: [] });
  });
  let shutdown: (() => Promise<void>) | undefined;
  const pi = { events: bus, on: (_name: string, handler: () => Promise<void>) => { shutdown = handler; } } as unknown as ExtensionAPI;
  Object.assign(process.env, hub.env());
  registerProcessBridge(pi);
  cleanup.push(async () => { await shutdown?.(); });
  await until(() => messages.some(message => message.type === "processes.snapshot"));
  expect(messages).toContainEqual({ type: "processes.snapshot", processes: [] });
  const held = { address: "shell:worker", kind: "shell", title: "Worker", description: "work", status: "running" };
  bus.emit("agent-ide:processes", { version: 1, processes: [held] });
  await until(() => messages.some(message => message.type === "processes.snapshot" && message.processes.length === 1));
  expect(messages).toContainEqual({ type: "processes.snapshot", processes: [held] });

  const actions: unknown[] = [];
  bus.on("herdr:user-action", action => actions.push(action));
  bus.on("agent-ide:kill", request => {
    expect(request.address).toBe(held.address);
    bus.emit("agent-ide:kill-result", { version: 1, address: request.address, outcome: "stopped" });
  });
  expect(await hub.kill(view, held.address)).toEqual({ outcome: "stopped" });
  expect(actions).toEqual([{ version: 1, action: "kill", address: held.address }]);
  await hub.action("send", { text: "hello" });
  await hub.action("stop", { turn: 3 });
  await until(() => actions.length === 3);
  expect(actions.slice(1)).toEqual([{ version: 1, action: "send", text: "hello" }, { version: 1, action: "stop", turn: 3 }]);
  bus.removeAllListeners("agent-ide:kill");
  let requests = 0;
  bus.on("agent-ide:kill", () => { requests++; });
  const first = hub.kill(view, "shell:slow");
  await until(() => requests === 1);
  expect(await hub.kill(view, "shell:slow")).toEqual(expect.objectContaining({ outcome: "failed", message: expect.stringContaining("blocked") }));
  expect(requests).toBe(1);
  bus.emit("agent-ide:kill-result", { version: 1, address: "shell:slow", outcome: "failed" });
  expect(await first).toEqual({ outcome: "failed" });
  const retry = hub.kill(view, "shell:slow");
  await until(() => requests === 2);
  bus.emit("agent-ide:kill-result", { version: 1, address: "shell:slow", outcome: "unknown" });
  expect(await retry).toEqual({ outcome: "unknown" });
  await shutdown?.();
  await until(() => !hub.connected);
  await expect(hub.action("send", { text: "lost" })).rejects.toThrow();
  expect(actions).toHaveLength(3);
  client.destroy();
  await until(() => hub.subscriberCount === 0);
});
