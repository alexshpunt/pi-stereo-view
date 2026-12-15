import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
// The same source is staged into the supervisor before the Pi process is replaced.
// @ts-expect-error The staged JavaScript has no separate declarations.
import { createPaneProxies } from "../src/rpc-pane-proxies.mjs";

const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function directory(): string {
  const root = fs.mkdtempSync(path.join(tmpdir(), "proxy-"));
  roots.push(root);
  return root;
}

async function backend(dir: string, name: string, label: string): Promise<string> {
  const target = path.join(dir, name);
  const sockets = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    const chunks: Buffer[] = [];
    socket.on("data", chunk => chunks.push(chunk));
    socket.on("end", () => socket.end(Buffer.concat([Buffer.from(label), ...chunks])));
  });
  server.listen(target);
  await once(server, "listening");
  closers.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return target;
}

async function peers(dir: string, label: string) {
  return {
    gui: await backend(dir, `${label}-s`, `${label}:gui:`),
    terminal: await backend(dir, `${label}-t`, `${label}:terminal:`),
    ask: await backend(dir, `${label}-a`, `${label}:ask:`),
    process: await backend(dir, `${label}-p`, `${label}:process:`),
  };
}

async function fixture() {
  const root = directory();
  const errors: Error[] = [];
  const proxy = await createPaneProxies(fs, net, path, root, process.getuid?.(), (error: Error) => errors.push(error));
  closers.push(() => proxy.close());
  return { root, proxy, errors };
}

function connect(endpoint: string): Promise<net.Socket> {
  const socket = net.createConnection({ path: endpoint, allowHalfOpen: true });
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

async function request(endpoint: string, value: Buffer): Promise<Buffer> {
  const socket = await connect(endpoint);
  const chunks: Buffer[] = [];
  socket.on("data", chunk => chunks.push(chunk));
  const ended = once(socket, "end");
  socket.end(value);
  await ended;
  return Buffer.concat(chunks);
}

async function closed(socket: net.Socket): Promise<void> {
  socket.resume();
  socket.once("end", () => socket.destroy());
  if (!socket.destroyed) await once(socket, "close");
}

test("routes each stable listener to its matching target without changing bytes or half-close", async () => {
  const { proxy, errors } = await fixture();
  const targetDir = directory();
  const targets = await peers(targetDir, "first");
  proxy.setTargets("generation-1", targets);
  const payload = Buffer.concat([Buffer.from("token=private\n"), Buffer.from([0, 0xff, 0x80]), Buffer.alloc(512 * 1024, 0x61)]);
  for (const name of ["gui", "terminal", "ask", "process"] as const) {
    expect(await request(proxy.paths[name], payload)).toEqual(Buffer.concat([Buffer.from(`first:${name}:`), payload]));
  }
  expect(errors).toEqual([]);
});

test("fails closed without targets and recovers when targets are published", async () => {
  const { proxy } = await fixture();
  const noTarget = await connect(proxy.paths.gui);
  await closed(noTarget);
  const targetDir = directory();
  const targets = await peers(targetDir, "next");
  proxy.setTargets("generation-1", { ...targets, ask: path.join(targetDir, "missing") });
  const unavailable = await connect(proxy.paths.ask);
  await closed(unavailable);
  proxy.setTargets("generation-2", { ...targets, process: undefined });
  const missingTarget = await connect(proxy.paths.process);
  await closed(missingTarget);
  expect((await request(proxy.paths.ask, Buffer.from("hello"))).toString()).toBe("next:ask:hello");
});

test("retains conservative per-incarnation bridge connection history", async () => {
  const { proxy } = await fixture();
  const never = { connected: false, everConnected: false };
  expect(proxy.bridgeState()).toEqual({ terminal: never, ask: never, process: never });
  const targetDir = directory();
  proxy.setTargets("g", await peers(targetDir, "bridge"));
  const terminal = await connect(proxy.paths.terminal);
  expect(proxy.bridgeState().terminal).toEqual({ connected: true, everConnected: true });
  const done = closed(terminal);
  proxy.clearTargets();
  await done;
  expect(proxy.bridgeState().terminal).toEqual({ connected: false, everConnected: true });
  const duringOutage = await connect(proxy.paths.ask);
  await closed(duringOutage);
  expect(proxy.bridgeState().ask).toEqual({ connected: false, everConnected: true });
  expect(proxy.bridgeState().process).toEqual(never);
});

test("fences existing connections before a new generation or disconnect", async () => {
  const { proxy } = await fixture();
  const targetDir = directory();
  const first = await peers(targetDir, "old");
  const second = await peers(targetDir, "new");
  proxy.setTargets("generation-1", first);
  const oldGui = await connect(proxy.paths.gui);
  const oldTerminal = await connect(proxy.paths.terminal);
  const oldGuiClosed = closed(oldGui);
  const oldTerminalClosed = closed(oldTerminal);
  proxy.setTargets("generation-2", second);
  await Promise.all([oldGuiClosed, oldTerminalClosed]);
  expect((await request(proxy.paths.gui, Buffer.from("payload"))).toString()).toBe("new:gui:payload");
  const active = await connect(proxy.paths.ask);
  const activeClosed = closed(active);
  proxy.clearTargets();
  await activeClosed;
  const disconnected = await connect(proxy.paths.gui);
  await closed(disconnected);
});

test("rejects unsafe targets without retaining the previous route", async () => {
  const { proxy } = await fixture();
  const targetDir = directory();
  proxy.setTargets("generation-1", await peers(targetDir, "good"));
  const active = await connect(proxy.paths.gui);
  const activeClosed = closed(active);
  expect(() => proxy.setTargets("generation-2", { gui: proxy.paths.gui, terminal: "/tmp/t", ask: "/tmp/a" })).toThrow();
  expect(() => proxy.setTargets("generation-2", { gui: path.join(path.dirname(proxy.paths.gui), "e"), terminal: "/tmp/t", ask: "/tmp/a" })).toThrow();
  await activeClosed;
  const disconnected = await connect(proxy.paths.gui);
  await closed(disconnected);
});

test("closes only its own listeners and never removes broker targets or sibling files", async () => {
  const { root, proxy } = await fixture();
  const targetDir = directory();
  const targets = await peers(targetDir, "owned-by-broker");
  fs.writeFileSync(path.join(root, "e"), "escape");
  proxy.setTargets("generation-1", targets);
  await proxy.close();
  await proxy.close();
  expect(fs.readFileSync(path.join(root, "e"), "utf8")).toBe("escape");
  for (const target of Object.values(targets)) expect(fs.lstatSync(target).isSocket()).toBe(true);
  for (const endpoint of Object.values(proxy.paths) as string[]) expect(fs.existsSync(endpoint)).toBe(false);
});

test("a listener collision leaves the existing endpoint intact and rolls back only newly opened listeners", async () => {
  const root = directory();
  const occupied = await backend(root, "t", "occupied:");
  await expect(createPaneProxies(fs, net, path, root, process.getuid?.(), () => {})).rejects.toThrow();
  expect(fs.lstatSync(occupied).isSocket()).toBe(true);
  expect(fs.existsSync(path.join(root, "s"))).toBe(false);
  expect((await request(occupied, Buffer.from("hello"))).toString()).toBe("occupied:hello");
});

test("rejects a directory that is not private", async () => {
  const root = directory();
  fs.chmodSync(root, 0o755);
  await expect(createPaneProxies(fs, net, path, root, process.getuid?.(), () => {})).rejects.toThrow();
  expect(fs.existsSync(path.join(root, "s"))).toBe(false);
});
