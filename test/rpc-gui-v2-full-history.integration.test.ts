import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error The mod runs against the Herdr host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { setHostTheme, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";

// The native host and model are substituted; Core, broker, Pi, socket client and renderer are real.
vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const core = process.env.HERDR_TEST_CORE;
const pi = process.env.PI_RPC_PREVIEW_PI ?? join(root, "node_modules/.bin/pi");
const broker = join(root, "scripts/serve-herdr-rpc-preview.ts");
const provider = join(root, "test/fixtures/rpc-preview-provider.ts");
const viewport = 600;
const theme = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };

afterEach(() => vi.unstubAllGlobals());

const fullText = `FULL-TEXT-START ${"0123456789".repeat(2000)} FULL-TEXT-END`;
const rowText = (index: number) => `Projected row ${index}${index === 299 ? " ROWS-END" : ""}`;

/** One saved assistant entry exceeds both the text and projected-row transport budgets. */
function session(cwd: string) {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const header = { type: "session", version: 3, id: "00000000-0000-4000-8000-000000002800", timestamp, cwd };
  const user = { type: "message", id: "00000001", parentId: null, timestamp,
    message: { role: "user", content: "Start the history.", timestamp: Date.parse(timestamp) } };
  const assistant = { type: "message", id: "00000002", parentId: "00000001", timestamp, message: {
    role: "assistant", api: "openai-completions", provider: "rpc-preview-fixture", model: "fixture", stopReason: "stop",
    timestamp: Date.parse(timestamp), content: [{ type: "text", text: fullText },
      ...Array.from({ length: 300 }, (_, index) => ({ type: "text", text: rowText(index) }))],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  } };
  return [header, user, assistant].map(entry => JSON.stringify(entry)).join("\n") + "\n";
}

/** A relay matching the host stream contract; data still goes through the real Unix socket. */
function relay(path: string) {
  const socket = connect(path);
  const lines = createInterface({ input: socket });
  return {
    onLine: (listener: (line: string) => void) => lines.on("line", listener),
    onExit: (listener: (info: { error?: string }) => void) => socket.on("close", () => listener({})),
    write: (line: string) => socket.write(line + "\n"),
    kill: () => { lines.close(); socket.destroy(); },
  };
}

// The required executable is explicit, so this test never starts or touches the user's Core.
// Example: HERDR_TEST_CORE=/path/to/herdr-core npx vitest run test/rpc-gui-v2-full-history.integration.test.ts
it.skipIf(!core)("delivers every row and complete long text from a saved entry to the renderer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stereo-core-history-"));
  const run = join(dir, "run");
  const agent = join(dir, "agent");
  const work = join(dir, "work");
  const config = join(dir, "config");
  const state = join(dir, "state");
  const launch = join(dir, "launch.mjs");
  const route = join(dir, "route.json");
  const saved = join(work, "session.jsonl");
  for (const path of [run, agent, work, join(config, "herdr-core"), state]) await mkdir(path, { recursive: true });
  await writeFile(join(config, "herdr-core/config.toml"), "sleep_after = 0\nnotes = false\n");
  await writeFile(join(agent, "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
  await writeFile(saved, session(work));
  // The Core owns this launcher's terminal; the launcher publishes only the broker's first line.
  await writeFile(launch, `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const [route, broker, provider, session] = process.argv.slice(2);
const child = spawn(process.execPath, [broker, '--', '-ne', '-ns', '-np', '-e', provider, '--provider', 'rpc-preview-fixture', '--model', 'fixture', '--session', session], { stdio: ['ignore', 'pipe', 'inherit'] });
const lines = createInterface({ input: child.stdout });
lines.once('line', line => writeFileSync(route, line, { mode: 0o600 }));
child.on('exit', code => process.exit(code ?? 1));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
`);
  const env = { PATH: process.env.PATH, HOME: dir, USER: process.env.USER, LOGNAME: process.env.LOGNAME, LANG: "C.UTF-8",
    TERM: "xterm-256color", HC_SESSION: `stereo-${process.pid}`, HC_SOCKET: join(run, "core.sock"), HC_BIN: core,
    XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: run, PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1", PI_RPC_PREVIEW_PI: pi };
  let started = false;
  let view: InstanceType<typeof RpcPreviewView> | undefined;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  try {
    await exec(core!, ["server", "start"], { cwd: work, env });
    started = true;
    await exec(core!, ["run", "--bg", "--no-parent", "--no-notify", "--cwd", work,
      process.execPath, launch, route, broker, provider, saved], { cwd: work, env });
    let socket = "";
    await vi.waitFor(async () => {
      const startup = JSON.parse(await readFile(route, "utf8")) as { mode: string; piPid: number; socket: string };
      expect(startup.mode).toBe("rpc");
      expect(startup.piPid).toBeGreaterThan(0);
      socket = startup.socket;
    }, { timeout: 30_000 });
    vi.stubGlobal("window", windowHost);
    setHostTheme(theme, 520);
    const context = { ...viewContext(), timer: { after: (ms: number, task: () => void) => {
      const timer = setTimeout(() => { timers.delete(timer); task(); }, ms);
      timers.add(timer);
    } } };
    view = new RpcPreviewView(context, () => relay(socket), { get: () => undefined }, () => true);
    view.render().fire("on_size_change", { width: 1168 * view.type.zoom, height: viewport * view.type.zoom });
    await vi.waitFor(() => expect(view!.historyWindow).toBeDefined(), { timeout: 60_000 });
    const tree = view.render();
    tree.byId("rpc-history-area").fire("on_size_change", { width: 1168 * view.type.zoom, height: viewport * view.type.zoom });
    await vi.waitFor(() => {
      expect(view!.historyLoadError).toBeUndefined();
      expect(view!.historyLoadComplete).toBe(true);
      const rows = view!.chat.rows.filter((row: { kind: string }) => row.kind === "assistant");
      expect(rows).toHaveLength(1);
      // Chat combines assistant parts in a turn, but retains each projected row.
      const parts = rows[0].mergedParts;
      expect(parts).toHaveLength(301);
      expect(parts[0].text.length).toBe(fullText.length);
      expect(parts[0].text === fullText).toBe(true);
      expect(parts.slice(1).map((part: { text: string }) => part.text)).toEqual(Array.from({ length: 300 }, (_, index) => rowText(index)));
    }, { timeout: 60_000 });
  } finally {
    view?.close();
    for (const timer of timers) clearTimeout(timer);
    if (started) await exec(core!, ["server", "stop"], { cwd: work, env });
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 90_000);
