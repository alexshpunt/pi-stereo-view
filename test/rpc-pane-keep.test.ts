import { once } from "node:events";
import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmRecoveryReady, keepRecovery, withSocketCore } from "../src/rpc-pane-keep.ts";

type Request = { id: number; method: string; params: Record<string, unknown> };
type Handler = (request: Request, socket: Socket) => void | Promise<void>;
const terminal = "t9";
const pid = 1234;
const features = ["recovery_record", "exit_fallback", "exit_fallback_ready", "exit_fallback_fenced_recovery"];
const env = { HERDR_PI_LOGIN_EXEC: "/installed path/login-exec.sh", HERDR_PI_LOGIN_SHELL: "/usr/bin/bash" };
const loginArgv = ["/bin/sh", env.HERDR_PI_LOGIN_EXEC, env.HERDR_PI_LOGIN_SHELL, "/usr/bin/node", "/pi.js"];
const owner = { state: "live", keep: true, pid, argv: loginArgv, exit_fallback: { env_policy: "login" }, recovery: { revision: 7 } };
const record = { command: ["/usr/bin/node", "/runtime.ts", "recover"], folder: "/work", env: { PI_OFFLINE: "1" } };
const prefixed = { ...record, command: ["/bin/sh", env.HERDR_PI_LOGIN_EXEC, env.HERDR_PI_LOGIN_SHELL, ...record.command] };
const reply = (socket: Socket, id: number, result: unknown) => socket.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
const conflict = (socket: Socket, id: number) => socket.write(JSON.stringify({ jsonrpc: "2.0", id,
  error: { code: -32000, message: "The recovery record changed.", data: { kind: "conflict" } } }) + "\n");

let dir: string;
let path: string;
const servers = new Set<Server>();
const sockets = new Set<Socket>();
const harnessErrors: unknown[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "stereo-core-"));
  path = join(dir, "core.sock");
});
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await Promise.all([...servers].map(server => new Promise(resolve => server.close(resolve))));
  servers.clear();
  sockets.clear();
  rmSync(dir, { recursive: true, force: true });
  expect(harnessErrors.splice(0)).toEqual([]);
});

async function listen(handle: Handler) {
  const requests: (Request & { connection: number })[] = [];
  let connections = 0;
  const server = createServer(socket => {
    const connection = ++connections;
    sockets.add(socket);
    socket.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "ECONNRESET" && error.code !== "EPIPE") harnessErrors.push(error); });
    socket.once("close", () => { sockets.delete(socket); });
    const lines = createInterface({ input: socket });
    void (async () => {
      for await (const line of lines) {
        const request: Request = JSON.parse(line);
        requests.push({ ...request, connection });
        await handle(request, socket);
      }
    })().catch(error => { harnessErrors.push(error); socket.destroy(); });
  });
  const listening = once(server, "listening");
  server.listen(path);
  await listening;
  servers.add(server);
  return requests;
}

function core(advertised: string[], current: unknown = owner): Handler {
  return ({ method, id }, socket) => { reply(socket, id, method === "hello" ? { features: advertised } : method === "terminal.get" ? current : {}); };
}

const keep = (ambient = env) => keepRecovery(path, terminal, pid, record, ambient);

