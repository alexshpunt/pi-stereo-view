import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listenTeleportChannel } from "../src/rpc-pane-teleport-channel.ts";

let directory: string;
let channel: Awaited<ReturnType<typeof listenTeleportChannel>> | undefined;
const record = "/private/op.json";
const id = "946f5e54-cfbb-4d60-865a-4b9d1c5d9897";

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "teleport-channel-")); });
afterEach(async () => {
  await channel?.close();
  channel = undefined;
  rmSync(directory, { recursive: true, force: true });
});

async function request(path: string, value: unknown): Promise<unknown> {
  const socket = createConnection(path);
  socket.on("error", () => {});
  await once(socket, "connect");
  socket.write(JSON.stringify(value) + "\n");
  let response = "";
  socket.setEncoding("utf8");
  socket.on("data", text => { response += text; });
  await new Promise<void>(resolve => socket.once("close", () => resolve()));
  return response ? JSON.parse(response) : undefined;
}

describe.skipIf(process.platform === "win32")("Teleport broker channel", () => {
  it("routes each operation and supports an arrival that waits for readiness", async () => {
    const calls: unknown[] = [];
    let release!: () => void;
    let received!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    const arriving = new Promise<void>(resolve => { received = resolve; });
    channel = await listenTeleportChannel(directory, {
      async restart(path) { calls.push(["restart", path]); },
      async arrived(path, operation) { calls.push(["arrived", path, operation]); received(); await ready; return { committed: true }; },
      async abort(path, operation, error) { calls.push(["abort", path, operation, error]); },
    });
    const token = channel.rotateToken();
    const base = { version: 1, token, record };
    expect(await request(channel.socket, { ...base, op: "restart" })).toEqual({ accepted: true });
    const arrival = request(channel.socket, { ...base, op: "arrived", id });
    await arriving;
    const next = channel.rotateToken();
    release();
    expect(await arrival).toEqual({ committed: true });
    expect(await request(channel.socket, { ...base, token: next, op: "abort", id, error: "fixture failure" })).toEqual({ committed: false, error: "fixture failure" });
    expect(calls).toEqual([["restart", record], ["arrived", record, id], ["abort", record, id, "fixture failure"]]);
  });

  it("starts an accepted operation once the acknowledgement is flushed", async () => {
    let done!: (value: string) => void;
    const delivery = new Promise<string>(resolve => { done = resolve; });
    channel = await listenTeleportChannel(directory, {
      async restart() { return result => done(result); },
      async arrived() { return { committed: true }; }, async abort() {},
    });
    const token = channel.rotateToken();
    expect(await request(channel.socket, { version: 1, token, op: "restart", record })).toEqual({ accepted: true });
    expect(await delivery).toBe("flushed");
  });

  it("continues a durably accepted operation if its requester disconnects", async () => {
    let release!: () => void;
    let entered!: () => void;
    let done!: (delivery: string) => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const accepted = new Promise<void>(resolve => { entered = resolve; });
    const delivery = new Promise<string>(resolve => { done = resolve; });
    let calls = 0;
    channel = await listenTeleportChannel(directory, {
      async restart() { entered(); await gate; return result => { calls++; done(result); }; },
      async arrived() { return { committed: true }; }, async abort() {},
    });
    const token = channel.rotateToken();
    const socket = createConnection(channel.socket);
    socket.on("error", () => {});
    await once(socket, "connect");
    socket.write(JSON.stringify({ version: 1, token, op: "restart", record }) + "\n");
    await accepted;
    socket.destroy();
    release();
    expect(["flushed", "disconnected"]).toContain(await delivery);
    expect(calls).toBe(1);
  });

  it("rejects stale credentials and malformed requests without calling handlers", async () => {
    const calls: string[] = [];
    channel = await listenTeleportChannel(directory, {
      async restart() { calls.push("restart"); },
      async arrived() { calls.push("arrived"); return { committed: true }; },
      async abort() { calls.push("abort"); },
    });
    const stale = channel.rotateToken();
    const token = channel.rotateToken();
    expect(token).not.toBe(stale);
    expect(await request(channel.socket, { version: 1, token: stale, op: "restart", record })).toBeUndefined();
    expect(await request(channel.socket, { version: 2, token, op: "restart", record })).toBeUndefined();
    expect(await request(channel.socket, { version: 1, token, op: "arrived", record })).toBeUndefined();
    expect(await request(channel.socket, { version: 1, token, op: "restart", record: "relative" })).toBeUndefined();
    expect(await request(channel.socket, { version: 1, token, op: "restart", record: "/" + "x".repeat(20000) })).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("does not leak internal failures in replies", async () => {
    channel = await listenTeleportChannel(directory, {
      async restart() { throw new Error("private details"); },
      async arrived() { throw new Error("private details"); },
      async abort() { throw new Error("private details"); },
    });
    const token = channel.rotateToken();
    const result = await request(channel.socket, { version: 1, token, op: "restart", record });
    expect(result).toMatchObject({ accepted: false, error: expect.any(String) });
    expect(JSON.stringify(result)).not.toContain("private details");
  });

  it("refuses a directory accessible by other users", async () => {
    chmodSync(directory, 0o755);
    await expect(listenTeleportChannel(directory, {
      async restart() {}, async arrived() { return { committed: true }; }, async abort() {},
    })).rejects.toThrow();
  });
});
