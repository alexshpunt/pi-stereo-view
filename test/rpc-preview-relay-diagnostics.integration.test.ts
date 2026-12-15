import { afterEach, expect, it } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { RpcPreviewClient } from "../herdr/mods/stereo-view/rpc-preview-client.js";

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

it("records a private bounded relay lifecycle without recording traffic", async () => {
  const dir = fs.mkdtempSync("/tmp/pi-rpc-preview-");
  directories.push(dir);
  const socket = path.join(dir, "s");
  const log = path.join(dir, "relay.diagnostic.log");
  fs.writeFileSync(log, "x".repeat(64 * 1024 - 1), { mode: 0o600 });
  const server = net.createServer();
  server.listen(socket);
  await once(server, "listening");
  let relay: ChildProcess | undefined;
  const client = new RpcPreviewClient((program, args) => {
    relay = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"] });
    return { onLine() {}, onExit() {}, write() {}, kill() {} };
  }, { timer: { after() {} } }, { socket }, () => {}, () => {});
  try {
    const [peer] = await once(server, "connection") as [net.Socket];
    peer.write("private-message-not-for-log\n");
    peer.destroy();
    await once(relay!, "exit");
    const stat = fs.statSync(log);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(stat.size).toBeLessThanOrEqual(64 * 1024);
    const content = fs.readFileSync(log, "utf8");
    const records = content.trim().split("\n").map(line => JSON.parse(line));
    expect(records.map(record => record.event)).toEqual(expect.arrayContaining(["start", "connect", "close"]));
    expect(records.every(record => record.pid === relay!.pid && typeof record.at === "string")).toBe(true);
    expect(content).not.toContain("private-message-not-for-log");
  } finally { client.close(); relay?.kill(); server.close(); }
});
it("does not follow a diagnostic log symlink", async () => {
  const dir = fs.mkdtempSync("/tmp/pi-rpc-preview-");
  directories.push(dir);
  const socket = path.join(dir, "s");
  const target = path.join(dir, "sentinel");
  fs.writeFileSync(target, "unchanged", { mode: 0o600 });
  fs.symlinkSync(target, path.join(dir, "relay.diagnostic.log"));
  const server = net.createServer();
  server.listen(socket);
  await once(server, "listening");
  let relay: ChildProcess | undefined;
  const client = new RpcPreviewClient((program, args) => {
    relay = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"] });
    return { onLine() {}, onExit() {}, write() {}, kill() {} };
  }, { timer: { after() {} } }, { socket }, () => {}, () => {});
  try {
    const [peer] = await once(server, "connection") as [net.Socket];
    peer.destroy();
    await once(relay!, "exit");
    expect(fs.readFileSync(target, "utf8")).toBe("unchanged");
  } finally { client.close(); relay?.kill(); server.close(); }
});
