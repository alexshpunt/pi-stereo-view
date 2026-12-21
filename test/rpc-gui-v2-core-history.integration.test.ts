import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error The mod runs against the Herdr host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { Element, setHostTheme, setUserScroll, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import { FOLLOW_PROMPT, RICH_FOLLOW_PROMPT } from "./fixtures/rpc-preview-provider.ts";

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

// Model the virtual list's deferred offset and prepaint clamp, not native text layout.
// Script offsets are positive; GPUI stores the corresponding negative offset.
function deferredScroll(column: { id: string; starts: ArrayLike<number>; scroll: { offset: () => { y: number }; content_size: () => { height: number } } }) {
  let offset = column.scroll.offset().y;
  let extent = column.scroll.content_size().height;
  let pending: number | undefined;
  let list: Element | undefined;
  const end = () => Math.max(0, extent - viewport);
  Object.assign(column.scroll, {
    offset: () => ({ x: 0, y: offset }),
    viewport_size: () => ({ width: 640, height: viewport }),
    content_size: () => ({ width: 640, height: extent }),
    scroll_to_offset: (next: number) => { pending = next; },
    cancel_pending_scroll: () => { pending = undefined; },
  });
  return {
    prepaint(tree: Element) {
      list = [...tree.walk()].find(node => node.kind === "v_virtual_list" && node.args[0] === column.id);
      extent = column.starts[column.starts.length - 1] ?? 0;
      offset = Math.max(0, Math.min(pending ?? offset, end()));
      pending = undefined;
    },
    move(delta: number) {
      const next = Math.max(0, Math.min(offset + delta, end()));
      if (next === offset) return false;
      offset = next;
      if (!list) throw new Error("Chat virtual list was not rendered");
      list.fire("on_user_scroll", { x: 0, y: offset });
      return true;
    },
    end,
    extent: () => extent,
    offset: () => offset,
  };
}

// The required executable is explicit, so this test never starts or touches the user's Core.
// Example: HERDR_TEST_CORE=/path/to/herdr-core npx vitest run test/rpc-gui-v2-core-history.integration.test.ts
it.skipIf(!core)("loads sparse history, scrolls it and continues streaming through a real Core and Pi", async () => {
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
const child = spawn(process.execPath, [broker, '--', '-ne', '-ns', '-np', '-e', provider, '--provider', 'rpc-preview-fixture', '--model', 'fixture-thinking', '--session', session], { stdio: ['ignore', 'pipe', 'inherit'] });
const lines = createInterface({ input: child.stdout });
lines.once('line', line => writeFileSync(route, line, { mode: 0o600 }));
child.on('exit', code => process.exit(code ?? 1));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
`);
  const env = { PATH: process.env.PATH, HOME: dir, USER: process.env.USER, LOGNAME: process.env.LOGNAME, LANG: "C.UTF-8",
    TERM: "xterm-256color", HC_SESSION: `stereo-${process.pid}`, HC_SOCKET: join(run, "core.sock"), HC_BIN: core,
    XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: run, PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1", PI_RPC_PREVIEW_PI: pi };
  let phase: "setup" | "history" | "primer-scroll" | "primer-prompt" | "primer-settle" | "timer-order" | "attach-model" | "initial-frame" | "size-probe" | "initial-follow" | "real-prompt" | "first-chunk" | "first-frame" | "first-follow" | "follow-geometry" | "release-hold" | "repin" | "rich-thinking" | "rich-tool-one" | "rich-tool-two" | "rich-text" | "rich-wheel" | "rich-release" | "rich-jump" | "rich-repin" = "setup";
  let initialFollow: { offset: number; end: number; follow: boolean } | undefined;
  let started = false;
  let view: InstanceType<typeof RpcPreviewView> | undefined;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const pendingZero = new Set<object>();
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
      const token = {};
      if (ms === 0) pendingZero.add(token);
      const timer = setTimeout(() => { timers.delete(timer); pendingZero.delete(token); task(); }, ms);
      timers.add(timer);
    } } };
    view = new RpcPreviewView(context, () => relay(socket), { get: () => undefined }, () => true);
    const chat = view.chat;
    const scroll = scrollHandle(chat);
    view.render().fire("on_size_change", { width: 1168 * view.type.zoom, height: viewport * view.type.zoom });
    await vi.waitFor(() => {
      expect(view!.ready).toBe(true);
      expect(view!.historyWindow).toBeDefined();
    }, { timeout: 30_000 });
    const tree = view.render();
    tree.byId("rpc-history-area").fire("on_size_change", { width: 1168 * view.type.zoom, height: viewport * view.type.zoom });
    phase = "history";
    // HistoryAll loads the entire source in the background, including the long
    // Activity-only run between Chat messages. Check every fixture entry rather
    // than expecting the removed per-column paging gutters.
    await vi.waitFor(() => {
      expect(view!.historyLoadError).toBeUndefined();
      expect(view!.historyLoadComplete).toBe(true);
      const chatRows = JSON.stringify(chat.rows);
      for (let i = 0; i <= 480; i++) expect(chatRows).toContain(`Saved chat message ${i}.`);
      const activityRows = JSON.stringify(view!.activity.rows);
      for (let i = 0; i < 300; i++) expect(activityRows).toContain(`Saved activity ${i}.`);
    }, { timeout: 60_000 });

    phase = "primer-scroll";
    view.render().byId(`${chat.id}-viewport`).fire("on_scroll_wheel", { delta: { y: 1 } });
    scroll.set(0);
    view.syncColumnScroll(chat);
    expect(chat.scroll.offset().y).toBe(0);
    expect(chat.follow).toBe(false);
    scroll.set(scroll.extent());
    view.syncColumnScroll(chat);
    expect(chat.scroll.offset().y).toBeGreaterThan(0);
    expect(chat.follow).toBe(true);
    phase = "primer-prompt";
    const response = view.client.request("prompt", { message: marker });
    await vi.waitFor(() => expect(chat.rows.some((row: { kind: string; text?: string }) => row.kind === "user" && row.text === marker)).toBe(true),
      { timeout: 30_000 });
    await response;
    phase = "primer-settle";
    await vi.waitFor(() => {
      const row = chat.rows.at(-1);
      expect(row?.kind).toBe("assistant");
      const parts = row?.mergedParts ?? [row];
      expect(parts.map((part: { text?: string }) => part?.text ?? "").join("\n\n"))
        .toBe("Use the scroll wheel to continue through the sample history. The reply remains readable as the next message reaches the bottom of the view.");
      expect(parts.every((part: { streaming?: boolean }) => !part?.streaming)).toBe(true);
      expect(view!.busy).toBeFalsy();
    }, { timeout: 30_000 });

    // Unlike the native host, this fixture cannot shape text. Supply predictable
    // row heights as ordinary layout measurements while the real Pi streams.
    phase = "attach-model";
    setUserScroll(true);
    const model = deferredScroll(chat);
    let richMeasuring = false;
    const frame = () => {
      const rendered: Element = view!.render();
      model.prepaint(rendered);
      const row = chat.rows.at(-1);
      if (row?.kind !== "assistant") return rendered;
      let text = (row.mergedParts ?? [row]).map((part: { text?: string }) => part.text ?? "").join("");
      if (richMeasuring) {
        const content = rendered.byId(`rpc-row-content-${row.id}`);
        const markdown = [...content.walk()].filter(node => node.kind === "TextView.markdown")
          .map(node => String(node.args[1] ?? "")).join("");
        expect(markdown).toContain("Streaming follow");
        text = markdown;
      }
      const callerPhase = phase;
      phase = "size-probe";
      const probe = [...rendered.walk()].find(node => String(node.identifier ?? "").startsWith(`rpc-row-size-${row.id}/`));
      expect(probe, `missing size probe for assistant row ${row.id}`).toBeDefined();
      probe!.fire("on_size_change", { width: 640, height: (80 + Math.floor(text.length / 50) * 20) * view!.type.zoom });
      phase = callerPhase;
      return rendered;
    };
    const replyLength = () => {
      const row = chat.rows.at(-1);
      return row?.kind === "assistant" ? (row.mergedParts ?? [row]).reduce((n: number, part: { text?: string }) => n + (part.text?.length ?? 0), 0) : 0;
    };
    const waitForReply = async (minimum: number) => vi.waitFor(() => expect(replyLength()).toBeGreaterThan(minimum), { timeout: 15_000, interval: 25 });
    // The timer is scheduled by the production range callback; its request
    // takes effect at the next prepaint, not in the two measurement frames.
    const measuredPrepaint = async (sampleInitial = false) => {
      frame();
      const rendered = frame();
      if (sampleInitial) initialFollow = { offset: model.offset(), end: model.end(), follow: chat.follow };
      const beforeBarrier = new Set(pendingZero);
      await new Promise<void>(resolve => context.timer.after(0, resolve));
      const callerPhase = phase;
      phase = "timer-order";
      expect([...beforeBarrier].some(token => pendingZero.has(token))).toBe(false);
      phase = callerPhase;
      model.prepaint(rendered);
      return rendered;
    };
    phase = "initial-frame";
    await measuredPrepaint(true);
    phase = "initial-follow";
    const lateFollow = { offset: model.offset(), end: model.end(), follow: chat.follow };
    if (initialFollow && process.env.LPT3027_SAMPLE_PATH) {
      const encode = (sample: { offset: number; end: number; follow: boolean }) =>
        `${sample.offset},${sample.end},${sample.follow ? 1 : 0}`;
      await writeFile(process.env.LPT3027_SAMPLE_PATH, `${encode(initialFollow)};${encode(lateFollow)}\n`, { flag: "wx", mode: 0o600 });
    }
    expect(lateFollow.offset).toBe(lateFollow.end);
    expect(lateFollow.follow).toBe(true);
    phase = "real-prompt";
    const streamingResponse = view.client.request("prompt", { message: FOLLOW_PROMPT });
    await vi.waitFor(() => expect(chat.rows.some((row: { kind: string; text?: string }) => row.kind === "user" && row.text === FOLLOW_PROMPT)).toBe(true), { timeout: 15_000 });
    phase = "first-chunk";
    await waitForReply(50);
    phase = "first-frame";
    await measuredPrepaint();
    phase = "first-follow";
    expect(model.offset()).toBe(model.end());
    expect(chat.follow).toBe(true);
    phase = "follow-geometry";
    const followingLength = replyLength();
    const followingExtent = model.extent();
    await waitForReply(followingLength + 70);
    await measuredPrepaint();
    expect(model.extent()).toBeGreaterThan(followingExtent);
    expect(model.offset()).toBe(model.end());
    expect(chat.follow).toBe(true);
    phase = "release-hold";
    expect(model.move(-120)).toBe(true);
    expect(chat.follow).toBe(false);
    const releasedAt = model.offset();
    const releasedLength = replyLength();
    const releasedExtent = model.extent();
    await waitForReply(releasedLength + 70);
    await measuredPrepaint();
    expect(model.extent()).toBeGreaterThan(releasedExtent);
    expect(model.offset()).toBe(releasedAt);
    expect(chat.follow).toBe(false);
    phase = "repin";
    expect(model.move(model.end())).toBe(true);
    expect(chat.follow).toBe(true);
    const repinnedLength = replyLength();
    const repinnedExtent = model.extent();
    await waitForReply(repinnedLength + 70);
    await measuredPrepaint();
    expect(model.extent()).toBeGreaterThan(repinnedExtent);
    expect(model.offset()).toBe(model.end());
    expect(chat.follow).toBe(true);
    await streamingResponse;
    await vi.waitFor(() => expect(view!.busy).toBeFalsy(), { timeout: 15_000 });
    // History defaults closed; open it before observing the live tool card.
    view.setActivityOpen(true);
    await new Promise(resolve => setTimeout(resolve, 350));
    await measuredPrepaint();

    // The provider emits real Pi thinking and tool updates. The broker exposes
    // versions and detail snapshots, not the underlying raw Pi events.
    const richResponse = view.client.request("prompt", { message: RICH_FOLLOW_PROMPT });
    phase = "rich-thinking";
    const liveThinking = () => view!.activity.rows.findLast((row: { kind: string; streaming?: boolean }) =>
      row.kind === "reasoning" && row.streaming);
    await vi.waitFor(() => expect(liveThinking()?.text?.length ?? 0).toBeGreaterThan(40), { timeout: 15_000, interval: 25 });
    const thinkingLength = liveThinking().text.length;
    await measuredPrepaint();
    expect(chat.follow).toBe(true);
    await vi.waitFor(() => expect(liveThinking()?.text?.length ?? 0).toBeGreaterThan(thinkingLength), { timeout: 15_000, interval: 25 });
    await measuredPrepaint();
    expect(chat.follow).toBe(true);

    type ToolSummary = { id: string; kind: string; name?: string; version?: number };
    const toolRow = () => view!.activity.rows.findLast((row: ToolSummary) =>
      row.kind === "tool" && row.name === "preview_inventory") as ToolSummary | undefined;
    const waitForToolText = async (text: string, afterVersion = 0) => {
      let found: { id: string; version: number } | undefined;
      await vi.waitFor(async () => {
        const row = toolRow();
        expect(row?.version).toBeGreaterThan(afterVersion);
        const detail = await view!.client.request("tool", { id: row!.id });
        expect(JSON.stringify(detail)).toContain(text);
        found = { id: row!.id, version: row!.version! };
      }, { timeout: 15_000, interval: 50 });
      return found!;
    };
    phase = "rich-tool-one";
    const firstTool = await waitForToolText("Follow partial one.");
    view.render().byId(`rpc-tool-${firstTool.id}`).fire("on_click", {}, { stop_propagation() {} });
    await vi.waitFor(() => {
      expect(view!.expanded.has(firstTool.id)).toBe(true);
      expect(view!.render().snapshot()).toContain("Follow partial one.");
    }, { timeout: 10_000, interval: 25 });
    await measuredPrepaint();
    expect(chat.follow).toBe(true);
    phase = "rich-tool-two";
    const secondTool = await waitForToolText("Follow partial two grows the result.", firstTool.version);
    expect(secondTool.id).toBe(firstTool.id);
    expect(secondTool.version).toBeGreaterThan(firstTool.version);
    await vi.waitFor(() => {
      expect(view!.render().snapshot()).toContain("Follow partial two grows the result.");
    }, { timeout: 10_000, interval: 25 });
    await measuredPrepaint();
    expect(chat.follow).toBe(true);

    const recordRich = async (label: string) => {
      if (process.env.LPT3027_RICH_SAMPLE_PATH) {
        await appendFile(process.env.LPT3027_RICH_SAMPLE_PATH,
          `${label},${model.offset()},${model.end()},${chat.follow ? 1 : 0}\n`);
      }
    };
    phase = "rich-text";
    await waitForReply(100);
    richMeasuring = true;
    let richTree = await measuredPrepaint();
    await recordRich("text");
    expect(chat.follow).toBe(true);
    expect(model.offset()).toBe(model.end());

    phase = "rich-wheel";
    for (let i = 0; i < 3; i++) {
      const length = replyLength();
      const extent = model.extent();
      await waitForReply(length + 70);
      richTree = await measuredPrepaint();
      expect(model.extent()).toBeGreaterThan(extent);
      richTree.byId(`${chat.id}-viewport`).fire("on_scroll_wheel", { delta: { y: -1 } });
      // At the clamped end, a wheel event has no corresponding list movement.
      expect(model.move(120)).toBe(false);
      await recordRich(`wheel${i + 1}`);
      expect(model.offset()).toBe(model.end());
      expect(chat.follow).toBe(true);
      expect([...view!.render().walk()].some(node => node.identifier === `${chat.id}-latest`)).toBe(false);
    }

    phase = "rich-release";
    expect(model.move(-120)).toBe(true);
    expect(chat.follow).toBe(false);
    const heldOffset = model.offset();
    const heldLength = replyLength();
    await waitForReply(heldLength + 70);
    richTree = await measuredPrepaint();
    await recordRich("hold");
    expect(model.offset()).toBe(heldOffset);
    expect(chat.follow).toBe(false);
    phase = "rich-jump";
    const latest = richTree.byId(`${chat.id}-latest`);
    latest.fire("on_click", {}, { stop_propagation() {} });
    phase = "rich-repin";
    await measuredPrepaint();
    await recordRich("repin");
    expect(chat.follow).toBe(true);
    expect(model.offset()).toBe(model.end());
    await richResponse;
  } catch (error) {
    throw new Error(`LPT3027_PHASE=${phase}\n`, { cause: error });
  } finally {
    setUserScroll(false);
    view?.close();
    for (const timer of timers) clearTimeout(timer);
    if (started) await exec(core!, ["server", "stop"], { cwd: work, env });
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);
