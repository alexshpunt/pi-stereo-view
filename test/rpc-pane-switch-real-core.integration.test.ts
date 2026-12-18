import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectRoute, coreBinary, diagnosticLines, handoffTuiToGui, hooksExtension, modelExtension,
  orchestrationExtension, pasteExtension, piEntry, realCoreAvailable, recordedArgv, startRealCore, until,
  type PiLabel, type RealCore, type Route, type TerminalRecord,
} from "./real-core-support.ts";

const available = realCoreAvailable(coreBinary, pasteExtension, orchestrationExtension);
let current: RealCore | undefined;
let counter = 0;

afterEach(async () => {
  await current?.cleanup();
  current = undefined;
});

async function setup(options: Parameters<typeof startRealCore>[0] = {}) {
  current = await startRealCore({ prefix: "switch", shared: false, ...options });
  await current.start();
  return current;
}

async function waitTuiReady(app: RealCore, terminal: Awaited<ReturnType<typeof launchTui>>) {
  const { record, pi } = await app.waitPi(terminal.name, value => !!value.socket && !!value.token && !value.rpcOwner);
  const label = JSON.parse(record.labels["herdr.pi"] ?? "{}") as { rpcRefusal?: string };
  if (label.rpcRefusal) throw new Error(`Pi TUI refused GUI v2: ${label.rpcRefusal}`);
  return pi;
}

async function switchTuiToGui(app: RealCore, terminal: Awaited<ReturnType<typeof launchTui>>) {
  await waitTuiReady(app, terminal);
  return await handoffTuiToGui(terminal.name, app);
}