describe.skipIf(process.platform !== "linux")("keeping a pane's recovery through its direct Core connection", () => {
  it.each(["reply", "timeout", "cancel"])("handles a slow Core request: %s", async outcome => {
    let received!: (value: { request: Request; socket: Socket }) => void;
    const requestReceived = new Promise<{ request: Request; socket: Socket }>(resolve => { received = resolve; });
    await listen((request, socket) => { received({ request, socket }); });
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const call = withSocketCore(path, core => core("terminal.get", {}), controller.signal);
      // Attach rejection handling before advancing the clock.
      const result: Promise<{ value?: unknown; error?: unknown }> = call.then(value => ({ value }), error => ({ error }));
      const { request, socket } = await requestReceived;
      await vi.advanceTimersByTimeAsync(11_000);
      if (outcome === "reply") {
        reply(socket, request.id, { ok: true });
        expect(await result).toEqual({ value: { ok: true } });
      } else if (outcome === "timeout") {
        await vi.advanceTimersByTimeAsync(49_000);
        expect((await result).error).toBeInstanceOf(Error);
      } else {
        controller.abort();
        expect((await result).error).toBeInstanceOf(Error);
      }
    } finally { vi.useRealTimers(); }
  });

  it("prefixes a durable record only after hello and the owner read on the same connection", async () => {
    const requests = await listen(core(features));
    await keep();
    expect(requests.map(({ connection, method }) => [connection, method])).toEqual([[1, "hello"], [1, "terminal.get"], [1, "terminal.keep"]]);
    expect(requests.at(-1)?.params).toEqual({ terminal, recover: prefixed, expect_revision: 7 });
  });

  it("sends plain argv to a Core without durable records, even with login markers", async () => {
    const requests = await listen(core(features.filter(feature => feature !== "recovery_record")));
    await keep();
    expect(requests.at(-1)?.params).toEqual({ terminal, recover: record.command });
  });

  it.each(features.slice(1))("sends a plain durable record without %s", async missing => {
    const requests = await listen(core(features.filter(feature => feature !== missing)));
    await keep();
    expect(requests.at(-1)?.params).toEqual({ terminal, recover: record, expect_revision: 7 });
  });

  it.each([undefined, { env_policy: "record" }])("sends a plain durable record when fallback is %j", async exit_fallback => {
    const requests = await listen(core(features, { ...owner, exit_fallback, recovery: null }));
    await keep();
    expect(requests.at(-1)?.params).toEqual({ terminal, recover: record, expect_revision: 0 });
  });

  it.each([
    { ...env, HERDR_PI_LOGIN_EXEC: "login-exec.sh" },
    { ...env, HERDR_PI_LOGIN_EXEC: "/installed/other.sh" },
    { ...env, HERDR_PI_LOGIN_SHELL: "bash" },
  ])("sends a plain durable record for invalid login markers (%j)", async ambient => {
    const requests = await listen(core(features));
    await keep(ambient);
    expect(requests.at(-1)?.params).toEqual({ terminal, recover: record, expect_revision: 7 });
  });

  it.each([
    { argv: loginArgv, ambient: { ...env, HERDR_PI_LOGIN_EXEC: "/other/login-exec.sh" } },
    { argv: loginArgv, ambient: { ...env, HERDR_PI_LOGIN_SHELL: "/usr/bin/zsh" } },
    { argv: undefined, ambient: env },
  ])("sends plain argv when the login markers are not confirmed by the owning record (%j)", async ({ argv, ambient }) => {
    const requests = await listen(core(features, { ...owner, argv }));
    await keep(ambient);
    expect(requests.at(-1)?.params).toEqual({ terminal, recover: record, expect_revision: 7 });
    expect(requests.find(({ method }) => method === "terminal.get")?.params.fields).toContain("argv");
  });

  it.each([{ pid: pid + 1 }, { keep: false }, { state: "exited" }])("does not write when the pane is not owned and kept (%j)", async fields => {
    const requests = await listen(core(features, { ...owner, ...fields }));
    await expect(keep()).rejects.toThrow("Only the root of this kept pane");
    expect(requests.map(({ method }) => method)).toEqual(["hello", "terminal.get"]);
  });

  it("retries an explicit CAS conflict on the same connection using the new revision and policy", async () => {
    let changed = false;
    const requests = await listen((request, socket) => {
      if (request.method === "terminal.keep" && !changed) {
        changed = true;
        conflict(socket, request.id);
        return;
      }
      core(features, changed ? { ...owner, recovery: { revision: 8 }, exit_fallback: null } : owner)(request, socket);
    });
    await keep();
    expect(requests.every(({ connection }) => connection === 1)).toBe(true);
    expect(requests.filter(({ method }) => method === "terminal.keep").map(({ params }) => params)).toEqual([
      { terminal, recover: prefixed, expect_revision: 7 }, { terminal, recover: record, expect_revision: 8 },
    ]);
  });

  it("does not retry a conflict if the pane's owner changed", async () => {
    let changed = false;
    const requests = await listen((request, socket) => {
      if (request.method === "terminal.keep") {
        changed = true;
        conflict(socket, request.id);
        return;
      }
      core(features, changed ? { ...owner, pid: pid + 1 } : owner)(request, socket);
    });
    await expect(keep()).rejects.toThrow("Only the root of this kept pane");
    expect(requests.map(({ method }) => method)).toEqual(["hello", "terminal.get", "terminal.keep", "terminal.get"]);
  });

  it.each(["hello", "terminal.keep"])("does not reconnect after the Core is replaced during %s", async interrupted => {
    let replacement: Awaited<ReturnType<typeof listen>> | undefined;
    await listen(async (request, socket) => {
      if (socket.writableEnded) return;
      if (request.method !== interrupted) return core(features)(request, socket);
      unlinkSync(path);
      replacement = await listen(core([]));
      if (interrupted === "hello") reply(socket, request.id, { features });
      socket.end();
    });
    await expect(keep()).rejects.toThrow("The pane lost its Core connection.");
    expect(replacement).toEqual([]);
  });

  it("rechecks hello when retrying readiness after a Core replacement", async () => {
    let replacement: Awaited<ReturnType<typeof listen>> | undefined;
    const original = await listen(async (request, socket) => {
      if (request.method !== "terminal.get") return core(features)(request, socket);
      unlinkSync(path);
      replacement = await listen(core([]));
      socket.destroy();
    });
    await confirmRecoveryReady(path, terminal, pid, "current-launch", AbortSignal.timeout(3000));
    expect(original.filter(({ method }) => method === "terminal.recovery_ready")).toHaveLength(0);
    expect(replacement?.map(({ method }) => method)).toEqual(["hello"]);
  });
});
