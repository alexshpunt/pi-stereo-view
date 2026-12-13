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

// The native host alone is substituted; Core, broker, Pi, socket client and renderer are real.
vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const core = process.env.HERDR_TEST_CORE;
const pi = process.env.PI_RPC_PREVIEW_PI ?? join(root, "node_modules/.bin/pi");
const broker = join(root, "scripts/serve-herdr-rpc-preview.ts");
const provider = join(root, "test/fixtures/rpc-preview-provider.ts");
const marker = "History marker live after paging";
const viewport = 600;
const theme = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };

afterEach(() => vi.unstubAllGlobals());

/** A synthetic session with an Activity-only run longer than two source pages. */
function session(cwd: string) {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const entries: object[] = [{ type: "session", version: 3, id: "00000000-0000-4000-8000-000000002800", timestamp, cwd }];
  let parentId: string | null = null;
  function append(message: object) {
    const id = entries.length.toString(16).padStart(8, "0");
    entries.push({ type: "message", id, parentId, timestamp, message: { ...message, timestamp: Date.parse(timestamp) } });
    parentId = id;
  }
  append({ role: "user", content: "Start the history." });
  const assistant = (index: number) => append({ role: "assistant", api: "openai-completions", provider: "rpc-preview-fixture",
    model: "fixture", stopReason: "stop", content: [{ type: "text", text: `Saved chat message ${index}.` }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  for (let i = 0; i < 450; i++) assistant(i);
  for (let i = 0; i < 300; i++) {
    if (i === 150) assistant(480);
    append({ role: "user", content: `<hc from="test/t1 helper">Saved activity ${i}.</hc>` });
  }
  for (let i = 450; i < 480; i++) assistant(i);
  return entries.map(entry => JSON.stringify(entry)).join("\n") + "\n";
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

function scrollHandle(column: { starts: ArrayLike<number>; scroll: object }) {
  let offset = 0;
  const extent = () => column.starts[column.starts.length - 1] ?? 0;
  const set = (next: number) => { offset = Math.max(0, Math.min(next, Math.max(0, extent() - viewport))); };
  Object.assign(column.scroll, {
    offset: () => ({ x: 0, y: offset }),
    viewport_size: () => ({ width: 640, height: viewport }),
    content_size: () => ({ width: 640, height: extent() }),
    scroll_to_offset: set,
  });
  return { set, extent };
}

// The required executable is explicit, so this test never starts or touches the user's Core.
// Example: HERDR_TEST_CORE=/path/to/herdr-core npx vitest run test/rpc-gui-v2-core-history.integration.test.ts
it.skipIf(!core)("fills a sparse scroll-back and continues streaming after paging through a real Core and Pi", async () => {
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
    const chat = view.chat;
    const scroll = scrollHandle(chat);
    const tree = view.render();
    tree.byId("rpc-history-area").fire("on_size_change", { width: 1168 * view.type.zoom, height: viewport * view.type.zoom });
    await vi.waitFor(() => expect(view!.ready).toBe(true), { timeout: 30_000 });
    expect(view.historyWindow.before).toBeTruthy();
    expect(chat.rows.some((row: { kind: string }) => row.kind === "assistant")).toBe(true);

    // Pull into the earlier gutter. The adjacent source pages are nearly all Activity,
    // so Chat must continue beyond one sparse Chat row to fill the viewport.
    scroll.set(scroll.extent());
    view.syncColumnScroll(chat);
    const firstGap = chat.rows[0];
    expect(firstGap.kind).toBe("history-gap");
    scroll.set(Math.max(2, firstGap.height - 30));
    view.syncColumnScroll(chat);
    await vi.waitFor(() => {
      expect(chat.pageRequest).toBeUndefined();
      expect(chat.page).toBeDefined();
    }, { timeout: 30_000 });
    const top = chat.scroll.offset().y;
    const bottom = top + viewport;
    const visibleGaps = chat.rows.filter((row: { kind: string }, index: number) => row.kind === "history-gap" &&
      chat.starts[index] < bottom && chat.starts[index + 1] > top);
    expect(visibleGaps).toEqual([]);
    expect(chat.rows.some((row: { text?: string }) => row.text === "Saved chat message 449.")).toBe(true);

    // Walk forward in small wheel-sized steps, waiting for each asynchronous page.
    // The loaded window must get ahead of the viewport, not expose the gutter.
    let pagesForward = 0;
    for (let step = 0; step < 300 && !chat.follow; step++) {
      view.syncColumnScroll(chat); // settle any programmatic page landing
      const previousPage = chat.page;
      const previousOffset = chat.scroll.offset().y;
      scroll.set(previousOffset + 60);
      view.syncColumnScroll(chat);
      if (chat.pageRequest) await vi.waitFor(() => expect(chat.pageRequest).toBeUndefined(), { timeout: 30_000 });
      const offset = chat.scroll.offset().y;
      const gaps = chat.rows.flatMap((row: { kind: string; direction?: string }, index: number) => row.kind === "history-gap"
        ? [{ direction: row.direction, start: chat.starts[index], end: chat.starts[index + 1] }] : []);
      expect(gaps.filter((gap: { start: number; end: number }) => gap.start < offset + viewport && gap.end > offset),
        JSON.stringify({ step, previousOffset, offset, viewport, previousPage: previousPage && { start: previousPage.start, sourceCount: previousPage.sourceCount, total: previousPage.total },
          page: chat.page && { start: chat.page.start, sourceCount: chat.page.sourceCount, total: chat.page.total }, gaps })).toEqual([]);
      if (chat.page && chat.page !== previousPage) {
        pagesForward++;
        const newer = gaps.find((gap: { direction?: string }) => gap.direction === "newer");
        if (newer) expect(newer.start - (offset + viewport)).toBeGreaterThanOrEqual(viewport / 2 - 1);
      }
      if (offset === previousOffset && !chat.follow && !chat.pageRequest && chat.page === previousPage) {
        throw new Error("Forward scrolling stalled before reaching live history");
      }
    }
    expect(pagesForward).toBeGreaterThan(0);
    expect(chat.follow).toBe(true);
    const response = view.client.request("prompt", { message: marker });
    await vi.waitFor(() => expect(chat.rows.some((row: { kind: string; text?: string }) => row.kind === "user" && row.text === marker)).toBe(true),
      { timeout: 30_000 });
    await response;
  } finally {
    view?.close();
    for (const timer of timers) clearTimeout(timer);
    if (started) await exec(core!, ["server", "stop"], { cwd: work, env });
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 90_000);