async function launchTui(app: RealCore, options: { sessionId?: string; sessionFile?: string } = {}) {
  const name = `switch-${++counter}`;
  const sessionId = options.sessionId ?? randomUUID();
  const sessionFile = options.sessionFile ?? join(app.work, `session-${sessionId}.jsonl`);
  if (!existsSync(sessionFile)) {
    const timestamp = "2026-01-01T00:00:00.000Z";
    await writeFile(sessionFile, [
      { type: "session", version: 3, id: sessionId, timestamp, cwd: app.work },
      { type: "message", id: "seed-message", parentId: null, timestamp,
        message: { role: "user", content: [{ type: "text", text: "Saved TUI history" }], timestamp: Date.parse(timestamp) } },
    ].map(entry => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
  }
  const extension = join(dirname(app.runtime()), "index.ts");
  const args = ["--session", sessionFile, "-ne", "-ns", "-np",
    "-e", hooksExtension, "-e", extension, "-e", modelExtension, "-e", pasteExtension!, "-e", orchestrationExtension!,
    "--model", "offline/fixture", "--thinking", "off"];
  await app.run(name, [process.execPath, await realpath(piEntry), ...args], { cwd: app.work });
  return { name, sessionId, sessionFile, args };
}

async function returnToTui(app: RealCore, name: string, route: Route, sessionId: string, oldRpcPid: number) {
  const client = await connectRoute(route.socket);
  try {
    const result = await client.request("handoff", { mode: "tui", draft: false, owner: route.owner, session: route.session });
    expect(result).toEqual({ outcome: "switching" });
  } finally { client.close(); }
  return await until(async () => {
    const record = await app.get(name);
    if (!record || record.state !== "live" || record.labels["herdr.view"] !== "tui" || record.labels["herdr.rpc"]) return;
    let pi: PiLabel;
    try { pi = JSON.parse(record.labels["herdr.pi"] ?? "") as PiLabel; } catch { return; }
    if (!pi || pi.rpcOwner || !pi.socket || !pi.token || pi.session !== sessionId || pi.pid === oldRpcPid) return;
    return { record, pi };
  }, "reopened TUI Pi", 60_000) as { record: TerminalRecord; pi: PiLabel };
}

async function waitFailedSwitchTui(app: RealCore, name: string, terminal: Awaited<ReturnType<typeof launchTui>>, oldLabel: string) {
  return await until(async () => {
    const record = await app.get(name);
    if (!record || record.state !== "live") return;
    const note = record.labels["herdr.rpc.error"];
    if (record.labels["herdr.view"] !== "tui" || record.labels["herdr.rpc"] || note !== "Pi stopped. Opening the saved session in TUI…") return;
    let pi: PiLabel;
    try { pi = JSON.parse(record.labels["herdr.pi"] ?? "") as PiLabel; } catch { return; }
    if (!pi || pi.rpcOwner || !pi.socket || !pi.token || pi.session !== terminal.sessionId || record.labels["herdr.pi"] === oldLabel) return;
    return { record, pi };
  }, "reopened TUI after failed switch", 60_000) as { record: TerminalRecord; pi: PiLabel };
}

const copyRuntimeBroker = (runtime: string) => join(dirname(dirname(runtime)), "scripts/serve-herdr-rpc-preview.ts");

describe.skipIf(!available)("switching a real Pi TUI to GUI v2 on real Core and Pi", () => {
  it("runs !ls as a real shell command after switching a visible pane to GUI v2", async () => {
    const app = await setup();
    const terminal = await launchTui(app);
    const switched = await switchTuiToGui(app, terminal);
    expect(switched.pid).toBeGreaterThan(0);
    const { record, route } = await app.waitRoute(terminal.name);
    expect(record.labels["herdr.view"]).toBe("gui-v2");
    expect(route.socket).toMatch(/^\/tmp\/pi-rpc-preview-[A-Za-z0-9]{6}\/s$/);
    const client = await connectRoute(route.socket);
    try {
      expect(await client.request("prompt", { message: "!ls" })).toMatchObject({ exitCode: 0 });
    } finally { client.close(); }
    const entry = await until(() => {
      const text = readFileSync(terminal.sessionFile, "utf8");
      if (!text.includes('"role":"bashExecution"')) return;
      const entries = text.trim().split("\n").map(line => JSON.parse(line) as { type?: string; message?: { role?: string; command?: string; output?: string; exitCode?: number } });
      return entries.find(item => item.type === "message" && item.message?.role === "bashExecution");
    }, "real Pi bash execution", 30_000);
    expect(entry.message?.command).toBe("ls");
    expect(entry.message?.exitCode).toBe(0);
    expect(entry.message?.output).toContain(`session-${terminal.sessionId}.jsonl`);
  }, 90_000);

  it("returns to the same real Pi TUI with the selected model and thinking after GUI v2", async () => {
    const app = await setup();
    const terminal = await launchTui(app);
    await switchTuiToGui(app, terminal);
    const { route } = await app.waitRoute(terminal.name);
    const client = await connectRoute(route.socket);
    try {
      const catalogue = await client.request("model-catalogue", { session: terminal.sessionId }) as { generation: string };
      await client.request("control", { request: { action: "scoped-model", model: "new/second", sessionId: terminal.sessionId, generation: catalogue.generation } });
      await client.request("control", { request: { action: "thinking", level: "high" } });
    } finally { client.close(); }
    const returned = await returnToTui(app, terminal.name, route, terminal.sessionId, route.pid);
    expect(returned.record.pid).toBe(route.owner);
    expect(returned.pi.session).toBe(terminal.sessionId);
    const argv = recordedArgv(app.agent, returned.pi.pid);
    expect(argv.slice(-4)).toEqual(["--model", "new/second", "--thinking", "high"]);
    expect(argv).toContain("--session");
    expect(argv[argv.indexOf("--session") + 1]).toBe(terminal.sessionFile);
  }, 90_000);

  it("reopens the saved real Pi TUI when the GUI v2 broker module cannot load", async () => {
    const app = await setup({
      copyRuntime: true,
      runtimeMutations: [async ({ runtime }) => { await rm(copyRuntimeBroker(runtime)); }],
    });
    const terminal = await launchTui(app);
    await waitTuiReady(app, terminal);
    const initialLabel = (await app.get(terminal.name))!.labels["herdr.pi"];
    await handoffTuiToGui(terminal.name, app);
    const returned = await waitFailedSwitchTui(app, terminal.name, terminal, initialLabel);
    expect(returned.record.labels["herdr.rpc.error"]).toBe("Pi stopped. Opening the saved session in TUI…");
    expect(diagnosticLines(app.agent, returned.record.address).some(line => /broker.*load/i.test(line.message))).toBe(true);
  }, 90_000);

  it("reopens the saved real Pi TUI when the GUI v2 broker exits during startup", async () => {
    const app = await setup({
      copyRuntime: true,
      runtimeMutations: [async ({ runtime }) => {
        await writeFile(copyRuntimeBroker(runtime), "export function serveRpcPane() { process.exit(23); }\n");
      }],
    });
    const terminal = await launchTui(app);
    await waitTuiReady(app, terminal);
    const initialLabel = (await app.get(terminal.name))!.labels["herdr.pi"];
    await handoffTuiToGui(terminal.name, app);
    const returned = await waitFailedSwitchTui(app, terminal.name, terminal, initialLabel);
    expect(returned.record.labels["herdr.rpc.error"]).toBe("Pi stopped. Opening the saved session in TUI…");
    expect(diagnosticLines(app.agent, returned.record.address).some(line => /broker.*23/i.test(line.message))).toBe(true);
  }, 90_000);
});
