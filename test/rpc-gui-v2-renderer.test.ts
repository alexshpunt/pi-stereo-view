import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { defaults } from "../src/preferences.ts";
import { RpcPreviewAssets } from "../src/rpc-preview-assets.ts";
import { RpcPreviewHistory, type Entry, type HistoryRow } from "../src/rpc-preview-history.ts";
import { savedAskCompletions, withAskCompletion } from "../src/rpc-ask-history.ts";
import { inertThoughtHtml } from "../src/rpc-thought-markdown.ts";
import { toolCallHeader } from "../src/rpc-tool-specialties.ts";
import { rpcActionColor } from "../herdr/mods/stereo-view/rpc-turn-colors.js";
import { timestampLabel } from "../src/timestamp-label.ts";
import { defaultTypography, Element, renderInHost, rpcMountCommands, setHostTheme, setHostTypography, setNativeSummaryFit, setTextViewTypography, setRpcMountHost, setUserScroll, setAppTerminals, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import { guiV2RegressionSession } from "./fixtures/rpc-gui-v2-regression-session.ts";
import { NOTICE_SAMPLES } from "./fixtures/rpc-notice-extension.ts";

// Only the modules supplied by Herdr's native host are substituted.
vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const workspace = "/workspace/greenhouse";
const display = { ...defaults, showToolDurations: true, showModelUsage: true, turnBackground: true };
const chatWidth = 640;
const dividerWidth = 8;
const viewHeight = 1200;

// Semantic tokens resolved from the shipped Herdr presets (src/settings.rs).
const themes = {
  Paper: { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
    muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
    selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" },
  Ink: { background: "#111720", surface: "#111720", foreground: "#eeeeef", raised: "#262c34",
    muted: "#96989c", dim: "#65696f", hover: "#ffffff0e", border: "#ffffff18", accent: "#91b6ee",
    selection: "#344861", working: "#e5c07b", blocked: "#f0705f", done: "#76a8ff" },
};

// The standalone broker has no in-process entry point. Adapt the synthetic
// saved JSONL to its wire shape using the same history and asset projectors.
function savedRows() {
  const [, ...records] = guiV2RegressionSession(workspace).trimEnd().split("\n");
  const entries = records.map(record => JSON.parse(record) as Entry);
  const history = new RpcPreviewHistory();
  history.commit({ entries, leafId: entries.at(-1)!.id });
  return history.rows();
}

function wireRow(row: HistoryRow) {
  if (row.kind === "tool") {
    const { id, kind, name, turn, startedAt, startSource, usage } = row;
    const owner = timestampLabel(row.ownerTimestamp);
    return { id, kind, name, turn, startedAt, startSource, usage, ...toolCallHeader(row),
      clock: timestampLabel(startedAt) || (owner ? `~${owner}` : ""), version: 1 };
  }
  const text = stripTerminalSequences(row.text);
  if (row.kind === "reasoning") {
    const { id, kind, turn, entryId, streaming, timestamp, usage } = row;
    return { id, kind, turn, text, thoughtHtml: inertThoughtHtml(text), saved: !!entryId,
      streaming, timestamp, clock: timestampLabel(timestamp), usage };
  }
  const { entryId, copyText: _copyText, ...textRow } = row;
  return { ...textRow, text, saved: !!entryId, ...(row.kind === "assistant"
    ? { rich: /!\[|mermaid|vega-lite|html[\t ]+live/i.test(text) } : {}) };
}

function brokerFor(rows: HistoryRow[], completeHistory = false) {
  const assets = new RpcPreviewAssets(workspace);
  const byId = new Map(rows.map(row => [row.id, row]));
  const pending: Promise<void>[] = [];
  const diagnostics: object[] = [];
  let receive: (line: string) => void = () => { throw new Error("The renderer did not attach to the broker"); };
  let disconnect: (info: { error: string }) => void = () => { throw new Error("The renderer did not attach to the broker"); };
  const send = (packet: object) => receive(JSON.stringify(packet));
  const stream = {
    onLine: (listener: typeof receive) => { receive = listener; },
    onExit: (listener: typeof disconnect) => { disconnect = listener; },
    kill: () => {},
    write(line: string) {
      const message = JSON.parse(line) as { op: string; rq?: number; id?: string };
      if (message.op === "subscribe") return;
      if (message.op === "diagnostic") { diagnostics.push(message); return; }
      if (completeHistory && message.op === "history-page") {
        send({ type: "response", rq: message.rq, result: { sessionId: "fixture", branch: 1, start: 0,
          total: rows.length, sourceCount: rows.length, before: null, rows: rows.map(wireRow) } });
        return;
      }
      const row = message.id ? byId.get(message.id) : undefined;
      if (message.op === "copy" && row?.kind === "reasoning") {
        send({ type: "response", rq: message.rq, result: { text: row.text } });
        return;
      }
      pending.push(assets.request(row, message).then(result => {
        const version = result && typeof result === "object" && "codemode" in result ? { ...result, sourceVersion: 1 } : result;
        send({ type: "response", rq: message.rq, result: version });
      }));
    },
  };
  return {
    stream, diagnostics, send,
    publish() {
      send({ type: "reset" });
      send({ type: "rows", at: 0, rows: rows.map(wireRow) });
      send({ type: "ready", count: rows.length, display, composer: { writable: true },
        history: { sessionId: "fixture", branch: 1, start: 0, total: rows.length, before: null } });
    },
    lose: () => disconnect({ error: "fixture disconnect" }),
    async drain() {
      await Promise.all(pending.splice(0));
    },
    close: () => assets.close(),
  };
}

function renderSession(theme: keyof typeof themes, activityWidth: number, rows = savedRows(), completeHistory = false, paneWidth = chatWidth) {
  setHostTheme(themes[theme], activityWidth);
  const broker = brokerFor(rows, completeHistory);
  const cachedImages = { get: (id: string) => `fixture-cache/${id}.png` };
  const view = new RpcPreviewView(viewContext(), () => broker.stream, cachedImages, () => true);
  const draw = (): Element => renderInHost(() => view.render());
  const loading = draw();
  const zoom = view.type.zoom;
  loading.fire("on_size_change", { width: (paneWidth + dividerWidth + activityWidth) * zoom, height: viewHeight * zoom });
  broker.publish();
  const tree = draw();
  tree.byId("rpc-history-area").fire("on_size_change", { width: (paneWidth + dividerWidth + activityWidth) * zoom, height: viewHeight * zoom });
  return { rows, view, draw, send: broker.send, diagnostics: broker.diagnostics, syncVisible: () => view.syncVisible(), drain: broker.drain, close: () => { view.close(); broker.close(); } };
}

async function finishFixtureLanding(view: any) {
  await vi.waitFor(() => expect(view.historyLoadComplete).toBe(true));
  for (const column of view.visibleColumns()) {
    // The host fixture has no layout engine. Supply a settled, fully visible viewport.
    column.scroll.viewport_size = () => ({ width: 800, height: viewHeight });
    column.scroll.content_size = () => ({ width: 800, height: viewHeight });
    view.syncColumnScroll(column);
    view.syncColumnScroll(column);
    expect(column.initialLanding).toBe(false);
  }
}
function open(tree: Element, id: string) {
  tree.byId(id).fire("on_click");
}

test.each(["Paper", "Ink"] as const)("live terminal action uses the same quiet icon treatment as its neighbors in %s", theme => {
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Run", turn: 1 },
    { id: "shell", kind: "tool", name: "bash", status: "running", args: { command: "sleep 10" }, turn: 1,
      result: { details: { herdrTerminal: "machine/t123" } } },
  ];
  setAppTerminals([{ address: "machine/t123", state: "live" }]);
  const { draw, close } = renderSession(theme, 520, rows);
  try {
    const tree = draw();
    const icons = ["rpc-terminal-shell", "rpc-jump-shell", "rpc-copy-shell"].map(id =>
      [...tree.byId(id).walk()].find(node => node.kind === "svg")!);
    for (const icon of icons) {
      expect(icon.styles.get("text_color")).toEqual([rpcActionColor(themes[theme])]);
      expect(icon.styles.get("size")).toEqual(icons[1]!.styles.get("size"));
    }
  } finally { close(); setAppTerminals(); }
});

test("bash terminal action follows the App's live snapshot and opens the native peek", () => {
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Run", turn: 1 },
    { id: "shell", kind: "tool", name: "bash", status: "running", args: { command: "sleep 10" }, turn: 1,
      result: { details: { herdrTerminal: "t123" } } },
  ];
  setRpcMountHost({ machine: "machine" });
  setAppTerminals([{ address: "other/t123", state: "live" }, { address: "machine/t123", state: "live" }]);
  const { draw, close } = renderSession("Paper", 520, rows);
  try {
    const present = (id: string) => [...draw().walk()].some(node => node.identifier === id);
    open(draw(), "chat-work-work:human");
    expect(present("rpc-terminal-shell")).toBe(true);
    expect(present("chat-terminal-shell")).toBe(true);
    rpcMountCommands.length = 0;
    const stop = { stop_propagation() {} };
    draw().byId("rpc-terminal-shell").fire("on_click", {}, stop);
    draw().byId("chat-terminal-shell").fire("on_click", {}, stop);
    expect(rpcMountCommands).toEqual([
      { name: "terminal.peek", args: { terminal: "machine/t123" } },
      { name: "terminal.peek", args: { terminal: "machine/t123" } },
    ]);
    const stale = draw().byId("rpc-terminal-shell");
    setAppTerminals([{ address: "machine/t123", state: "finished" }]);
    stale.fire("on_click", {}, stop);
    expect(rpcMountCommands).toHaveLength(2);
    expect(present("rpc-terminal-shell")).toBe(false);
    expect(present("chat-terminal-shell")).toBe(false);
    setAppTerminals([{ address: "other/t123", state: "live" }]);
    expect(present("rpc-terminal-shell")).toBe(false);
    expect(present("chat-terminal-shell")).toBe(false);
    stale.fire("on_click", {}, stop);
    expect(rpcMountCommands).toHaveLength(2);
  } finally { close(); setAppTerminals(); setRpcMountHost(); }
});

test("a live process does not restore the retired Processes dock", () => {
  setAppTerminals([{ address: "machine/t123", state: "live" }]);
  const { draw, send, close } = renderSession("Paper", 520);
  try {
    // A stale broker can still send the former terminal feed during an upgrade.
    send({ v: 1, type: "terminal.snapshot", generation: "fixture", seq: 0,
      items: [{ id: "legacy", status: "running", background: true, startedAt: 1, command: "sleep 10" }] });
    const nodes = [...draw().walk()];
    expect(nodes.some(node => node.identifier === "rpc-terminal-dock-toggle")).toBe(false);
  } finally { close(); setAppTerminals(); }
});

test("finished bash output stays readable without a terminal action", async () => {
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Run", turn: 1 },
    { id: "shell", kind: "tool", name: "bash", status: "completed", args: { command: "echo done" }, turn: 1,
      result: { content: [{ type: "text", text: "finished-output-marker" }], details: { herdrTerminal: "t123" } } },
  ];
  setRpcMountHost({ machine: "machine" });
  setAppTerminals([{ address: "machine/t123", state: "finished" }]);
  const { draw, drain, close } = renderSession("Paper", 520, rows);
  try {
    open(draw(), "chat-work-work:human");
    open(draw(), "rpc-tool-shell");
    await drain();
    const tree = draw();
    expect(tree.snapshot()).toContain("finished-output-marker");
    expect([...tree.walk()].some(node => ["rpc-terminal-shell", "chat-terminal-shell"].includes(String(node.identifier)))).toBe(false);
  } finally { close(); setAppTerminals(); setRpcMountHost(); }
});

test.each([
  ["Worked tool", "rpc-preview-history", "rpc-tool-tool", "chat-tool-copy-tool"],
  ["Worked message", "rpc-preview-history", "rpc-delivery-delivery", "chat-item-copy-delivery"],
  ["Worked review", "rpc-preview-history", "rpc-delivery-review", "chat-item-copy-review"],
  ["History review", "rpc-preview-activity", "rpc-delivery-review", "rpc-copy-review"],
  ["History tool", "rpc-preview-activity", "rpc-tool-tool", "rpc-copy-tool"],
  ["History message", "rpc-preview-activity", "rpc-delivery-delivery", "rpc-copy-delivery"],
  ["History reasoning", "rpc-preview-activity", "rpc-fold-reasoning-thought", "rpc-copy-thought"],
])("%s has one shared hover band and a vertically centred action group", (_label, laneId, rowId, copyId) => {
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Start work", turn: 1 },
    { id: "tool", kind: "tool", name: "read", status: "completed", args: {}, turn: 1 },
    { id: "thought", kind: "reasoning", text: "A thought", streaming: false, turn: 1 },
    { id: "delivery", kind: "user", text: '<hc from="t1">Background update</hc>', turn: 2 },
    { id: "review", kind: "user", text: "Plannotator: notes.md (pn-12ab) — Feedback.\nTarget: /docs/notes.md\n\nPlease revise.", timestamp: 345_000, turn: 2 },
    { id: "reply", kind: "assistant", text: "Done", turn: 2 },
  ];
  const { view, draw, syncVisible, close } = renderSession("Paper", 520, []);
  try {
    view.updateRows(rows, true, undefined, view.composerState, undefined, { ...display, openedWorkView: "whole" }, view.historyWindow, undefined);
    syncVisible();
    open(draw(), "chat-work-work:human");
    const lane = (tree: Element) => [...tree.walk()].find(node => node.kind === "v_virtual_list" && node.args[0] === laneId)!;
    function path(node: Element, id: string): Element[] | undefined {
      if (node.identifier === id) return [node];
      for (const child of node.nodes) if (child instanceof Element) {
        const found = path(child, id);
        if (found) return [node, ...found];
      }
      return undefined;
    }
    const headerPath = (tree: Element) => {
      const ancestors = path(lane(tree), copyId)!;
      const header = [...ancestors].reverse().find(node => [...node.walk()].some(child => child.identifier === rowId))!;
      return { ancestors, header };
    };
    const bands = (header: Element) => header.nodes.filter((node): node is Element => node instanceof Element &&
      node.styles.has("absolute") && node.styles.has("bg") && node.styles.has("left") && node.styles.has("right"));
    const rest = headerPath(draw());
    if (rowId === "rpc-delivery-review") expect([...rest.header.walk()].filter(node => node.identifier === "rpc-clock-review")).toHaveLength(1);
    expect(bands(rest.header)).toHaveLength(0);
    const headerIndex = rest.ancestors.indexOf(rest.header);
    const hoverTargets = rest.ancestors.slice(0, headerIndex + 1).filter(node => node.handlers.has("on_hover"));
    for (const node of hoverTargets.slice(-2)) node.fire("on_hover", true);
    const hovered = headerPath(draw());
    const [band] = bands(hovered.header);
    expect(bands(hovered.header)).toHaveLength(1);
    expect(band.styles.get("left")).toEqual(band.styles.get("right"));
    expect(band.styles.get("left")).toEqual([-9]);
    const actionAncestors = hovered.ancestors.slice(hovered.ancestors.indexOf(hovered.header));
    expect(actionAncestors.some(node => node.styles.has("items_center") &&
      (node === hovered.header || node.styles.get("h")?.[0] === view.toolHeight()))).toBe(true);
    const headerButton = hovered.header.byId(rowId);
    const copy = hovered.header.byId(copyId);
    expect(headerButton.styles.get("h")).toEqual([view.toolHeight()]);
    expect(copy.styles.get("size")?.[0]).toBeLessThanOrEqual(view.toolHeight());
    if (laneId === "rpc-preview-history") expect(copy.styles.get("opacity")).toEqual([1]);
    if (rowId === "rpc-tool-tool" || laneId === "rpc-preview-history") {
      expect(actionAncestors.some(node => node.styles.get("right")?.[0] === -4)).toBe(true);
    } else {
      const group = actionAncestors.find(node => node.styles.get("h")?.[0] === view.toolHeight() && node.styles.has("items_center"));
      expect(group?.styles.has("flex_none")).toBe(true);
    }
  } finally { close(); }
});

// This checks the renderer's structural contract, not shaped glyph geometry.
// A native measurement is still needed to prove the 0.5 DIP tolerance.
function elementPath(root: Element, target: Element): Element[] | undefined {
  if (root === target) return [root];
  for (const child of root.nodes) {
    if (!(child instanceof Element)) continue;
    const path = elementPath(child, target);
    if (path) return [root, ...path];
  }
  return undefined;
}

test.each([true, false])("reasoning uses the supported host's alignment path: %s", supported => {
  vi.stubGlobal("window", supported ? { ...windowHost, text_baselines: () => [] } : windowHost);
  const { view, close } = renderSession("Paper", 520, []);
  try {
    for (const text of ["One short thought", "First line of thought.\n\nAnother paragraph."]) {
      const row = { id: "baseline-thought", kind: "reasoning", clock: "09:23:15", text,
        thoughtHtml: inertThoughtHtml(text), streaming: false, turn: 1 };
      const body = view.workBody(view.chat, { members: [row] }, themes.Paper, 500, themes.Paper.surface, {}, {}, undefined) as Element;
      const line = body.byId("chat-work-reasoning-row-baseline-thought");
      expect(line.styles.has(supported ? "items_baseline" : "items_start")).toBe(true);
      expect([...line.walk()].some(node => node.identifier === "rpc-clock-baseline-thought")).toBe(true);
      expect([...line.walk()].some(node => node.kind.startsWith("TextView.") && node.args[0] === "chat-reasoning-baseline-thought")).toBe(true);
    }
  } finally { close(); }
});

test.each([true, false])("review card retains mixed text baseline alignment on either host: %s", supported => {
  vi.stubGlobal("window", supported ? { ...windowHost, text_baselines: () => [] } : windowHost);
  const { view, close } = renderSession("Paper", 520, []);
  const decision = { id: "pn-fixture", outcome: "Approved", comments: 0, body: "", targets: ["/fixture/folder/file.md"] };
  try {
    const card = view.reviewBody(view.chat, { id: "review-fixture", kind: "user", delivery: { plannotator: decision } },
      themes.Paper, themes.Paper.surface) as Element;
    for (const value of [decision.id, "/fixture/folder/"]) {
      const text = [...card.walk()].find(node => node.nodes.includes(value));
      expect(text).toBeDefined();
      const path = elementPath(card, text!)!;
      const parent = path.at(-2)!;
      expect(parent.styles.has("items_baseline")).toBe(true);
      expect(parent.nodes.filter(node => node instanceof Element).length).toBeGreaterThan(1);
    }
  } finally { close(); }
});

test.each(["Paper", "Ink"] as const)("worked reasoning displays all paragraphs without a fold control in %s", theme => {
  const { view, close } = renderSession(theme, 520, []);
  const text = "First paragraph with several words.\n\nSecond paragraph with more words.\n\nFinal paragraph remains visible.";
  const row = { id: "long-thought", kind: "reasoning", text, thoughtHtml: inertThoughtHtml(text), streaming: false, turn: 1 };
  try {
    const body = view.workBody(view.chat, { members: [row] }, themes[theme], 500, themes[theme].surface, {}, {}, undefined) as Element;
    const nodes = [...body.walk()];
    const reasoning = nodes.find(node => node.kind.startsWith("TextView.") && node.args[0] === "chat-reasoning-long-thought")!;
    expect(reasoning).toBeDefined();
    expect(String(reasoning.args[1])).toContain("First paragraph");
    expect(String(reasoning.args[1])).toContain("Second paragraph");
    expect(String(reasoning.args[1])).toContain("Final paragraph");
    expect(nodes.some(node => node.kind === "svg" && String(node.args[0]).includes("fold"))).toBe(false);
    expect(nodes.some(node => node.styles.has("max_h") || node.styles.has("overflow_hidden"))).toBe(false);
    expect(nodes.some(node => node.handlers.has("on_click") && node.styles.get("role")?.[0] === "button")).toBe(false);
    expect(body.byId("chat-item-copy-long-thought")).toBeDefined();
  } finally { close(); }
});

test.each(["Paper", "Ink"] as const)("streaming Chat reasoning reveals every paragraph and copies the full source in %s", async theme => {
  const text = "First paragraph with several words.\n\nSecond paragraph with more words.\n\nFinal paragraph remains visible.";
  const row: HistoryRow = { id: "live-thought", kind: "reasoning", text, streaming: true, turn: 1 };
  const { view, close } = renderSession(theme, 520, [row]);
  const clock = vi.spyOn(Date, "now");
  let now = 1000;
  clock.mockImplementation(() => now);
  try {
    const render = () => view.workBody(view.chat, { members: [row] }, themes[theme], 500, themes[theme].surface, {}, {}, undefined) as Element;
    const body = render();
    const wrapper = body.nodes[0] as Element;
    const header = wrapper.nodes[0] as Element;
    wrapper.fire("on_hover", true);
    header.fire("on_hover", true);
    const hovered = render();
    const hoverHeader = ((hovered.nodes[0] as Element).nodes[0] as Element);
    expect(hoverHeader.nodes.some(node => node instanceof Element && node.styles.has("absolute") && node.styles.has("bg"))).toBe(true);
    expect(hovered.byId("chat-item-copy-live-thought").styles.get("opacity")).toEqual([1]);
    const writes: string[] = [];
    const pending: Promise<void>[] = [];
    const cx = { stop_propagation() {}, write_to_clipboard: (value: string) => writes.push(value),
      timer: { after() {} }, spawn(fn: (cx: unknown) => Promise<void>) { pending.push(fn(this)); } };
    hovered.byId("chat-item-copy-live-thought").fire("on_click", {}, cx);
    await Promise.all(pending);
    expect(writes).toEqual([text]);
    now += 10000;
    const nodes = [...render().walk()];
    const reasoning = nodes.find(node => node.kind.startsWith("TextView.") && node.args[0] === "chat-reasoning-live-thought")!;
    expect(String(reasoning.args[1])).toContain("First paragraph");
    expect(String(reasoning.args[1])).toContain("Second paragraph");
    expect(String(reasoning.args[1])).toContain("Final paragraph");
    expect(nodes.some(node => node.styles.has("max_h") || node.styles.has("overflow_hidden"))).toBe(false);
    expect(nodes.some(node => node.handlers.has("on_click") && node.styles.get("role")?.[0] === "button")).toBe(false);
    expect(nodes.some(node => node.kind === "svg" && String(node.args[0]).includes("fold"))).toBe(false);
  } finally { clock.mockRestore(); close(); }
});

test.each([
  ["thinking", false, true],
  ["working", true, true],
  ["thought", false, false],
  ["worked", true, false],
] as const)("%s Chat card shows its entire nested reasoning", (label, withTool, live) => {
  const text = "First paragraph with several words.\n\nSecond paragraph with more words.\n\nFinal paragraph remains visible.";
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Start", turn: 1 },
    { id: "thought", kind: "reasoning", text, streaming: live, turn: 1 },
    ...(withTool ? [{ id: "tool", kind: "tool" as const, name: "read", status: "completed" as const, args: {}, turn: 1 }] : []),
    ...(!live ? [{ id: "reply", kind: "assistant" as const, text: "Done", turn: 1 }] : []),
  ];
  const { view, draw, syncVisible, close } = renderSession("Paper", 520, []);
  const clock = vi.spyOn(Date, "now");
  let now = 1000;
  clock.mockImplementation(() => now);
  try {
    view.updateRows(rows, live, undefined, view.composerState, undefined, { ...display, openedWorkView: "whole" }, view.historyWindow, undefined);
    syncVisible();
    const work = view.chat.rows.find((row: { id: string }) => row.id === "agent:human").chatParts[0];
    expect(work.label).toBe(label);
    open(draw(), "chat-work-work:human");
    draw();
    now += 10000;
    const chat = [...draw().walk()].find(node => node.kind === "v_virtual_list" && node.args[0] === "rpc-preview-history")!;
    const nodes = [...chat.walk()];
    const reasoning = nodes.find(node => node.kind.startsWith("TextView.") && node.args[0] === "chat-reasoning-thought")!;
    expect(reasoning).toBeDefined();
    for (const paragraph of ["First paragraph", "Second paragraph", "Final paragraph"]) expect(String(reasoning.args[1])).toContain(paragraph);
    expect(nodes.some(node => node.identifier === "rpc-fold-reasoning-thought")).toBe(false);
    expect(chat.byId("chat-item-copy-thought")).toBeDefined();
  } finally { clock.mockRestore(); close(); }
});

test.each([false, true])("question card remains a full-width row after the work group (answered: %s)", answered => {
  const rows = [
    { id: "human", kind: "user", text: "Start", turn: 1 },
    { id: "tool", kind: "tool", name: "ask_user", status: answered ? "completed" : "running", callId: "call-1", args: { title: "Greenhouse plans" }, turn: 1 },
  ];
  const { view, syncVisible, close } = renderSession("Paper", 520, []);
  try {
    view.askCards.set("flow-1", { flowId: "flow-1", toolCallId: "call-1", title: "Greenhouse plans", questions: [{}] });
    if (answered) view.asks.closed.set("flow-1", { outcome: "answered" });
    view.updateRows(rows, !answered, undefined, view.composerState, undefined, display, view.historyWindow, undefined);
    syncVisible();
    const row = view.chat.rows.find((entry: { id: string }) => entry.id === "agent:human");
    const tree = view.row(view.chat, row, themes.Paper) as Element;
    const card = tree.byId("rpc-ask-card-flow-1");
    const work = tree.byId("chat-work-work:human");
    const ancestors = (target: Element) => {
      const path: Element[] = [];
      const visit = (node: Element): boolean => {
        path.push(node);
        if (node === target) return true;
        for (const child of node.nodes) if (child instanceof Element && visit(child)) return true;
        path.pop();
        return false;
      };
      expect(visit(tree)).toBe(true);
      return path;
    };
    const cardPath = ancestors(card), workPath = ancestors(work);
    const split = cardPath.findIndex((node, index) => node !== workPath[index]);
    const common = cardPath[split - 1];
    expect(common.styles.has("bg")).toBe(false);
    expect(common.nodes.indexOf(workPath[split])).toBeLessThan(common.nodes.indexOf(cardPath[split]));
    expect(card.styles.has("w_full")).toBe(true);
    expect(card.styles.get("accessibility_label")).toEqual([`${answered ? "Answered" : "Waiting for answer"}: Greenhouse plans`]);
  } finally { close(); }
});

test("restores an answered background question card from the journal", () => {
  const entries: Entry[] = [
    { id: "queued", parentId: null, type: "custom", customType: "ask:queued", data: { version: 1, requestId: "request", toolCallId: "call-1" } },
    { id: "completed", parentId: "queued", type: "custom", customType: "ask:queue-completed",
      data: { requestId: "request", result: { title: "Greenhouse plans", cancelled: false, questions: [{ id: "q" }], answers: { q: {} } } } },
  ];
  const receipt = { id: "tool", kind: "tool", name: "ask_user", status: "completed", callId: "call-1",
    result: { details: { status: "queued", requestId: "request" } }, turn: 1 } as HistoryRow;
  const { view, close } = renderSession("Paper", 520, []);
  try {
    const restored = withAskCompletion(receipt as Parameters<typeof withAskCompletion>[0], savedAskCompletions(entries));
    expect(view.askCardsForWork({ members: [restored] })).toEqual([
      { id: "tool:call-1", title: "Greenhouse plans", questionCount: 1, answered: true },
    ]);
  } finally { close(); }
});

test("History reasoning remains independently foldable", () => {
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Start", turn: 1 },
    { id: "thought", kind: "reasoning", text: "First paragraph.\n\nSecond paragraph.", streaming: false, turn: 1 },
    { id: "reply", kind: "assistant", text: "Done", turn: 1 },
  ];
  const { draw, syncVisible, close } = renderSession("Paper", 520, rows);
  try {
    syncVisible();
    const bodyVisible = () => [...draw().walk()].some(node => node.kind.startsWith("TextView.") && node.args[0] === "rpc-thought-markdown-thought");
    expect(bodyVisible()).toBe(true);
    open(draw(), "rpc-fold-reasoning-thought");
    expect(bodyVisible()).toBe(false);
    open(draw(), "rpc-fold-reasoning-thought");
    expect(bodyVisible()).toBe(true);
  } finally { close(); }
});

test.each(["Paper", "Ink"] as const)("worked reasoning has a shared hover band in %s without changing its text width", theme => {
  const { view, close } = renderSession(theme, 520, []);
  const row = { id: "thought", kind: "reasoning", text: "A thought that can wrap over multiple lines", streaming: false, turn: 1 };
  try {
    const render = () => view.workBody(view.chat, { members: [row] }, themes[theme], 500, themes[theme].surface, {}, {}, undefined) as Element;
    const parts = (body: Element) => {
      const wrapper = body.nodes[0] as Element;
      const header = wrapper.nodes[0] as Element;
      const bands = header.nodes.filter((node): node is Element => node instanceof Element && node.styles.has("absolute") && node.styles.has("bg"));
      return { wrapper, header, bands, copy: body.byId("chat-item-copy-thought") };
    };
    const rest = parts(render());
    expect(rest.bands).toHaveLength(0);
    expect(rest.copy.styles.get("opacity")).toEqual([0]);
    rest.wrapper.fire("on_hover", true);
    rest.header.fire("on_hover", true);
    const hot = parts(render());
    expect(hot.bands).toHaveLength(1);
    expect(hot.bands[0].styles.get("left")).toEqual([-9]);
    expect(hot.bands[0].styles.get("right")).toEqual([-9]);
    expect(hot.copy.styles.get("opacity")).toEqual([1]);
    const action = hot.header.nodes.find(node => node instanceof Element && node.styles.get("right")?.[0] === -4) as Element;
    expect(action.styles.get("top")).toEqual([(view.toolHeight() - Number(hot.copy.styles.get("size")![0])) / 2]);
    expect(hot.header.styles.get("pr")).toEqual(rest.header.styles.get("pr"));
    hot.wrapper.fire("on_hover", false);
    hot.header.fire("on_hover", false);
    expect(parts(render()).bands).toHaveLength(0);
  } finally { close(); }
});

test.each(["Paper", "Ink"] as const)("nested Worked rows share the hover action column and have transparent resting clocks in %s", theme => {
  const time = new Date(2026, 11, 8, 12, 34, 5).getTime();
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Start", timestamp: time, turn: 1 },
    { id: "thought", kind: "reasoning", text: "Consider", streaming: false, timestamp: time, turn: 1 },
    { id: "tool", kind: "tool", name: "read", status: "completed", args: {}, startedAt: time, turn: 1 },
    { id: "reply", kind: "assistant", text: "Done", timestamp: time, turn: 1 },
  ];
  const { view, draw, syncVisible, close } = renderSession(theme, 520, []);
  try {
    view.updateRows(rows, true, undefined, view.composerState, undefined, { ...display, showTimestamps: true, openedWorkView: "whole" }, view.historyWindow, undefined);
    syncVisible();
    open(draw(), "chat-work-work:human");
    const path = (node: Element, id: string): Element[] | undefined => {
      if (node.identifier === id) return [node];
      for (const child of node.nodes) if (child instanceof Element) {
        const found = path(child, id);
        if (found) return [node, ...found];
      }
      return undefined;
    };
    const row = (tree: Element, id: string, copyId: string) => {
      const lane = [...tree.walk()].find(node => node.kind === "v_virtual_list" && node.args[0] === "rpc-preview-history")!;
      const ancestors = path(lane, copyId)!;
      const header = [...ancestors].reverse().find(node => [...node.walk()].some(child => child.identifier === `rpc-clock-${id}`))!;
      const clock = header.byId(`rpc-clock-${id}`);
      const copy = header.byId(copyId);
      const bands = header.nodes.filter((node): node is Element => node instanceof Element && node.styles.has("absolute") && node.styles.has("bg") && node.styles.has("left") && node.styles.has("right"));
      return { header, clock, copy, bands, ancestors };
    };
    const ids = [["thought", "chat-item-copy-thought"], ["tool", "chat-tool-copy-tool"]] as const;
    for (const [id, copyId] of ids) {
      const rest = row(draw(), id, copyId);
      expect((rest.clock.nodes[0] as Element).styles.has("bg")).toBe(false);
      expect(rest.bands).toHaveLength(0);
      expect(rest.copy.styles.get("opacity")).toEqual([0]);
      for (const target of rest.ancestors.slice(0, rest.ancestors.indexOf(rest.header) + 1).filter(node => node.handlers.has("on_hover")).slice(-2)) target.fire("on_hover", true);
      const hot = row(draw(), id, copyId);
      expect(hot.bands).toHaveLength(1);
      expect(hot.bands[0].styles.get("left")).toEqual([-9]);
      expect(hot.bands[0].styles.get("right")).toEqual([-9]);
      expect(hot.copy.styles.get("opacity")).toEqual([1]);
      expect(hot.ancestors.slice(hot.ancestors.indexOf(hot.header)).some(node => node.styles.get("right")?.[0] === -4)).toBe(true);
      for (const target of hot.ancestors.slice(0, hot.ancestors.indexOf(hot.header) + 1).filter(node => node.handlers.has("on_hover")).slice(-2).reverse()) target.fire("on_hover", false);
      expect(row(draw(), id, copyId).bands).toHaveLength(0);
    }
  } finally { close(); }
});

test("a review inside Communicated retains its History row and one clock", () => {
  const time = new Date(2026, 11, 8, 12, 34, 5).getTime();
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Start", turn: 1 },
    { id: "done", kind: "assistant", text: "Done", stopReason: "stop", timestamp: time - 1000, turn: 1 },
    { id: "review", kind: "user", text: "Plannotator: notes.md (pn-12ab) — Feedback.\nTarget: /docs/notes.md\n\nPlease revise.", timestamp: time, turn: 2 },
    { id: "message", kind: "user", text: '<hc from="t1">Update</hc>', timestamp: time + 2000, turn: 2 },
    { id: "reply", kind: "assistant", text: "Acknowledged", timestamp: time + 3000, turn: 2 },
  ];
  const { draw, syncVisible, close } = renderSession("Paper", 520, rows);
  try {
    syncVisible();
    open(draw(), "chat-work-communication:review");
    const lane = (tree: Element) => [...tree.walk()].find(node => node.kind === "v_virtual_list" && node.args[0] === "rpc-preview-history")!;
    const group = lane(draw());
    expect(group.byId("rpc-delivery-review")).toBeDefined();
    expect(group.byId("rpc-copy-review")).toBeDefined();
    expect([...group.walk()].filter(node => node.identifier === "rpc-clock-review")).toHaveLength(1);
    function path(node: Element, id: string): Element[] | undefined {
      if (node.identifier === id) return [node];
      for (const child of node.nodes) if (child instanceof Element) {
        const found = path(child, id);
        if (found) return [node, ...found];
      }
      return undefined;
    }
    const ancestors = path(group, "rpc-copy-review")!;
    const header = [...ancestors].reverse().find(node => [...node.walk()].some(child => child.identifier === "rpc-delivery-review"))!;
    const bands = (node: Element) => node.nodes.filter((child): child is Element => child instanceof Element &&
      child.styles.has("absolute") && child.styles.has("bg") && child.styles.has("left") && child.styles.has("right"));
    expect(bands(header)).toHaveLength(0);
    for (const target of ancestors.slice(0, ancestors.indexOf(header) + 1).filter(node => node.handlers.has("on_hover")).slice(-2)) target.fire("on_hover", true);
    const hotPath = path(lane(draw()), "rpc-copy-review")!;
    const hotHeader = [...hotPath].reverse().find(node => [...node.walk()].some(child => child.identifier === "rpc-delivery-review"))!;
    expect(bands(hotHeader)).toHaveLength(1);
    open(draw(), "rpc-delivery-review");
    expect([...lane(draw()).walk()].some(node => node.kind.startsWith("TextView.") && node.args.includes("Please revise."))).toBe(true);
  } finally { close(); }
});

test("renders a stopped agent's message before its next thought", () => {
  const time = new Date(2026, 11, 8, 12, 34, 5).getTime();
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Start", turn: 1 },
    { id: "done", kind: "assistant", text: "Finished", stopReason: "stop", timestamp: time - 1000, turn: 1 },
    { id: "incoming", kind: "user", text: '<hc from="t9 reviewer">Check the result</hc>', timestamp: time, turn: 2 },
    { id: "thought", kind: "reasoning", text: "Consider the message", streaming: false, timestamp: time + 1000, turn: 2 },
    { id: "reply", kind: "assistant", text: "Acknowledged", timestamp: time + 4000, turn: 2 },
  ];
  const { draw, syncVisible, close } = renderSession("Paper", 520, rows);
  try {
    syncVisible();
    const tree = draw();
    const bubble = tree.byId("rpc-turn-part-agent:human");
    const nodes = [...bubble.walk()];
    const message = nodes.find(node => node.identifier === "chat-work-communication:incoming")!;
    const thought = nodes.find(node => node.identifier === "chat-work-work:incoming")!;
    expect(message).toBeDefined();
    expect(thought).toBeDefined();
    expect(nodes.indexOf(message)).toBeLessThan(nodes.indexOf(thought));
    const text = [...message.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string")).join("");
    expect(text).toContain("reviewer");
    expect(text).toContain(timestampLabel(time));
    expect(String(thought.styles.get("accessibility_label")?.[0])).toContain("3s");
    open(tree, "chat-work-communication:incoming");
    const expanded = draw();
    expect([...expanded.walk()].filter(node => node.kind.startsWith("TextView.")).map(node => node.args)).toContainEqual(expect.arrayContaining(["rpc-communication-incoming", expect.stringContaining("Check the result")]));
  } finally { close(); }
});

test.each(["Paper", "Ink"] as const)("shows and expands a reviewed file bundle in %s", theme => {
  const paths = Array.from({ length: 7 }, (_, i) => `/docs/sub/file-${i}.md`);
  const text = `Plannotator: 7 files: file-0.md +6 more (pn-abc) — Approved.\nTargets:\n${paths.map(path => `- ${path}`).join("\n")}\n\nThe user approved.`;
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Start", turn: 1 },
    { id: "done", kind: "assistant", text: "Finished", stopReason: "stop", turn: 1 },
    { id: "review", kind: "user", text, turn: 2 },
    { id: "reply", kind: "assistant", text: "Acknowledged", turn: 2 },
  ];
  const { view, draw, syncVisible, close } = renderSession(theme, 520, rows);
  try {
    syncVisible();
    const tree = draw();
    expect(view.chat.rows.filter((row: { chatParts?: unknown }) => row.chatParts)).toHaveLength(1);
    const folded = tree.byId("chat-work-communication:review");
    const foldedText = [...folded.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string")).join("");
    expect(foldedText).toContain("7 files");
    expect(foldedText).not.toContain("file-0.md");
    open(tree, "chat-work-communication:review");
    let expanded = draw();
    const strings = () => [...expanded.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));
    expect(strings()).toContain("file-4.md");
    expect(strings()).not.toContain("file-5.md");
    expect(strings()).not.toContain("The user approved.");
    expect(strings()).toContain("+2 more");
    expanded.byId("rpc-review-more-review").fire("on_click", {}, { stop_propagation() {} });
    expanded = draw();
    expect(strings()).toContain("file-6.md");
    expect(view.expanded.has("plannotator-more:review")).toBe(true);
    open(expanded, "chat-work-communication:review");
    expect(view.expanded.has("communication:review")).toBe(false);
  } finally { close(); }
});

test.each([
  { subject: "notes.md", target: "/docs/notes.md", outcome: "Feedback · 2 comments", body: "## Feedback\n\nPlease revise **this section**." },
  { subject: "pull request", target: "https://github.com/example/project/pull/42", outcome: "Changes requested · 1 comment", body: "## Review\n\nPlease update the implementation." },
])("shows a folded and expanded review for $subject", ({ subject, target, outcome, body }) => {
  const text = `Plannotator: ${subject} (pn-abc) — ${outcome}.\nTarget: ${target}\n\n${body}`;
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Start", turn: 1 },
    { id: "done", kind: "assistant", text: "Finished", stopReason: "stop", turn: 1 },
    { id: "review", kind: "user", text, turn: 2 },
    { id: "reply", kind: "assistant", text: "Acknowledged", turn: 2 },
  ];
  const { draw, syncVisible, close } = renderSession("Paper", 520, rows);
  try {
    syncVisible();
    const tree = draw();
    const folded = tree.byId("chat-work-communication:review");
    const foldedText = [...folded.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string")).join("");
    expect(foldedText).toContain(subject === "notes.md" ? "notes.md" : "#42");
    expect([...folded.walk()].some(node => node.kind.startsWith("TextView.") && node.args.includes(body))).toBe(false);
    open(tree, "chat-work-communication:review");
    const expanded = draw();
    expect([...expanded.walk()].filter(node => node.kind.startsWith("TextView.")).map(node => node.args))
      .toContainEqual(expect.arrayContaining(["rpc-review-review", body]));
    const visible = [...expanded.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string")).join("");
    expect(visible).toContain(target);
  } finally { close(); }
});

test("a pause gives each burst its own header, copy and navigation", async () => {
  const time = new Date(2026, 11, 8, 12, 34, 5).getTime();
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Start", timestamp: time - 1000, turn: 1 },
    { id: "first", kind: "assistant", text: "First", timestamp: time, stopReason: "stop", turn: 1 },
    { id: "incoming", kind: "user", text: '<hc from="t9 reviewer">Update</hc>', timestamp: time + 180_000, turn: 2 },
    { id: "reply", kind: "assistant", text: "Second", timestamp: time + 181_000, turn: 2 },
  ];
  const { view, draw, syncVisible, close } = renderSession("Paper", 520, rows);
  try {
    syncVisible();
    const bubbles = view.chat.rows.filter((row: { chatParts?: unknown }) => row.chatParts);
    expect(bubbles.map((row: { id: string }) => row.id)).toEqual(["agent:human", "agent:incoming"]);
    expect(bubbles.map((row: { timestamp: number }) => row.timestamp)).toEqual([time, time + 180_000]);
    const secondBubble = draw().byId("rpc-turn-part-agent:incoming");
    const bubbleText = [...secondBubble.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string")).join("");
    expect(bubbleText).toContain(timestampLabel(time + 180_000));
    expect(bubbles.map((row: { chatParts: { id: string }[] }) => row.chatParts[0].id)).toEqual(["first", "communication:incoming"]);
    const message = draw().byId("chat-work-communication:incoming");
    const text = [...message.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string")).join("");
    expect(text).toContain("reviewer");
    expect(text).not.toContain(timestampLabel(time + 180_000));
    const sources: string[] = [];
    view.client.request = async (_method: string, { id }: { id: string }) => { sources.push(id); return { text: id }; };
    expect(await view.copySource(bubbles[0])).toBe("first");
    expect(await view.copySource(bubbles[1])).toBe("reply");
    expect(sources).toEqual(["first", "reply"]);
    view.goTo(bubbles[1], view.chat);
    expect(view.activity.anchor?.id).toBe("incoming");
  } finally { close(); }
});

test("live and reloaded assistant messages render the same bubbles after a pause", () => {
  const time = new Date(2026, 11, 8, 12, 34, 5).getTime();
  let now = time;
  const user = { role: "user", content: "Start" };
  const first = { role: "assistant", timestamp: time, stopReason: "stop", content: [{ type: "text", text: "First" }] };
  const second = { role: "assistant", timestamp: time + 180_000, stopReason: "stop", content: [{ type: "text", text: "Second" }] };
  const userEntry = { type: "message", id: "human", parentId: null, timestamp: new Date(time - 1000).toISOString(), message: user };
  const history = new RpcPreviewHistory(() => now, true);
  history.commit({ entries: [userEntry], leafId: "human" });
  for (const message of [first, second]) {
    now = message.timestamp;
    history.receive({ type: "message_start", message });
    history.receive({ type: "message_end", message });
  }
  const liveRows = history.rows();
  const restored = new RpcPreviewHistory();
  restored.commit({ entries: [userEntry,
    { type: "message", id: "first", parentId: "human", timestamp: new Date(time).toISOString(), message: first },
    { type: "message", id: "second", parentId: "first", timestamp: new Date(time + 180_000).toISOString(), message: second },
  ], leafId: "second" });
  const project = (rows: HistoryRow[]) => {
    const { view, syncVisible, close } = renderSession("Paper", 520, rows);
    try {
      syncVisible();
      return view.chat.rows.filter((row: { chatParts?: unknown }) => row.chatParts)
        .map((row: { timestamp: number; chatParts: { text: string }[] }) => ({ timestamp: row.timestamp, texts: row.chatParts.map(part => part.text) }));
    } finally { close(); }
  };
  const expected = [{ timestamp: time, texts: ["First"] }, { timestamp: time + 180_000, texts: ["Second"] }];
  expect(project(liveRows)).toEqual(expected);
  expect(project(restored.rows())).toEqual(expected);
});

test("a live work cut keeps both groups independent and repeats the waiting tool", () => {
  const time = new Date(2026, 11, 8, 12, 34, 5).getTime();
  const now = vi.spyOn(Date, "now").mockReturnValue(time);
  const user = { id: "human", kind: "user", text: "Start", timestamp: time - 1000, turn: 1 };
  const tool = { id: "wait", kind: "tool", name: "hc", status: "running", args: {}, startedAt: time, turn: 1 };
  const incoming = { id: "incoming", kind: "user", text: '<hc from="t9 reviewer">Update</hc>', timestamp: time + 180_000, turn: 2 };
  const { view, syncVisible, close } = renderSession("Paper", 520, []);
  const publish = (rows: object[]) => {
    view.updateRows(rows, true, undefined, view.composerState, undefined, display, view.historyWindow, undefined);
    syncVisible();
  };
  try {
    publish([user, tool]);
    const old = view.chat.rows.find((row: { id: string }) => row.id === "agent:human").chatParts[0];
    view.workStates.get(old.id).manual = true;
    publish([user, tool, incoming]);
    expect(view.chat.follow).toBe(true);
    expect([...view.chat.sizes].every((size: number) => Number.isFinite(size) && size > 0)).toBe(true);
    const bubbles = view.chat.rows.filter((row: { chatParts?: unknown }) => row.chatParts);
    const before = bubbles[0].chatParts[0];
    const after = bubbles[1].chatParts[1];
    expect([before.state, before.duration, after.state, after.startedAt]).toEqual(["done", 180_000, "working", time + 180_000]);
    expect(before.memberIds).toEqual(["wait"]);
    expect(after.memberIds).toEqual(["wait"]);
    expect(view.workOpen(before)).toBe(true);
    view.workStates.get(after.id).manual = true;
    publish([user, tool, incoming]);
    const next = view.chat.rows.filter((row: { chatParts?: unknown }) => row.chatParts);
    expect(view.workOpen(next[0].chatParts[0])).toBe(true);
    expect(view.workOpen(next[1].chatParts[1])).toBe(true);
  } finally { close(); now.mockRestore(); }
});

test("keeps consecutive replies in one bubble until the next visible user message", () => {
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "First request", turn: 1 },
    { id: "first", kind: "assistant", text: "First answer", timestamp: 345_000, turn: 1 },
    { id: "delivery", kind: "user", text: '<hc from="t1">Background update</hc>', turn: 2 },
    { id: "second", kind: "assistant", text: "Second answer", timestamp: 346_000, turn: 2 },
    { id: "third", kind: "assistant", text: "Third answer", timestamp: 347_000, turn: 3 },
    { id: "next-human", kind: "user", text: "Next request", turn: 4 },
    { id: "next-reply", kind: "assistant", text: "Next answer", timestamp: 348_000, turn: 4 },
  ];
  const { draw, syncVisible, close } = renderSession("Paper", 520, rows);
  try {
    syncVisible();
    const tree = draw();
    const chat = [...tree.walk()].find(node => node.kind === "v_virtual_list" && node.args[0] === "rpc-preview-history")!;
    const nodes = [...chat.walk()];
    for (const id of ["first", "second", "third", "next-reply"]) expect(nodes.some(node => node.identifier === `rpc-reply-part-${id}`)).toBe(true);
    expect(nodes.filter(node => String(node.identifier).startsWith("rpc-copy-")).map(node => node.identifier)).toEqual([
      "rpc-copy-human", "rpc-copy-agent:human", "rpc-copy-next-human", "rpc-copy-agent:next-human",
    ]);
    expect(nodes.filter(node => String(node.identifier).startsWith("rpc-clock-")).map(node => node.identifier)).toEqual([
      "rpc-clock-agent:human", "rpc-clock-agent:next-human",
    ]);
  } finally { close(); }
});

test.each(["chat", "activity"])("%s block fields keep their controls on a caption above the full-width content", columnName => {
  const { view, close } = renderSession("Paper", 520, []);
  try {
    const ctx = { chatWrap: columnName === "chat", wake: () => {} };
    const row = { id: "call", kind: "tool", name: "read" };
    const header = new Element("caption");
    const block = { id: "output", title: "Output", field: "result", text: "a long first line", content: new Element("content"), header };
    const render = (): Element => view.toolFieldBlock(row, block, ctx, themes.Paper, view[columnName]);
    const rest = render();
    const rowAtRest = rest.nodes[0] as Element;
    rest.fire("on_hover", true);
    const hovered = render();
    const rowHovered = hovered.nodes[0] as Element;
    const plate = hovered.nodes[2] as Element;
    const reserved = rowAtRest.styles.get("pr")?.[0] as number;
    const right = plate.styles.get("right")?.[0] as number;
    const actionSizes = [...plate.walk()].filter(node => node.kind === "Button").map(node => node.styles.get("size")?.[0] as number);
    expect(actionSizes).toEqual([22, 22]);
    expect(reserved).toBeGreaterThanOrEqual(right + actionSizes.reduce((a, b) => a + b, 0));
    expect(rowAtRest.styles.get("h")).toEqual([24]);
    expect((plate.styles.get("top")?.[0] as number) + Math.max(...actionSizes)).toBeLessThanOrEqual(24);
    expect(block.content.styles.has("pr")).toBe(false);
    expect(rowAtRest.nodes).toEqual([header]);
    expect(rowHovered.styles).toEqual(rowAtRest.styles);
    expect(rest.nodes[1]).toBe(block.content);
    expect(hovered.nodes[1]).toBe(block.content);
  } finally { close(); }
});
test.each(["chat", "activity"])("inline %s fields keep the full content width and reveal a fading action plate only on hover", columnName => {
  const { view, close } = renderSession("Paper", 520, []);
  try {
    const ctx = { chatWrap: columnName === "chat", wake: () => {} };
    const row = { id: "call", kind: "tool", name: "read" };
    const content = new Element("inline-value");
    const block = { id: "path", title: "Path", field: "path", text: "a long path", content, inline: true };
    const render = (): Element => view.toolFieldBlock(row, block, ctx, themes.Paper, view[columnName]);
    const rest = render();
    expect(rest.nodes).toEqual([content]);
    expect(rest.styles.has("pr")).toBe(false);
    expect(content.styles.has("pr")).toBe(false);

    rest.fire("on_hover", true);
    const hovered = render();
    expect(hovered.nodes[0]).toBe(content);
    expect(hovered.styles).toEqual(rest.styles);
    const overlay = hovered.nodes[1] as Element;
    expect(overlay.styles.has("absolute")).toBe(true);
    expect(overlay.styles.has("items_center")).toBe(true);
    const [fade, plate] = overlay.nodes as Element[];
    expect(fade.kind).toBe("paint_path");
    const gradient = fade.args[0] as { linear_gradient: [number, string, string] };
    expect(gradient.linear_gradient[1]).toBe(`${gradient.linear_gradient[2]}00`);
    expect(plate.styles.get("bg")).toEqual([gradient.linear_gradient[2]]);
    expect([...plate.walk()].filter(node => node.kind === "Button").map(node => node.styles.get("size")?.[0])).toEqual([22, 22]);

    hovered.fire("on_hover", false);
    expect(render().nodes).toEqual([content]);
  } finally { close(); }
});
test("field controls stay local to the hovered field and copy its complete original", async () => {
  const { view, close } = renderSession("Paper", 520, []);
  try {
    const source = "complete field content";
    const request = vi.fn(async (_op: string, { offset }: { offset: number }) =>
      ({ text: source.slice(offset, offset + 5), total: source.length }));
    view.client.request = request;
    const ctx = { chatWrap: true, wake: () => {} };
    const row = { id: "call", kind: "tool", name: "bash" };
    const block = (id: string) => ({ id, title: id, field: id, text: "preview", content: new Element("content") });
    const render = (id: string): Element => view.toolFieldBlock(row, block(id), ctx, themes.Paper, view.chat);
    expect([...render("command").walk()].some(node => node.identifier === "rpc-tool-field-copy-chat/call/command")).toBe(false);
    render("command").fire("on_hover", true);
    const hovered = render("command");
    expect(hovered.byId("rpc-tool-field-copy-chat/call/command").styles.get("size")).toEqual([22]);
    expect(hovered.byId("rpc-tool-field-zoom-chat/call/command").styles.get("size")).toEqual([22]);
    expect([...render("output").walk()].some(node => String(node.identifier).startsWith("rpc-tool-field-copy-"))).toBe(false);
    const writes: string[] = [];
    const pending: Promise<void>[] = [];
    const cx = {
      stop_propagation: vi.fn(), write_to_clipboard: (text: string) => writes.push(text),
      timer: { after: () => {} }, spawn(fn: (cx: unknown) => Promise<void>) { pending.push(fn(this)); },
    };
    hovered.byId("rpc-tool-field-copy-chat/call/command").fire("on_click", {}, cx);
    await Promise.all(pending);
    expect(cx.stop_propagation).toHaveBeenCalledOnce();
    expect(request).toHaveBeenNthCalledWith(1, "copy-tool", { id: "call", field: "command", offset: 0 });
    expect(request.mock.calls.length).toBeGreaterThan(1);
    expect(writes).toEqual([source]);
    render("command").fire("on_hover", false);
    expect([...render("command").walk()].some(node => node.identifier === "rpc-tool-field-copy-chat/call/command")).toBe(false);
  } finally { close(); }
});

test("keeps Chat rows unchanged when History is hidden and shown", () => {
  const answeredAsk = { id: "ask", kind: "tool", name: "ask_user", status: "completed", askStatus: "answered", args: { title: "Choose" }, turn: 1 } as const;
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Start work", turn: 1 },
    { id: "tool", kind: "tool", name: "read", status: "completed", args: {}, turn: 1 },
    answeredAsk,
    { id: "thought", kind: "reasoning", text: "A thought", streaming: false, turn: 1 },
    { id: "delivery", kind: "user", text: '<hc from="t1">Background update</hc>', turn: 2 },
    { id: "follow", kind: "user", text: "Continue", turn: 3, sendReceipt: { mode: "followUp", at: 100 } },
    { id: "reply", kind: "assistant", text: "Work complete", turn: 3 },
    { id: "error", kind: "notice", severity: "error", text: "Error: fixture failure", turn: 3 },
    { id: "notice", kind: "extension-notice", lane: "chat", severity: "info", text: "Fixture notice", timestamp: 200, turn: 3 },
  ];
  const { view, draw, syncVisible, close } = renderSession("Paper", 520, []);
  try {
    view.updateRows(rows, true, undefined, view.composerState, undefined, view.display, view.historyWindow, undefined);
    syncVisible();
    const ids = (column: { rows: { id: string }[] }) => column.rows.map(row => row.id);
    expect(ids(view.activity)).toEqual(expect.arrayContaining(["tool", "ask", "thought", "delivery", "follow.send-receipt"]));
    const expectedChat = ["human", "agent:human", "follow", "agent:follow"];
    const assertChat = () => {
      expect(ids(view.chat)).toEqual(expectedChat);
      // Activity belongs inside the folded work group, never as separate Chat rows.
      const work = view.chat.rows.find((row: { id: string }) => row.id === "agent:human").chatParts;
      expect(work.map((part: { kind: string }) => part.kind)).toEqual(["work"]);
      expect(work[0].members.map((member: { id: string }) => member.id)).toEqual(["tool", "ask", "thought", "delivery"]);
      expect(view.workOpen(work[0])).toBe(false);
      const chat = [...draw().walk()].find(node => node.kind === "v_virtual_list" && node.args[0] === "rpc-preview-history")!;
      const parts = [...chat.walk()].map(node => node.identifier).filter(id => typeof id === "string" && id.startsWith("rpc-turn-part-"));
      expect(parts).toEqual(expectedChat.map(id => `rpc-turn-part-${id}`));
    };
    const toggle = () => draw().byId("rpc-activity-toggle").fire("on_click", {}, { stop_propagation() {} });
    assertChat();
    toggle();
    assertChat();
    toggle();
    assertChat();
  } finally { close(); }
});

test.each([
  ["window", true],
  ["strip", true],
  ["whole", false],
])("live work follows the %s view through completion", (openedWorkView, liveOpen) => {
  const { view, draw, syncVisible, close } = renderSession("Paper", 520, []);
  const user = { id: "human", kind: "user", text: "Start work", turn: 1 };
  const thought = { id: "thought", kind: "reasoning", text: "Consider the result", streaming: false, timestamp: 1000, turn: 1 };
  const publish = (rows: object[], busy: boolean) => {
    view.updateRows(rows, busy, undefined, view.composerState, undefined, { ...display, openedWorkView }, view.historyWindow, undefined);
    syncVisible();
  };
  const expanded = () => String(draw().byId("chat-work-work:human").styles.get("accessibility_label")?.[0]).endsWith("expanded");
  try {
    publish([user, thought], true);
    expect(expanded()).toBe(liveOpen);
    publish([user, thought, { id: "reply", kind: "assistant", text: "Done", timestamp: 3000, turn: 1 }], false);
    expect(expanded()).toBe(false);
  } finally { close(); }
});

test("a manually collapsed live group stays collapsed as work arrives", () => {
  const { view, draw, syncVisible, close } = renderSession("Paper", 520, []);
  const user = { id: "human", kind: "user", text: "Start", turn: 1 };
  const thought = { id: "thought", kind: "reasoning", text: "Working", streaming: true, turn: 1 };
  try {
    view.updateRows([user, thought], true, undefined, view.composerState, undefined, display, view.historyWindow, undefined);
    syncVisible();
    open(draw(), "chat-work-work:human");
    view.updateRows([user, { ...thought, text: "Still working" }], true, undefined, view.composerState, undefined, display, view.historyWindow, undefined);
    syncVisible();
    expect(view.workOpen(view.chat.rows.find((row: { id: string }) => row.id === "agent:human").chatParts[0])).toBe(false);
  } finally { close(); }
});
test("opening one work group survives re-projection without opening another", () => {
  const { view, draw, syncVisible, close } = renderSession("Paper", 520, []);
  const user = { id: "human", kind: "user", text: "Start work", turn: 1 };
  const thought = { id: "thought", kind: "reasoning", text: "Consider", streaming: false, timestamp: 1000, turn: 1 };
  const reply = { id: "reply", kind: "assistant", text: "First result", timestamp: 3000, turn: 1 };
  const tool = { id: "tool", kind: "tool", name: "read", status: "completed", args: {}, startedAt: 4000, turn: 1 };
  const publish = (rows: object[]) => {
    view.updateRows(rows, false, undefined, view.composerState, undefined, display, view.historyWindow, undefined);
    syncVisible();
  };
  const state = (id: string) => String(draw().byId(`chat-work-work:${id}`).styles.get("accessibility_label")?.[0]);
  try {
    publish([user, thought, reply, tool]);
    open(draw(), "chat-work-work:human");
    expect(state("human")).toContain("expanded");
    expect(state("reply")).toContain("collapsed");
    publish([user, { ...thought, text: "Consider the result" }, reply, tool]);
    expect(state("human")).toContain("expanded");
    expect(state("reply")).toContain("collapsed");
  } finally { close(); }
});

test("a completed work group shorter than a second has no duration", () => {
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Start", turn: 1 },
    { id: "thought", kind: "reasoning", text: "Consider", streaming: false, timestamp: 1000, turn: 1 },
    { id: "reply", kind: "assistant", text: "Done", timestamp: 1999, turn: 1 },
  ];
  const { draw, syncVisible, close } = renderSession("Paper", 520, rows);
  try {
    syncVisible();
    const label = String(draw().byId("chat-work-work:human").styles.get("accessibility_label")?.[0]);
    expect(label).toBe("Thought, collapsed");
  } finally { close(); }
});

test("groups consecutive visible errors and expands their occurrence times", () => {
  const times = [1, 2, 3, 4].map(second => new Date(2026, 11, 8, 12, 34, second).getTime());
  const error = 'Error: OAuth failure: {"error_description":"Token expired"}; url=https://example.test/token\n    at secretStack (private.js:1)';
  const rows: HistoryRow[] = [
    { id: "hidden", kind: "reasoning", text: "Hidden thought", streaming: false, turn: 1 },
    { id: "first-error", kind: "notice", severity: "error", text: error, timestamp: times[0], turn: 1 },
    { id: "second-error", kind: "notice", severity: "error", text: error, timestamp: times[1], turn: 1 },
    { id: "third-error", kind: "notice", severity: "error", text: error, timestamp: times[2], turn: 1 },
    { id: "fourth-error", kind: "notice", severity: "error", text: error, timestamp: times[3], turn: 1 },
    { id: "user", kind: "user", text: "Try again", turn: 2 },
    { id: "after-user", kind: "notice", severity: "error", text: error, timestamp: times[3], turn: 2 },
    { id: "tool", kind: "tool", name: "read", status: "completed", args: {}, turn: 2 },
  ];
  const { draw, syncVisible, close } = renderSession("Paper", 520, rows);
  try {
    syncVisible();
    const collapsed = draw();
    const chat = [...collapsed.walk()].find(node => node.kind === "v_virtual_list" && node.args[0] === "rpc-preview-history")!;
    const buttons = [...chat.walk()].filter(node => String(node.identifier).startsWith("rpc-error-"));
    expect(buttons.map(node => node.identifier)).toEqual(["rpc-error-first-error", "rpc-error-after-user"]);
    const bubble = collapsed.byId("rpc-turn-part-agent:start");
    const visibleText = [...bubble.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));
    expect(visibleText).toContain("OAuth failure: Token expired");
    expect(visibleText).toContain("×4");
    expect(visibleText.some(text => text.includes(timestampLabel(times[3])))).toBe(true);
    expect(visibleText.join(" ")).not.toMatch(/example\.test|secretStack|private\.js/);
    expect([...bubble.walk()].some(node => node.kind === "TextView.html")).toBe(false);
    const glyph = (root: Element) => [...root.walk()].find(node => node.kind === "svg" && String(node.args[0]).includes("rpc-fold-"))!;
    expect(glyph(collapsed.byId("rpc-error-first-error")).args).toEqual(glyph(collapsed.byId("rpc-tool-tool")).args);

    open(collapsed, "rpc-error-first-error");
    const expanded = draw();
    const detail = [...expanded.walk()].find(node => node.kind === "TextView.html" && node.args[0] === "rpc-error-detail-first-error")!;
    const html = String(detail.args[1]);
    for (const time of times) expect(html).toContain(timestampLabel(time));
    expect(html.indexOf(timestampLabel(times[0]))).toBeLessThan(html.indexOf(timestampLabel(times[3])));
    expect(html).toContain("secretStack");
    expect(glyph(expanded.byId("rpc-error-first-error")).args[0]).not.toBe(glyph(collapsed.byId("rpc-error-first-error")).args[0]);
  } finally { close(); }
});

test("GUI bubbles have radius 8 and do not draw turn separators", () => {
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "First request", turn: 1 },
    { id: "first", kind: "assistant", text: "First answer", turn: 1 },
    { id: "next-human", kind: "user", text: "Next request", turn: 2 },
    { id: "next-reply", kind: "assistant", text: "Next answer", turn: 2 },
  ];
  const { view, draw, syncVisible, close } = renderSession("Paper", 520, rows);
  try {
    syncVisible();
    const tree = draw();
    for (const id of ["human", "agent:human", "next-human", "agent:next-human"]) {
      const part = tree.byId(`rpc-turn-part-${id}`);
      expect([...part.walk()].some(node => node.styles.get("rounded")?.[0] === 8 && node.styles.has("bg"))).toBe(true);
    }
    for (const column of [view.chat, view.activity]) for (let i = 0; i < column.rows.length; i++) expect(view.turnGap(column, i)).toBe(0);
  } finally { close(); }
});

test("usage and the GUI stripe default off, including absent settings", () => {
  expect(defaults.showModelUsage).toBe(false);
  expect(defaults.guiTurnStripe).toBe(false);
  const { view, close } = renderSession("Paper", 520, []);
  try {
    const row = { usage: { input: 123, output: 45 } };
    for (const settings of [{}, { showModelUsage: false }]) {
      view.display = settings;
      expect(view.visibleUsage(row)).toBeUndefined();
      expect(view.turnStripeWidth()).toBe(0);
    }
    view.display = { showModelUsage: true };
    expect(view.visibleUsage(row)).toEqual(row.usage);
  } finally { close(); }
});

test.each(["chat", "activity"])("%s releases a pending tail request on the first native user scroll", (lane) => {
  setUserScroll(true);
  const { view, draw, syncVisible, close } = renderSession("Paper", 520);
  try {
    syncVisible();
    const column = view[lane];
    let offset = 800;
    let cancelled = 0;
    let nativePending: number | undefined;
    const requests: number[] = [];
    column.scroll.offset = () => ({ x: 0, y: offset });
    column.scroll.viewport_size = () => ({ width: 800, height: 400 });
    column.scroll.content_size = () => ({ width: 800, height: 1200 });
    column.scroll.scroll_to_offset = (value: number) => { requests.push(value); nativePending = value; };
    column.scroll.cancel_pending_scroll = () => { cancelled++; nativePending = undefined; };
    column.follow = true;
    column.pendingScroll = false;
    view.syncColumnScroll(column);
    view.scrollColumnTo(column, 1250, "follow-end");
    const tree = draw();
    expect(nativePending).toBe(1250);
    const list = [...tree.walk()].find(node => node.kind === "v_virtual_list" && node.args[0] === column.id)!;
    // A wheel consumed inside a nested work window must not move this list.
    tree.byId(`${column.id}-viewport`).fire("on_scroll_wheel", { delta: { y: 1 } });
    expect(column.follow).toBe(true);
    expect(cancelled).toBe(0);
    offset = 799;
    list.fire("on_user_scroll", { x: 0, y: offset });
    expect(cancelled).toBe(1);
    expect(nativePending).toBeUndefined();
    expect(column.scrollbarGestureActive).toBe(true);
    expect(column.pendingScroll).toBe(false);
    expect(column.follow).toBe(false);
    view.syncColumnScroll(column);
    expect(column.follow).toBe(false);
    offset = 800;
    list.fire("on_user_scroll", { x: 0, y: offset });
    expect(column.follow).toBe(true);
    expect(requests).toHaveLength(1);
  } finally { close(); setUserScroll(false); }
});

test.each([
  ["chat", false, false], ["activity", false, false],
  ["chat", true, false], ["activity", true, false],
  ["chat", false, true], ["activity", false, true],
] as const)("%s keeps wheel fallback when host movement=%s, cancellation=%s", (lane, movement, cancellation) => {
  setUserScroll(movement, cancellation);
  const { view, draw, syncVisible, close } = renderSession("Paper", 520);
  try {
    syncVisible();
    const column = view[lane as string];
    let offset = 800;
    column.scroll.offset = () => ({ x: 0, y: offset });
    column.scroll.viewport_size = () => ({ width: 800, height: 400 });
    column.scroll.content_size = () => ({ width: 800, height: 1200 });
    column.follow = true;
    column.pendingScroll = true;
    const tree = draw();
    tree.byId(`${column.id}-viewport`).fire("on_scroll_wheel", { delta: { y: 1 } });
    expect(column.follow).toBe(false);
    expect(column.pendingScroll).toBe(false);
    offset = 740;
    view.syncColumnScroll(column);
    expect(column.follow).toBe(false);
    offset = 800;
    view.syncColumnScroll(column);
    expect(column.follow).toBe(true);
  } finally { close(); setUserScroll(false); }
});

test.each(["chat", "activity"])("%s stops following detected reader movement during streaming and resumes only at the end", (lane) => {
  const { view, syncVisible, close } = renderSession("Paper", 520);
  try {
    syncVisible();
    const column = view[lane];
    let offset = 800, extent = 1200;
    const requests: number[] = [];
    column.scroll.offset = () => ({ x: 0, y: offset });
    column.scroll.viewport_size = () => ({ width: 800, height: 400 });
    column.scroll.content_size = () => ({ width: 800, height: extent });
    column.scroll.scroll_to_offset = (value: number) => requests.push(value);
    column.follow = true;
    column.pendingScroll = false;
    view.syncColumnScroll(column);
    view.scrollColumnTo(column, 1250, "follow-end");
    offset = 700;
    extent = 1250;
    view.syncColumnScroll(column);
    expect(column.follow).toBe(false);
    offset = 847; // Three pixels before the end is not a return to the bottom.
    view.syncColumnScroll(column);
    expect(column.follow).toBe(false);
    offset = 850;
    view.syncColumnScroll(column);
    expect(column.follow).toBe(true);
  } finally { close(); }
});

test.each(["chat", "activity"])("%s keeps following a layout clamp but releases for a single-pixel movement", (lane) => {
  const { view, syncVisible, close } = renderSession("Paper", 520);
  try {
    syncVisible();
    const column = view[lane];
    let offset = 800, extent = 1200;
    column.scroll.offset = () => ({ x: 0, y: offset });
    column.scroll.viewport_size = () => ({ width: 800, height: 400 });
    column.scroll.content_size = () => ({ width: 800, height: extent });
    column.follow = true;
    column.pendingScroll = false;
    view.syncColumnScroll(column);
    extent = 1150;
    offset = 750;
    view.syncColumnScroll(column);
    expect(column.follow).toBe(true);
    offset = 749;
    view.syncColumnScroll(column);
    expect(column.follow).toBe(false);
  } finally { close(); }
});

test.each(["chat", "activity"])("%s keeps following a pixel-snapped layout clamp during live tail re-measure", (lane) => {
  const { view, draw, syncVisible, close } = renderSession("Paper", 520);
  try {
    syncVisible();
    const column = view[lane];
    let offset = 8878.1, extent = 9435.2;
    const height = 557.1;
    column.scroll.offset = () => ({ x: 0, y: offset });
    column.scroll.viewport_size = () => ({ width: 800, height });
    column.scroll.content_size = () => ({ width: 800, height: extent });
    column.follow = true;
    column.pendingScroll = true;
    column.scrollReason = "follow-end";
    column.scrollTarget = 9386;
    column.scrollRequestExtent = 9435.2;
    view.syncColumnScroll(column);
    // Live working-group rows re-measure smaller; the native extent follows
    // with a pixel snap and clamps the offset onto the new end (within 0.1).
    extent = 9385.2;
    offset = 8828.0;
    view.syncColumnScroll(column);
    expect(column.follow).toBe(true);
    const tree = draw();
    expect([...tree.walk()].some(node => node.identifier === `${column.id}-latest`)).toBe(false);
  } finally { close(); }
});

test.each(["chat", "activity"])("%s schedules one tail scroll per laid-out height while following", (lane) => {
  const { view, syncVisible, close } = renderSession("Paper", 520);
  try {
    syncVisible();
    const column = view[lane];
    let offset = 800, extent = 1200;
    const requests: number[] = [];
    const timers: (() => void)[] = [];
    view.historyWindow = { sessionId: "fixture" };
    view.cx.timer.after = (_ms: number, callback: () => void) => timers.push(callback);
    column.scroll.offset = () => ({ x: 0, y: offset });
    column.scroll.viewport_size = () => ({ width: 800, height: 400 });
    column.scroll.content_size = () => ({ width: 800, height: extent });
    column.scroll.scroll_to_offset = (value: number) => requests.push(value);
    column.follow = true;
    column.pendingScroll = false;
    const drainTimers = () => {
      // A timer-driven follow loop would keep scheduling scroll requests without a new layout.
      for (let count = 0; timers.length && count < 20; count++) timers.shift()!();
      expect(timers).toHaveLength(0);
    };
    const layout = () => { view.afterHistoryLayout(column); drainTimers(); };
    layout();
    requests.length = 0;
    extent = 1250;
    layout();
    expect(requests).toHaveLength(1);
    layout();
    expect(requests).toHaveLength(1);
    offset = 700;
    layout();
    expect(column.follow).toBe(false);
    for (const height of [1300, 1350, 1400]) {
      extent = height;
      layout();
      expect(column.follow).toBe(false);
      expect(requests).toHaveLength(1);
    }
    view.followTail(column);
    expect(column.follow).toBe(true);
    expect(requests).toHaveLength(2);
  } finally { close(); }
});

test.each(["chat", "activity"])("%s unchanged clamped layout samples are quiet", (lane) => {
  const rows: HistoryRow[] = [
    ...Array.from({ length: 8 }, (_, i) => ({ id: `reply-${i}`, kind: "assistant" as const, turn: 1, text: `Reply ${i}\nline\nline` })),
    ...Array.from({ length: 30 }, (_, i) => ({ id: `tool-${i}`, kind: "tool" as const, turn: 1, name: "read", status: "completed" as const, args: {} })),
  ];
  const { view, syncVisible, close } = renderSession("Paper", 520, rows);
  try {
    syncVisible();
    const column = view[lane];
    const timers: (() => void)[] = [];
    view.historyWindow = { sessionId: "fixture" };
    view.cx.timer.after = (_ms: number, callback: () => void) => timers.push(callback);
    const viewport = 400;
    const layoutExtent = column.starts.at(-1)!;
    const nativeExtent = Math.max(viewport, layoutExtent - 100);
    expect(layoutExtent).toBeGreaterThan(viewport + 100);
    let offset = Math.max(0, nativeExtent - viewport);
    const requests: number[] = [];
    column.scroll.offset = () => ({ x: 0, y: offset });
    column.scroll.viewport_size = () => ({ width: 800, height: viewport });
    column.scroll.content_size = () => ({ width: 800, height: nativeExtent });
    column.scroll.scroll_to_offset = (value: number) => {
      requests.push(value);
      offset = Math.max(0, Math.min(value, nativeExtent - viewport));
    };
    column.follow = true;
    column.pendingScroll = false;
    const drainTimers = () => {
      for (let count = 0; timers.length && count < 20; count++) timers.shift()!();
      expect(timers).toHaveLength(0);
    };
    const layout = () => { view.afterHistoryLayout(column); drainTimers(); };
    layout();
    layout();
    requests.length = 0;
    const wake = vi.spyOn(view, "wake");
    for (let sample = 0; sample < 5; sample++) layout();
    expect(column.follow).toBe(true);
    expect(requests).toHaveLength(0);
    expect(wake).not.toHaveBeenCalled();
  } finally { close(); }
});

test.each(["chat", "activity"])("%s does not repeat a settled follow request when layout extent changes", (lane) => {
  const rows: HistoryRow[] = [
    ...Array.from({ length: 8 }, (_, i) => ({ id: `reply-${i}`, kind: "assistant" as const, turn: 1, text: `Reply ${i}\nline\nline` })),
    ...Array.from({ length: 30 }, (_, i) => ({ id: `tool-${i}`, kind: "tool" as const, turn: 1, name: "read", status: "completed" as const, args: {} })),
  ];
  const { view, syncVisible, close } = renderSession("Paper", 520, rows);
  try {
    syncVisible();
    const column = view[lane];
    const timers: (() => void)[] = [];
    view.historyWindow = { sessionId: "fixture" };
    view.cx.timer.after = (_ms: number, callback: () => void) => timers.push(callback);
    const viewport = 400;
    const layoutExtent = column.starts.at(-1)!;
    const nativeExtent = Math.max(viewport, layoutExtent - 100);
    expect(layoutExtent).toBeGreaterThan(viewport + 100);
    const offset = Math.max(0, nativeExtent - viewport);
    const requests: number[] = [];
    column.scroll.offset = () => ({ x: 0, y: offset });
    column.scroll.viewport_size = () => ({ width: 800, height: viewport });
    column.scroll.content_size = () => ({ width: 800, height: nativeExtent });
    column.scroll.scroll_to_offset = (value: number) => requests.push(value);
    column.scrollSample = { offset, height: viewport, extent: nativeExtent };
    column.atEnd = true;
    column.pastTop = offset > 0;
    column.follow = true;
    column.followExtent = nativeExtent - 100;
    column.followHeight = viewport;
    column.scrollTarget = layoutExtent;
    column.scrollReason = "follow-end";
    column.scrollRequestExtent = nativeExtent;
    column.pendingScroll = true;
    view.afterHistoryLayout(column);
    for (let count = 0; timers.length && count < 20; count++) timers.shift()!();
    expect(timers).toHaveLength(0);
    expect(column.follow).toBe(true);
    expect(requests).toHaveLength(0);
  } finally { close(); }
});

test.each(["chat", "activity"])("%s streaming updates request the tail directly without a timer-driven loop", (lane) => {
  const { view, syncVisible, close } = renderSession("Paper", 520);
  try {
    syncVisible();
    const column = view[lane];
    const requests: number[] = [];
    const timers: (() => void)[] = [];
    view.cx.timer.after = (_ms: number, callback: () => void) => timers.push(callback);
    const viewport = 400;
    const extent = () => column.starts.at(-1)!;
    let offset = Math.max(0, extent() - viewport);
    column.scroll.offset = () => ({ x: 0, y: offset });
    column.scroll.viewport_size = () => ({ width: 800, height: viewport });
    column.scroll.content_size = () => ({ width: 800, height: extent() });
    column.scroll.scroll_to_offset = (value: number) => {
      requests.push(value);
      offset = Math.max(0, Math.min(value, extent() - viewport));
    };
    column.follow = true;
    column.pendingScroll = false;
    const rows = [
      { id: "human", kind: "user", turn: 1, text: "Start" },
      { id: "reply", kind: "assistant", turn: 1, text: "Streaming", streaming: true },
      { id: "tool", kind: "tool", turn: 1, name: "read", text: "Working" },
    ];
    view.historyWindow = undefined;
    view.updateRows(rows, true, undefined, view.composerState, undefined, view.display, view.historyWindow, undefined);
    for (let count = 0; timers.length && count < 20; count++) timers.shift()!();
    expect(timers).toHaveLength(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toBeCloseTo(extent());
    expect(offset).toBeCloseTo(Math.max(0, extent() - viewport));
  } finally { close(); }
});

test.each(["chat", "activity"])("%s appended live rows leave a scrolled-up reader detached", (lane) => {
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", turn: 1, text: "Start" },
    { id: "tool", kind: "tool", turn: 1, name: "read", status: "completed", args: {} },
  ];
  const { view, close } = renderSession("Paper", 520, rows);
  try {
    const column = view[lane];
    const requests: number[] = [];
    const viewport = 50;
    const extent = () => column.starts.at(-1)!;
    let offset = 0;
    column.scroll.offset = () => ({ x: 0, y: offset });
    column.scroll.viewport_size = () => ({ width: 800, height: viewport });
    column.scroll.content_size = () => ({ width: 800, height: extent() });
    column.scroll.scroll_to_offset = (value: number) => {
      requests.push(value);
      offset = Math.max(0, Math.min(value, extent() - viewport));
    };
    column.follow = false;
    column.pendingScroll = false;
    column.scrollTarget = undefined;
    const held = offset;
    view.historyWindow = undefined;
    view.updateRows([...rows, { id: "appended", kind: "tool", turn: 1, name: "read", text: "Appended" }],
      true, undefined, view.composerState, undefined, view.display, view.historyWindow, undefined);
    expect(extent()).toBeGreaterThan(viewport);
    expect(requests).toHaveLength(0);
    expect(offset).toBe(held);
    expect(column.follow).toBe(false);
  } finally { close(); }
});

test.each(["chat", "activity"])("%s growth while following stays pinned and scrolled-up stays put", (lane) => {
  const { view, close } = renderSession("Paper", 520);
  try {
    const column = view[lane];
    const requests: number[] = [];
    const viewport = 400;
    const extent = () => column.starts.at(-1)!;
    let offset = Math.max(0, extent() - viewport);
    column.scroll.offset = () => ({ x: 0, y: offset });
    column.scroll.viewport_size = () => ({ width: 800, height: viewport });
    column.scroll.content_size = () => ({ width: 800, height: extent() });
    column.scroll.scroll_to_offset = (value: number) => {
      requests.push(value);
      offset = Math.max(0, Math.min(value, extent() - viewport));
    };
    column.follow = true;
    column.pendingScroll = false;
    const row = column.rows.at(-1)!;
    const index = column.index.get(row.id)!;
    view.measure(column, row, column.measured[index] + 120);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.at(-1)).toBeCloseTo(column.starts.at(-1)!);
    expect(column.follow).toBe(true);

    requests.length = 0;
    column.follow = false;
    column.pendingScroll = false;
    column.scrollTarget = undefined;
    offset = Math.max(0, extent() - viewport - 120);
    const held = offset;
    view.measure(column, row, column.measured[index] + 240);
    expect(requests).toHaveLength(0);
    expect(offset).toBe(held);
    expect(column.follow).toBe(false);
  } finally { close(); }
});

test.each([false, true])("feed fades follow each column's jump control without changing layout (queued: %s)", (queued) => {
  const { view, draw, syncVisible, close } = renderSession("Paper", 520);
  try {
    if (queued) {
      view.updateRows([
        { id: "human", kind: "user", turn: 1, text: "Start work" },
        { id: "tool", kind: "tool", turn: 1, name: "read", text: "Working" },
        { id: "pending", kind: "user", text: "Queued message", pendingSend: { mode: "steer", state: "queued" } },
      ], true, undefined, view.composerState, undefined, view.display, view.historyWindow, undefined);
    }
    view.composerMissing = true;
    syncVisible();
    for (const column of [view.chat, view.activity]) {
      column.follow = false;
      column.pendingScroll = false;
      column.scroll.offset = () => ({ x: 0, y: 1200 });
      column.scroll.viewport_size = () => ({ width: 800, height: viewHeight });
      column.scroll.content_size = () => ({ width: 800, height: 2400 });
    }
    const directPaints = (node: Element) => node.nodes.filter(child => child instanceof Element && child.kind === "paint_path");
    const layout = (tree: Element) => ["rpc-preview-history", "rpc-preview-activity"].map(id => {
      const viewport = tree.byId(`${id}-viewport`);
      const list = [...viewport.walk()].find(node => node.kind === "v_virtual_list")!;
      return { viewport: [...viewport.styles], list: [...list.styles] };
    });
    const atEnd = draw();
    const area = atEnd.byId("rpc-history-area");
    expect(directPaints(area)).toHaveLength(0);
    for (const column of [view.chat, view.activity]) {
      expect(directPaints(atEnd.byId(`${column.id}-viewport`))).toHaveLength(0);
      expect([...atEnd.walk()].some(node => node.identifier === `${column.id}-latest`)).toBe(false);
    }
    if (queued) expect(atEnd.byId("rpc-turn-part-pending")).toBeDefined();
    const endLayout = layout(atEnd);

    for (const column of [view.chat, view.activity]) {
      column.follow = false;
      column.pendingScroll = false;
      column.scroll.offset = () => ({ x: 0, y: 500 });
      const scrolled = draw();
      expect([...scrolled.walk()].some(node => node.identifier === `${column.id}-latest`)).toBe(true);
      expect(directPaints(scrolled.byId("rpc-history-area"))).toHaveLength(1);
      expect(directPaints(scrolled.byId(`${column.id}-viewport`))).toHaveLength(1);
      expect(layout(scrolled)).toEqual(endLayout);
      column.scroll.offset = () => ({ x: 0, y: 1200 });
    }
  } finally { close(); }
});

test.each([[640, 72], [640, 152], [360, 152]])("Chat history viewport ends above the composer at width %s and height %s", (width, height) => {
  const { view, draw, syncVisible, close } = renderSession("Paper", 520, savedRows(), false, width);
  try {
    view.composer = { render: () => new Element("test-composer"),
      input: { value: () => "" }, syncRpcDraft() {}, closeRpc() {} };
    const area = draw().byId("rpc-history-area");
    const composer = [...area.walk()].find(node => node.handlers.has("on_size_change") &&
      node.nodes.some(child => child instanceof Element && child.kind === "test-composer"))!;
    composer.fire("on_size_change", { height: height * view.type.zoom });
    syncVisible();
    const tree = draw();
    const list = [...tree.byId("rpc-preview-history-viewport").walk()].find(node => node.kind === "v_virtual_list")!;
    const bottom = Number(list.styles.get("h")?.[0]);
    expect(bottom).toBeLessThan(viewHeight - height);
  } finally { close(); }
});

test("Jump to latest stays above a multi-line composer", () => {
  const { view, draw, syncVisible, close } = renderSession("Paper", 520);
  try {
    view.composer = { render: () => new Element("test-composer"),
      input: { value: () => "" }, syncRpcDraft() {}, closeRpc() {} };
    const area = draw().byId("rpc-history-area");
    const composer = [...area.walk()].find(node => node.handlers.has("on_size_change") &&
      node.nodes.some(child => child instanceof Element && child.kind === "test-composer"))!;
    const height = 152;
    composer.fire("on_size_change", { height: height * view.type.zoom });
    syncVisible();
    view.chat.follow = false;
    view.chat.pendingScroll = false;
    view.chat.scroll.offset = () => ({ x: 0, y: 500 });
    view.chat.scroll.viewport_size = () => ({ width: 640, height: viewHeight - height });
    view.chat.scroll.content_size = () => ({ width: 640, height: 2400 });
    const scrolled = draw().byId("rpc-history-area");
    const jump = scrolled.nodes.find((node): node is Element => node instanceof Element &&
      [...node.walk()].some(child => child.identifier === "rpc-preview-history-latest"));
    expect(jump).toBeDefined();
    expect(Number(jump!.styles.get("bottom")?.[0])).toBeGreaterThan(height);
  } finally { close(); }
});

test("composer fade is confined to the bottom edge of the Chat viewport", () => {
  const { view, draw, syncVisible, close } = renderSession("Paper", 520);
  try {
    view.composer = { render: () => new Element("test-composer"),
      input: { value: () => "" }, syncRpcDraft() {}, closeRpc() {} };
    const area = draw().byId("rpc-history-area");
    const composer = [...area.walk()].find(node => node.handlers.has("on_size_change") &&
      node.nodes.some(child => child instanceof Element && child.kind === "test-composer"))!;
    const height = 152;
    composer.fire("on_size_change", { height: height * view.type.zoom });
    syncVisible();
    const rendered = draw().byId("rpc-history-area");
    const overlayGradients = rendered.nodes.filter((node): node is Element => node instanceof Element && node.styles.has("absolute"))
      .flatMap(node => [...node.walk()].filter(child => child.kind === "paint_path" &&
        child.args[0] && typeof child.args[0] === "object" && "linear_gradient" in child.args[0]));
    expect(overlayGradients).toHaveLength(1);
    const fade = overlayGradients[0];
    const bottom = Number(fade.styles.get("bottom")?.[0]);
    const fadeHeight = Number(fade.styles.get("h")?.[0]);
    expect(bottom).toBe(viewHeight - view.viewportHeight(view.chat));
    expect(bottom).toBeGreaterThan(height);
    expect(fadeHeight).toBeGreaterThan(0);
    expect(fadeHeight).toBeLessThanOrEqual(view.viewportHeight(view.chat));
  } finally { close(); }
});

test.each(["Paper", "Ink"] as const)("the floating composer clears the last reply and keeps its fade in %s", (theme) => {
  const rows: HistoryRow[] = [
    { id: "human", kind: "user", text: "Question", turn: 1 },
    { id: "reply", kind: "assistant", text: "Answer", turn: 1, streaming: true },
  ];
  const { view, draw, syncVisible, close } = renderSession(theme, 520, rows);
  try {
    // Native layout is outside this recorder: drive the actual size callback with
    // measured single- and multiline editor heights, as the host would.
    view.composer = { render: () => new Element("test-composer"),
      input: { value: () => "" }, syncRpcDraft() {}, closeRpc() {} };
    const measureComposer = (height: number) => {
      const area = draw().byId("rpc-history-area");
      const wrapper = [...area.walk()].find(node => node.handlers.has("on_size_change") &&
        node.nodes.some(child => child instanceof Element && child.kind === "test-composer"))!;
      expect(wrapper).toBeDefined();
      wrapper.fire("on_size_change", { height: height * view.type.zoom });
    };
    const inspect = () => {
      syncVisible();
      const tree = draw();
      const area = tree.byId("rpc-history-area");
      const fades = area.nodes.filter((node): node is Element => node instanceof Element && node.kind === "paint_path");
      expect(fades).toHaveLength(1);
      const fade = fades[0];
      expect(fade.args[0] && typeof fade.args[0] === "object" && "linear_gradient" in fade.args[0]).toBe(true);
      const index = view.chat.rows.length - 1;
      const last = view.chat.rows[index];
      const paint = tree.byId(`rpc-turn-part-${last.id}`);
      const topInset = index === 0 ? Number((paint as Element).styles.get("pt")?.[0] ?? 0) : 0;
      // The turn plate includes bottom padding outside the message itself.
      const bottomInset = view.turnBlockPadding(view.chat, index).bottom;
      const trailing = view.chat.sizes[index] - topInset - Number(paint.styles.get("h")?.[0]) + bottomInset;
      const fadeHeight = Number(fade.styles.get("h")?.[0]);
      expect(trailing).toBeGreaterThanOrEqual(fadeHeight);
      expect(Number(fade.styles.get("bottom")?.[0])).toBe(viewHeight - view.viewportHeight(view.chat));
      return { clearance: trailing, fadeHeight };
    };
    measureComposer(72);
    const streaming = inspect();
    view.updateRows(rows.map(row => row.id === "reply" ? { ...row, streaming: false } : row),
      true, undefined, view.composerState, undefined, view.display, view.historyWindow, undefined);
    const settled = inspect();
    expect(settled.clearance).toBe(streaming.clearance);
    measureComposer(152);
    const multiline = inspect();
    expect(multiline).toEqual(settled);
  } finally { close(); }
});
test("queued preview layout settles while the image loads and becomes ready", () => {
  const { view, draw, close } = renderSession("Paper", 520, []);
  try {
    let state: "loading" | "ready" = "loading";
    view.composer = { preview: () => state === "ready" ? { state, rel: "fixture.png" } : { state },
      input: { value: () => "" }, syncRpcDraft() {}, render() {}, closeRpc() {} };
    const pending = { id: "pending-preview", kind: "user", text: "Queued", pendingSend: { mode: "steer", state: "queued" } };
    const row = { ...pending, queuedPreviews: [{ name: "fixture.png", source: "/fixture.png" }] };
    view.updateRows([row], true, undefined, view.composerState, undefined, view.display, view.historyWindow, undefined);
    const column = view.chat;
    const geometry = view.estimateGeometry(column);
    const baseline = view.estimate(pending, column, geometry);
    const index = column.index.get(row.id);
    const wake = vi.spyOn(view, "wake");
    const currentRow = column.rows[index];
    const passes: number[] = [];
    const heights: { estimated: number; painted: number }[] = [];
    for (state of ["loading", "ready"] as const) {
      const tree = draw();
      const nodes = [...tree.byId("rpc-turn-part-pending-preview").walk()];
      const bubble = nodes.find(node => node.styles.has("gap") && [...node.walk()].some(child => child.styles.get("tooltip")?.[0] === "fixture.png"))!;
      const preview = nodes.filter(node => node.styles.has("h") && [...node.walk()].some(child => child.styles.get("tooltip")?.[0] === "fixture.png")).at(-1)!;
      expect(preview).toBeDefined();
      const gap = Number(bubble.styles.get("gap")?.[0]);
      const paintedHeight = Number(preview.styles.get("h")?.[0]);
      const estimatedHeight = view.estimate(row, column, geometry) - baseline;
      heights.push({ estimated: estimatedHeight, painted: paintedHeight + gap });
      const calls = wake.mock.calls.length;
      for (let frame = 0; frame < 20; frame++) {
        draw();
        view.measure(column, currentRow, baseline + paintedHeight + gap);
      }
      passes.push(wake.mock.calls.length - calls);
    }
    expect(passes.every(count => count <= 1)).toBe(true);
    for (const height of heights) expect(height.estimated).toBe(height.painted);
  } finally { close(); }
});
test("a failed row paint is isolated and reported once while other rows render", () => {
  const { view, draw, diagnostics, close } = renderSession("Paper", 520, []);
  try {
    diagnostics.length = 0; // Ignore the relay-ready lifecycle diagnostic.
    const queued = { id: "bad-row", kind: "user", text: "Queued", pendingSend: { mode: "steer", state: "queued" },
      queuedPreviews: [{ name: "fixture.png", source: "/fixture.png" }] };
    view.composer = { preview: () => ({ state: "loading" }), input: { value: () => "" },
      syncRpcDraft() {}, render() {}, closeRpc() {} };
    view.updateRows([queued, { id: "good-row", kind: "user", text: "Still visible" }], true,
      undefined, view.composerState, undefined, view.display, view.historyWindow, undefined);
    view.composer.preview = () => { throw new Error("fixture preview failure"); };
    for (let frame = 0; frame < 5; frame++) expect(draw().byId("rpc-turn-part-good-row")).toBeDefined();
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ op: "diagnostic", context: "row-paint", rowId: "bad-row" });
    expect(JSON.stringify(diagnostics)).toContain("fixture preview failure");
  } finally { close(); }
});

test.each([undefined, "steer"])("sending a prompt (%s) immediately returns paused Chat to the latest message", async (streamingBehavior) => {
  const { view, syncVisible, close } = renderSession("Paper", 520);
  try {
    syncVisible();
    const chat = view.chat;
    const viewport = 400;
    const extent = () => chat.starts.at(-1)!;
    const tail = () => Math.max(0, extent() - viewport);
    let offset = Math.max(0, tail() - 240);
    chat.follow = false;
    chat.pendingScroll = false;
    chat.scroll.offset = () => ({ x: 0, y: offset });
    chat.scroll.viewport_size = () => ({ width: 800, height: viewport });
    chat.scroll.content_size = () => ({ width: 800, height: extent() });
    const requests: number[] = [];
    chat.scroll.scroll_to_offset = (value: number) => {
      requests.push(value);
      offset = Math.max(0, Math.min(value, extent() - viewport));
    };
    let resolve!: (value: object) => void;
    vi.spyOn(view.client, "request").mockImplementation(() => new Promise(done => { resolve = done; }));
    const sending = view.requestComposer("prompt", { message: "fixture message", streamingBehavior });
    expect(chat.follow).toBe(true);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.at(-1)).toBeCloseTo(extent());
    expect(offset).toBeCloseTo(tail());
    expect(offset).toBeGreaterThan(0);
    view.syncColumnScroll(chat);
    expect(chat.follow).toBe(true);
    expect(chat.pendingScroll).toBe(false);
    resolve({});
    await sending;
  } finally { close(); }
});

test("a failed send is reported without clearing the draft", async () => {
  const { view, diagnostics, close } = renderSession("Paper", 520, []);
  try {
    diagnostics.length = 0; // Ignore the relay-ready lifecycle diagnostic.
    const draft = "private fixture draft";
    const setValue = vi.fn();
    view.composer = { rpcDraftRevision: 1, input: { value: () => draft, set_value: setValue }, closeRpc() {} };
    view.chat.follow = false;
    vi.spyOn(view.client, "request").mockRejectedValue(new Error("fixture send failure"));
    await expect(view.requestComposer("prompt", { message: draft })).rejects.toThrow("fixture send failure");
    expect(view.chat.follow).toBe(true);
    expect(setValue).not.toHaveBeenCalled();
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ op: "diagnostic", context: "send" });
    expect(JSON.stringify(diagnostics)).not.toContain(draft);
  } finally { close(); }
});

test("a synchronous composer send failure leaves the draft and reports the error", () => {
  const { view, diagnostics, close } = renderSession("Paper", 520, []);
  try {
    diagnostics.length = 0; // Ignore the relay-ready lifecycle diagnostic.
    const composer = { busySend: true, rpcSendError: "", draft: "private fixture draft",
      sendRpc() { throw new Error("fixture synchronous send failure"); } };
    const notify = vi.fn();
    view.guardComposerSend(composer, { notify });
    expect(() => composer.sendRpc()).not.toThrow();
    expect(composer.draft).toBe("private fixture draft");
    expect(composer.rpcSendError).not.toBe("");
    expect(notify).toHaveBeenCalledOnce();
    expect(diagnostics[0]).toMatchObject({ op: "diagnostic", context: "send" });
    expect(JSON.stringify(diagnostics)).not.toContain(composer.draft);
  } finally { close(); }
});
test("plain queued rows settle after measurement", () => {
  const { view, draw, close } = renderSession("Paper", 520, []);
  try {
    view.updateRows([{ id: "pending", kind: "user", text: "Queued", pendingSend: { mode: "steer", state: "queued" } }],
      true, undefined, view.composerState, undefined, view.display, view.historyWindow, undefined);
    const column = view.chat;
    const index = column.index.get("pending");
    const row = column.rows[index];
    const wake = vi.spyOn(view, "wake");
    for (let frame = 0; frame < 20; frame++) { draw(); view.measure(column, row, 80); }
    expect(wake.mock.calls.length).toBeLessThanOrEqual(1);
  } finally { close(); }
});
test("places a mid-turn delivery time above its user bubble", () => {
  const time = new Date(2026, 11, 8, 12, 34, 5).getTime();
  const rows: (HistoryRow & { receiptClock?: string })[] = [
    { id: "normal", kind: "user", text: "Start", timestamp: time, turn: 1 },
    { id: "steer", kind: "user", text: "Change direction", timestamp: time, turn: 1,
      sendReceipt: { mode: "steer", at: time }, receiptClock: "12:34:05" },
  ];
  const { draw, syncVisible, close } = renderSession("Paper", 520, rows);
  try {
    syncVisible();
    const tree = draw();
    const normal = [...tree.byId("rpc-turn-part-normal").walk()];
    const steer = [...tree.byId("rpc-turn-part-steer").walk()];
    const normalClock = normal.findIndex(node => node.identifier === "rpc-clock-normal");
    const steerClock = steer.findIndex(node => node.identifier === "rpc-clock-steer");
    const normalBody = normal.findIndex(node => node.kind === "TextView.html" && node.args[0] === "rpc-normal");
    const steerBody = steer.findIndex(node => node.kind === "TextView.html" && node.args[0] === "rpc-steer");
    const status = steer.find(node => node.identifier === "rpc-send-meta-steer");
    expect(normalClock).toBeGreaterThanOrEqual(0);
    expect(normalBody).toBeGreaterThan(normalClock);
    expect(normal.some(node => node.identifier === "rpc-send-meta-normal")).toBe(false);
    expect(steerClock).toBeGreaterThanOrEqual(0);
    expect(steerBody).toBeGreaterThan(steerClock);
    expect(status).toBeDefined();
    expect(steer.indexOf(status!)).toBeGreaterThan(steerBody);
    const statusNodes = [...status!.walk()];
    expect(statusNodes.some(node => node.kind === "svg" && String(node.args[0]).includes("check"))).toBe(true);
    expect(statusNodes.flatMap(node => node.nodes.filter((child): child is string => typeof child === "string")).join(" ")).not.toContain("12:34:05");
  } finally { close(); }
});
test("agent deliveries appear in work and Activity while user sends stay in Chat", () => {
  const fixture = renderSession("Paper", 520, []);
  try {
    const { view } = fixture;
    const envelope = '<hc from="t3nh">A progress update</hc>';
    const user = { id: "human", kind: "user", turn: 1, text: "Start work" };
    const before = { id: "before", kind: "tool", turn: 1, name: "read", text: "before" };
    const queuedAgent = { id: "agent-pending", kind: "user", text: envelope, pendingSend: { mode: "steer", state: "queued" } };
    const followUp = { id: "follow-pending", kind: "user", text: "My follow-up", pendingSend: { mode: "followUp", state: "queued" } };
    const publish = (rows: object[]) => view.updateRows(rows, true, undefined, view.composerState, undefined, view.display, view.historyWindow, undefined);
    const ids = (column: { rows: { id: string }[] }) => column.rows.map(row => row.id);

    publish([user, before, queuedAgent, followUp]);
    expect(ids(view.chat)).toContain("follow-pending");
    expect(ids(view.chat)).not.toContain("agent-pending");
    expect(ids(view.activity)).not.toContain("agent-pending");

    const deliveredAgent = { id: "agent", kind: "user", turn: 2, text: envelope };
    const after = { id: "after", kind: "tool", turn: 2, name: "read", text: "after" };
    const steer = { id: "steer", kind: "user", turn: 2, text: "My steer", sendReceipt: { mode: "steer", at: 100 } };
    publish([user, before, deliveredAgent, after, steer, followUp]);
    expect(ids(view.chat)).toEqual(["human", "agent:human", "steer", "agent:steer", "follow-pending"]);
    expect(view.chat.rows.find((row: { id: string }) => row.id === "agent:human").chatParts[0].members.map((row: { id: string }) => row.id)).toEqual(["before", "agent", "after"]);
    expect(ids(view.activity)).toEqual(["before", "agent", "after"]);
    expect(view.activity.rows.find((row: { id: string }) => row.id === "agent")).toMatchObject({ kind: "delivery", delivery: { body: "A progress update" } });
  } finally { fixture.close(); }
});
test("split history keeps even spacing across turns and a short, matched tail", () => {
  const fixture = renderSession("Paper", 520, []);
  try {
    const { view } = fixture;
    for (const column of [view.chat, view.activity]) {
      const kind = column === view.chat ? "assistant" : "reasoning";
      view.updateColumn(column, [1, 1, 2, 2, 3].map((turn, index) => ({
        id: `${kind}-${index}`, kind, turn, text: "A line of history",
      })));
    }
    const extra = (column: typeof view.chat, index: number) => column.sizes[index] - column.measured[index];
    for (const column of [view.chat, view.activity]) {
      // Compare interior rows: one joins a turn, the other crosses a turn boundary.
      expect(extra(column, 1)).toBe(extra(column, 2));
      expect(extra(column, 2)).toBe(extra(column, 3));
      const tail = extra(column, column.rows.length - 1);
      expect(tail).toBeGreaterThan(0);
      expect(tail).toBeLessThanOrEqual(Math.ceil(view.bodyRole(view.chat).lineHeightDip));
    }
    expect(extra(view.chat, 4)).toBe(extra(view.activity, 4));
  } finally { fixture.close(); }
});

beforeEach(() => {
  vi.stubEnv("TZ", "UTC");
  vi.stubGlobal("window", windowHost);
});

afterEach(() => {
  setHostTypography();
  setNativeSummaryFit(false);
  setTextViewTypography(true);
  setRpcMountHost();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function mountFixture() {
  setHostTheme(themes.Paper, 520);
  const links = [brokerFor([]), brokerFor([])];
  let link = 0;
  const view = new RpcPreviewView(viewContext(), () => links[link++]!.stream, { get: () => undefined }, () => true);
  // App supplies the composer bundle separately from this renderer. Presence
  // models a mounted composer; the relay and renderer here are real.
  view.composer = { input: { value: () => "" }, syncRpcDraft() {}, render() {}, closeRpc() {} };
  const paint = (): Element => {
    const tree = view.render();
    view.reportMountedConnection(); // Same ordering as Stereo's mounted pane render.
    return tree;
  };
  return {
    paint,
    measure: (width: number, height: number) => paint().byId("rpc-history-area").fire("on_size_change", { width, height }),
    publish: (index = 0) => links[index]!.publish(),
    lose: () => links[0]!.lose(),
    reconnect: () => view.connect(),
    close: () => { view.close(); links.forEach(broker => broker.close()); },
  };
}

test("history area appears after the first history snapshot", () => {
  setHostTheme(themes.Paper, 520);
  const broker = brokerFor([]);
  const view = new RpcPreviewView(viewContext(), () => broker.stream, { get: () => undefined }, () => true);
  try {
    expect([...view.render().walk()].some((node: Element) => node.identifier === "rpc-history-area")).toBe(false);
    broker.publish();
    expect(view.render().byId("rpc-history-area")).toBeDefined();
  } finally { view.close(); broker.close(); }
});

test("renders startup and saved messages together in Chat", async () => {
  const fixture = renderSession("Paper", 520, savedRows(), true);
  try {
    await finishFixtureLanding(fixture.view);
    const tree = fixture.draw();
    expect(tree.byId("rpc-startup-hide")).toBeDefined();
    expect([...tree.walk()].some(node => node.kind === "TextView.markdown")).toBe(true);
  } finally { fixture.close(); }
});
test("reports one mount proof per live snapshot and revokes it on disconnect", () => {
  setRpcMountHost({ version: 3 });
  const fixture = mountFixture();
  const ready = (connected: boolean) => ({ name: "pane.view_result", args: { outcome: "ready", connected } });
  try {
    fixture.paint();
    fixture.publish();
    fixture.measure(640, 0);
    fixture.paint();
    expect(rpcMountCommands).toEqual([]);

    fixture.measure(640, 400);
    fixture.paint();
    fixture.paint();
    expect(rpcMountCommands).toEqual([ready(true)]);

    fixture.lose();
    fixture.paint();
    expect(rpcMountCommands).toEqual([ready(true), ready(false)]);

    fixture.reconnect();
    fixture.publish(0); // A late snapshot from the previous relay is not current.
    fixture.paint();
    expect(rpcMountCommands).toEqual([ready(true), ready(false)]);
    fixture.publish(1);
    expect(rpcMountCommands).toEqual([ready(true), ready(false)]);
    fixture.paint();
    fixture.paint();
    expect(rpcMountCommands).toEqual([ready(true), ready(false), ready(true)]);
  } finally { fixture.close(); }
});

test.each([{}, { version: 3, checking: true }])("is silent on an older or checking host (%j)", options => {
  setRpcMountHost(options);
  const fixture = mountFixture();
  try {
    fixture.paint();
    fixture.publish();
    fixture.measure(640, 400);
    fixture.paint();
    fixture.lose();
    expect(rpcMountCommands).toEqual([]);
  } finally { fixture.close(); }
});

test("hands complete Activity hints to a native fitting host without measuring them in script", () => {
  setNativeSummaryFit(true);
  const { rows, draw, syncVisible, close } = renderSession("Paper", 520);
  try {
    syncVisible();
    const nodes = [...draw().walk()];
    const labels = nodes.filter(node => node.styles.has("text_ellipsis_fit"));
    const hints = rows.flatMap(row => row.kind === "tool" ? [toolCallHeader(row).hint] : []);
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      expect(label.nodes).toEqual([expect.any(String)]);
      expect(hints).toContain(label.nodes[0]);
      expect(label.styles.get("text_ellipsis_fit")).toEqual([2 / defaultTypography.zoom]);
      expect(label.handlers.has("on_size_change")).toBe(false);
    }
    expect(nodes.some(node => String(node.identifier).startsWith("rpc-summary-"))).toBe(false);
  } finally {
    close();
  }
});

test("retains overlapping descriptions across scrolling and invalidates each hovered or opened row", () => {
  const { rows, draw, syncVisible, close } = renderSession("Paper", 520);
  const keys = (tree: Element, lane: string, start: number, end: number) => {
    const list = [...tree.walk()].find(node => node.kind === "v_virtual_list" && node.args[0] === lane)!;
    return list.fire("item_cache", start, end) as string[];
  };
  const paint = (tree: Element, id: string) => tree.byId(`rpc-tool-${id}`);
  const changed = (a: string[], b: string[]) => a.flatMap((key, index) => key === b[index] ? [] : [index]);
  const activityKeys = (tree: Element) => keys(tree, "rpc-preview-activity", 0, 9);
  try {
    syncVisible();
    const tools = rows.filter(row => row.kind === "tool");
    const first = tools.find(row => tools.some(other => other.turn === row.turn && other.id !== row.id))!;
    const second = tools.find(row => row.id !== first.id && row.turn === first.turn)!;
    const initial = draw();
    const resting = activityKeys(initial);
    expect(keys(draw(), "rpc-preview-activity", 2, 8)).toEqual(resting.slice(2, 8));

    paint(initial, first.id).fire("on_hover", true);
    const hovered = draw();
    const firstHover = activityKeys(hovered);
    paint(hovered, second.id).fire("on_hover", true);
    const secondHover = activityKeys(draw());
    expect(changed(firstHover, secondHover)).toHaveLength(2);
    paint(draw(), second.id).fire("on_hover", false);
    paint(draw(), first.id).fire("on_hover", true);
    expect(activityKeys(draw())).toEqual(firstHover);

    const chat = keys(draw(), "rpc-preview-history", 0, 2);
    open(draw(), `rpc-tool-${first.id}`);
    expect(activityKeys(draw())).not.toEqual(firstHover);
    expect(keys(draw(), "rpc-preview-history", 0, 2)).toEqual(chat);
    setHostTheme(themes.Ink, 520);
    expect(changed(resting, activityKeys(draw()))).toHaveLength(9);
  } finally { close(); }
});

test("the History toggle uses the arrow when open and the clock when collapsed", () => {
  const labels = JSON.parse(readFileSync(new URL("./fixtures/history-labels.json", import.meta.url), "utf8")).guiV2;
  const { draw, close } = renderSession("Paper", 520);
  const checkToggle = (tree: Element, label: string, icon: string) => {
    const toggle = tree.byId("rpc-activity-toggle");
    expect(toggle.styles.get("accessibility_label")).toEqual([label]);
    expect(toggle.styles.get("tooltip")).toEqual([label]);
    const icons = [...toggle.walk()].filter(node => node.kind === "svg");
    expect(icons).toHaveLength(1);
    expect(icons[0].args).toEqual([`mods/stereo-view/icons/${icon}.svg`]);
    expect(icons[0].styles.get("size")).toEqual([14]);
  };
  try {
    const open = draw();
    checkToggle(open, labels.open, "rpc-activity-hide");
    expect(open.byId("rpc-preview-activity-viewport").styles.get("accessibility_label")).toEqual([labels.viewport]);
    expect(open.byId("rpc-history-divider").styles.get("accessibility_label")).toEqual([labels.divider]);
    open.byId("rpc-activity-toggle").fire("on_click", {}, { stop_propagation() {} });
    const collapsed = draw();
    checkToggle(collapsed, labels.closed, "history");
    collapsed.byId("rpc-activity-toggle").fire("on_click", {}, { stop_propagation() {} });
    checkToggle(draw(), labels.open, "rpc-activity-hide");
  } finally { close(); }
});

test("keeps Chat content symmetrically clear of the History toggle", () => {
  const rows: HistoryRow[] = [{ id: "human", kind: "user", text: "A long message ".repeat(100), turn: 1 }];
  const { draw, view, syncVisible, close } = renderSession("Paper", 520, rows);
  const pathTo = (root: Element, id: string): Element[] | undefined => {
    if (root.identifier === id || (root.kind.startsWith("TextView.") && root.args[0] === id)) return [root];
    for (const child of root.nodes) {
      if (!(child instanceof Element)) continue;
      const path = pathTo(child, id);
      if (path) return [root, ...path];
    }
  };
  const numberStyle = (node: Element, name: string) => {
    const value = node.styles.get(name)?.[0];
    expect(typeof value, `${name} on ${node.identifier ?? node.kind}`).toBe("number");
    return value as number;
  };
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  let frame = () => {};
  view.cx.timer.after = (_delay: number, callback: () => void) => { frame = callback; };
  try {
    for (const open of [true, false]) {
      syncVisible();
      const tree = draw();
      const split = view.splitLayout();
      expect(split.open).toBe(open);
      const togglePath = pathTo(tree, "rpc-activity-toggle")!;
      const toggle = togglePath.at(-1)!;
      const toggleBox = togglePath.at(-2)!;
      const toggleWidth = numberStyle(toggle, "size");
      expect(numberStyle(toggleBox, "size")).toBe(toggleWidth);
      const rowPath = pathTo(tree, "rpc-turn-part-human")!;
      const outer = rowPath.at(-3)!;
      const paint = rowPath.at(-1)!;
      const inner = paint.nodes.find((node): node is Element => node instanceof Element && node.styles.has("pl") && node.styles.has("pr"))!;
      const left = numberStyle(outer, "pl") + numberStyle(inner, "pl");
      const right = numberStyle(outer, "pr") + numberStyle(inner, "pr");
      expect(left).toBe(right);
      // Message content stays clear of the logical track.
      expect(right).toBeGreaterThanOrEqual(24);

      const viewportPath = pathTo(tree, "rpc-preview-history-viewport")!;
      const chatColumn = [...viewportPath].reverse().find(node => typeof node.styles.get("w")?.[0] === "number")!;
      const contentWidth = numberStyle(chatColumn, "w");
      const messagePath = pathTo(tree, "rpc-human")!;
      const bubble = [...messagePath].reverse().find(node => node.styles.has("max_w"))!;
      const available = contentWidth - numberStyle(outer, "pl") - numberStyle(outer, "pr");
      const column = Math.min(available, Math.max(600, available * 0.8));
      expect(numberStyle(bubble, "max_w")).toBeCloseTo((column - numberStyle(inner, "pl") - numberStyle(inner, "pr")) * 0.8);
      const toggleLeft = numberStyle(toggleBox, "left");
      // The control has space on both sides and does not cover the Chat scrollbar.
      expect(toggleLeft).toBeGreaterThan(contentWidth);
      expect(toggleLeft + toggleWidth).toBeLessThan(split.chatWidth);
      if (open) {
        toggle.fire("on_click", {}, { stop_propagation() {} });
        now += 320;
        frame();
      }
    }
  } finally { clock.mockRestore(); close(); }
});

test("pending questions do not restore the removed dock or toggle", () => {
  const { draw, view, close } = renderSession("Paper", 520, [{ id: "human", kind: "user", text: "Hello", turn: 1 }]);
  try {
    view.asks.receive({ v: 1, at: 5000, type: "ask.state", connected: true });
    view.asks.receive({ v: 1, at: 5000, type: "ask.snapshot", epoch: "e1", seq: 0, session: "s1", aside: false,
      flows: [{ flowId: "f1", toolCallId: "call-1", createdAt: 1000, revision: 1,
        questions: [{ id: "q1", label: "Question", prompt: "Choose", type: "single", options: [{ value: "yes", label: "Yes" }] }] }] });
    view.syncDock();
    const nodes = [...draw().walk()];
    expect(nodes.some(node => node.identifier === "rpc-questions-toggle")).toBe(false);
    expect(nodes.some(node => node.identifier === "rpc-ask-form")).toBe(false);
  } finally { close(); }
});

const appearance = [
  { theme: "Paper", width: 520 }, { theme: "Paper", width: 280 },
  { theme: "Ink", width: 520 }, { theme: "Ink", width: 280 },
] as const;

describe.each(appearance)("GUI v2 $theme at $width DIP Activity", ({ theme, width }) => {
  test("places extension notices only in Chat with a severity label and a keyboard Copy control", () => {
    const rows: HistoryRow[] = NOTICE_SAMPLES.map(([severity, text], index) => ({
      id: `notify:fixture-${index}`, kind: "extension-notice", lane: "chat", severity, text, timestamp: 345_000, turn: 1,
    }));
    const { draw, syncVisible, close } = renderSession(theme, width, rows);
    const expectNotices = (tree: Element) => {
      for (const index of [0, 1]) expect(tree.byId(`rpc-extension-notice-notify:fixture-${index}`)).toBeDefined();
      expect(tree.byId("rpc-error-notify:fixture-2").styles.get("accessibility_label")).toEqual(["Expand error details"]);
      expect(tree.byId("rpc-copy-notify:fixture-2").styles.get("accessibility_label")).toEqual(["Copy notice"]);
    };
    try {
      syncVisible();
      const split = draw();
      expectNotices(split);
      const noticeText = (tree: Element) => [...tree.walk()].find(el => el.kind === "TextView.html" && el.args[0] === "rpc-notice-text-notify:fixture-1")!;
      expect(noticeText(split).styles.get("typography")?.[0]).toMatchObject({ body: defaultTypography.roles["chrome.tab"] });
      const body = { ...defaultTypography.roles["chrome.tab"], family: "Test Serif", sizeDip: 19, lineHeightDip: 29.45 };
      setHostTypography({ ...defaultTypography, revision: defaultTypography.revision + 1,
        roles: { ...defaultTypography.roles, "chrome.tab": body } });
      expect(noticeText(draw()).styles.get("typography")?.[0]).toMatchObject({ body });
      expect(split.byId("rpc-extension-notice-notify:fixture-1").styles.get("accessibility_label")).toEqual(["Warning: " + NOTICE_SAMPLES[1][1]]);
      expect(split.byId("rpc-copy-notify:fixture-1").styles.get("tab_stop")).toEqual([true]);
      expect(split.byId("rpc-copy-notify:fixture-1").styles.get("accessibility_label")).toEqual(["Copy notice"]);
      expect(split.byId("rpc-copy-notify:fixture-1").styles.has("tooltip")).toBe(false);
      expect(split.byId("rpc-copy-notify:fixture-1").styles.has("focus_visible")).toBe(true);
      split.byId("rpc-activity-toggle").fire("on_click", {}, { stop_propagation() {} });
      expect(draw().byId("rpc-activity-toggle").styles.get("accessibility_label")).toEqual(["Show History"]);
      expect(draw().byId("rpc-copy-notify:fixture-1").styles.get("accessibility_label")).toEqual(["Copy notice"]);
      expect(draw().byId("rpc-copy-notify:fixture-1").styles.has("tooltip")).toBe(false);
      expectNotices(draw());
    } finally { close(); }
  });

  test("shows notice timestamps with the same full precision as Chat messages", () => {
    const timestamp = new Date(2026, 11, 8, 12, 34, 56).getTime();
    const rows: HistoryRow[] = [
      { id: "reply", kind: "assistant", text: "A reply", timestamp, turn: 1 },
      { id: "notify:clock", kind: "extension-notice", lane: "chat", severity: "info", text: "A notice", timestamp, turn: 1 },
    ];
    const { draw, syncVisible, close } = renderSession(theme, width, rows);
    const visibleText = (node: Element): string => node.styles.get("opacity")?.[0] === 0 ? ""
      : node.nodes.map(child => typeof child === "string" ? child : visibleText(child)).join("");
    try {
      syncVisible();
      const tree = draw();
      expect(visibleText(tree.byId("rpc-clock-agent:start"))).toContain("12:34:56");
      expect(visibleText(tree.byId("rpc-extension-notice-notify:clock"))).toContain("12:34:56");
    } finally { close(); }
  });

  test("does not paint a notice hover surface when its Copy control is hovered", () => {
    const notice: HistoryRow = {
      id: "notify:hover", kind: "extension-notice", lane: "chat", severity: "warning", text: "A warning",
      timestamp: 345_000, turn: 1,
    };
    const user: HistoryRow = { id: "user", kind: "user", text: "Hello", turn: 1 };
    const { draw, syncVisible, close } = renderSession(theme, width, [user, notice]);
    const rowPlates = (tree: Element) => tree.byId("rpc-turn-part-agent:user").nodes
      .filter((node): node is Element => node instanceof Element && node.styles.has("bg") && node.styles.has("rounded")).length;
    try {
      syncVisible();
      const resting = draw();
      const before = rowPlates(resting);
      resting.byId("rpc-copy-notify:hover").fire("on_hover", true);
      expect(rowPlates(draw())).toBe(before);
    } finally { close(); }
  });

  test("does not add hover plates to a notice or an assistant message in one turn", () => {
    const rows: HistoryRow[] = [
      { id: "user", kind: "user", text: "Hello", turn: 1 },
      { id: "reply", kind: "assistant", text: "A reply", timestamp: 345_000, turn: 1 },
      { id: "notify:hover", kind: "extension-notice", lane: "chat", severity: "warning", text: "A warning", timestamp: 345_000, turn: 1 },
    ];
    const { draw, syncVisible, close } = renderSession(theme, width, rows);
    const rowPlates = (tree: Element, id: string) => tree.byId(`rpc-turn-part-${id}`).nodes.filter((node): node is Element =>
      node instanceof Element && node.styles.has("bg") && node.styles.has("rounded"));
    try {
      syncVisible();
      draw().byId("rpc-copy-agent:user").fire("on_hover", true);
      expect(rowPlates(draw(), "agent:user")).toHaveLength(0);
      draw().byId("rpc-copy-notify:hover").fire("on_hover", true);
      expect(rowPlates(draw(), "agent:user")).toHaveLength(0);
    } finally { close(); }
  });

  test.each(["cancelled", "answered"] as const)("keeps the %s ask in Activity when it is hidden", async outcome => {
    const rows: HistoryRow[] = [
      { id: "request", kind: "user", text: "Prepare the greenhouse.", turn: 1 },
      { id: "ask", kind: "tool", name: "ask_user", status: "completed", args: { title: "Greenhouse opening" }, durationMs: 38_000, turn: 1,
        result: { details: { title: "Greenhouse opening", cancelled: outcome === "cancelled", comment: "Keep both entrances clear.",
          questions: [{ id: "bench", label: "Bench" }],
          answers: { bench: { values: ["west"], labels: ["West bench"] } } } } },
    ];
    const { draw, view, syncVisible, drain, close } = renderSession(theme, width, rows);
    const contents = () => [...draw().walk()].flatMap(node => node.nodes.filter((item): item is string => typeof item === "string"));
    const hasAsk = () => [...draw().walk()].some(node => node.identifier === "rpc-tool-ask");
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    let frame = () => {};
    view.cx.timer.after = (_delay: number, callback: () => void) => { frame = callback; };
    try {
      syncVisible();
      const toggleActivity = () => {
        draw().byId("rpc-activity-toggle").fire("on_click", {}, { stop_propagation() {} });
        now += 320;
        frame();
      };
      expect(hasAsk()).toBe(true);
      toggleActivity();
      expect(hasAsk()).toBe(false);
      toggleActivity();
      expect(draw().byId("rpc-tool-ask").styles.get("accessibility_label")?.[0]).toContain(`38.0 s · ${outcome} · Greenhouse opening`);
      open(draw(), "rpc-tool-ask");
      await drain();
      expect(contents().filter(text => text === "Note · Keep both entrances clear.")).toHaveLength(1);
      expect(contents().includes("Bench · West bench")).toBe(outcome === "answered");
      expect(draw().byId("rpc-tool-ask").styles.get("accessibility_label")?.[0]).toContain("Collapse ask_user");
      expect(draw().byId("rpc-tool-ask").styles.has("focus_visible")).toBe(true);
      expect(draw().byId("rpc-tool-ask").styles.has("focus")).toBe(false);
      expect(draw().byId("rpc-copy-ask").styles.get("accessibility_label")?.[0]).toBe("Copy original tool payload");
      expect(draw().byId("rpc-jump-ask").styles.get("accessibility_label")?.[0]).toBe("Go to");
      toggleActivity();
      expect(hasAsk()).toBe(false);
      expect(contents()).not.toContain("Note · Keep both entrances clear.");
      toggleActivity();
      expect(hasAsk()).toBe(true);
      expect(contents().filter(text => text === "Note · Keep both entrances clear.")).toHaveLength(1);
    } finally { clock.mockRestore(); close(); }
  });
  test("keeps saved custom notices in Activity when the Activity lane is hidden", () => {
    const timestamp = Date.parse("2026-12-08T12:02:43.261Z");
    const body = "`herdr:t6` stopped (idle).\n\nreply: WAIT_CHILD_DONE";
    const rows: HistoryRow[] = [
      { id: "human", kind: "user", text: "Run the check.", turn: 1 },
      { id: "s0", kind: "session-card", title: "Herdr agents stopped", caption: "herdr:t6",
        text: `<hc from="t6 build-helper">${body}</hc>`, herdr: true, turn: 1, timestamp, entryId: "saved-wait" },
      { id: "reply", kind: "assistant", text: "I have the result.", turn: 1 },
    ];
    const { draw, syncVisible, close } = renderSession(theme, width, rows);
    const lane = (name: string) => [...draw().walk()].find(node => node.kind === "v_virtual_list" && node.args[0] === name)!;
    const bodyView = (root: Element) => [...root.walk()].filter(node => node.kind === "TextView.markdown" &&
      typeof node.args[0] === "string" && node.args[0] === "rpc-delivery-s0");
    const toggleActivity = () => draw().byId("rpc-activity-toggle").fire("on_click", {}, { stop_propagation() {} });
    try {
      syncVisible();
      const activity = () => lane("rpc-preview-activity");
      const chat = () => lane("rpc-preview-history");
      expect(bodyView(activity())).toHaveLength(0);
      expect(chat().snapshot()).not.toContain("Herdr agents stopped");
      const header = activity().byId("rpc-delivery-s0");
      expect(header.styles.get("accessibility_label")).toEqual(["Expand Herdr agents stopped · herdr:t6"]);
      expect(activity().byId("rpc-clock-s0").styles.get("accessibility_label")?.[0]).toContain("12:02:43");
      open(activity(), "rpc-delivery-s0");
      const [notice] = bodyView(activity());
      expect(notice?.args[1]).toBe(body);
      expect(notice?.handlers.has("on_link_click")).toBe(true);
      expect(activity().byId("rpc-jump-s0").styles.get("accessibility_label")).toEqual(["Go to"]);
      expect(activity().byId("rpc-copy-s0").styles.get("accessibility_label")).toEqual(["Copy Herdr message"]);

      toggleActivity();
      expect(bodyView(chat())).toHaveLength(0);
      expect(JSON.stringify(chat().snapshot())).not.toContain("Herdr agents stopped");
      toggleActivity();
      expect(bodyView(activity())).toHaveLength(1);
      open(activity(), "rpc-delivery-s0");
      expect(bodyView(activity())).toHaveLength(0);
    } finally { close(); }
  });
  test("shows a custom message source and preview in Activity and expands its full text", () => {
    const source = "pi-reload-self-continuation";
    const body = "Continue the previous work.\n\nFull continuation details.";
    const rows: HistoryRow[] = [
      { id: "human", kind: "user", text: body, turn: 1 },
      { id: "custom", kind: "session-card", title: "Message", caption: source, text: body, turn: 1 },
    ];
    const { draw, syncVisible, close } = renderSession(theme, width, rows);
    const lane = (name: string) => [...draw().walk()].find(node => node.kind === "v_virtual_list" && node.args[0] === name)!;
    const bodyViews = () => [...lane("rpc-preview-activity").walk()].filter(node => node.kind === "TextView.markdown" &&
      typeof node.args[0] === "string" && node.args[0] === "rpc-delivery-custom");
    try {
      syncVisible();
      const activity = lane("rpc-preview-activity");
      const chat = lane("rpc-preview-history");
      expect(JSON.stringify(activity.snapshot())).toContain(source);
      expect(JSON.stringify(activity.snapshot())).toContain("Continue the previous work.");
      expect(JSON.stringify(chat.snapshot())).toContain("Continue the previous work.");
      expect(JSON.stringify(chat.snapshot())).not.toContain(source);
      const header = activity.byId("rpc-delivery-custom");
      const visibleText = (node: Element) => [...node.walk()].flatMap(element => element.nodes.filter((child): child is string => typeof child === "string"));
      expect(visibleText(header).some(text => text.startsWith("Continue the previous work."))).toBe(true);
      expect(visibleText(header).includes(source)).toBe(width === 520);
      if (width === 280) {
        expect([...activity.walk()].some(node => node.styles.has("absolute") &&
          [...node.walk()].some(child => child.identifier === "rpc-copy-custom"))).toBe(true);
      }
      expect(bodyViews()).toHaveLength(0);
      open(activity, "rpc-delivery-custom");
      expect(visibleText(lane("rpc-preview-activity").byId("rpc-delivery-custom"))).toContain(source);
      expect(bodyViews()[0]?.args[1]).toBe(body);
    } finally { close(); }
  });
  test("renders the saved conversation with Activity collapsed", async () => {
    const { view, draw, close } = renderSession(theme, width, savedRows(), true);
    try {
      await finishFixtureLanding(view);
      const initial = draw();
      for (const node of initial.walk()) {
        if (typeof node.identifier === "string" && node.identifier.startsWith("rpc-fold-reasoning-") &&
            String(node.styles.get("accessibility_label")?.[0]).startsWith("Show fewer lines")) node.fire("on_click");
      }
      expect(draw().snapshot()).toMatchSnapshot();
    } finally { close(); }
  });

  test("renders the saved conversation with every Activity entry open", async () => {
    const { rows, view, draw, drain, close } = renderSession(theme, width, savedRows(), true);
    try {
      await finishFixtureLanding(view);
      const collapsed = draw();
      const disclosures = [...collapsed.walk()]
        .map(node => node.identifier)
        .filter((id): id is string => typeof id === "string" && /^rpc-(?:tool-m|fold-reasoning-|delivery-)/.test(id));
      expect(disclosures).toHaveLength(9);
      for (const id of disclosures) {
        const node = collapsed.byId(id);
        const alreadyOpen = id.startsWith("rpc-fold-reasoning-") &&
          String(node.styles.get("accessibility_label")?.[0]).startsWith("Show fewer lines");
        if (!alreadyOpen) open(collapsed, id);
        await drain();
      }

      const script = rows.find(row => row.kind === "tool" && row.name === "codemode")!;
      const scriptBody = draw();
      const scriptId = `rpc-codemode-${script.id}`;
      for (const id of ["child/inventory-script/read", "child/inventory-script/replace", "part/1", "part/2"]) {
        open(scriptBody, `${scriptId}/${id}`);
      }
      draw(); // Rendering newly opened child calls starts their saved-payload requests.
      await drain();

      const withChildren = draw();
      for (const node of withChildren.walk()) {
        if (node.styles.get("accessibility_label")?.[0] === "Expand Result details") node.fire("on_click");
      }
      const snapshot = draw().snapshot();
      expect(snapshot).not.toContain("Loading call");
      expect(snapshot).not.toContain("Hidden fixture thought");
      expect(snapshot).toMatchSnapshot();
    } finally { close(); }
  });
});
test("renders chat and expanded Activity with a pre-A2 TextView host", async () => {
  setTextViewTypography(false);
  const { rows, draw, drain, close } = renderSession("Paper", 520);
  try {
    const collapsed = draw();
    const tools = rows.filter(row => row.kind === "tool" && ["bash", "codemode"].includes(row.name));
    const disclosures = [...collapsed.walk()]
      .map(node => node.identifier)
      .filter((id): id is string => typeof id === "string" && /^rpc-(?:tool-m|fold-reasoning-|delivery-)/.test(id));
    expect(disclosures).toHaveLength(9);
    for (const id of disclosures) {
      open(collapsed, id);
      await drain();
    }
    const expanded = draw();
    expect(tools).toHaveLength(2);
    const text = [...expanded.walk()].filter(node => node.kind.startsWith("TextView."));
    expect(text.length).toBeGreaterThan(0);
    expect(text.every(node => !node.styles.has("typography"))).toBe(true);
    expect(text.some(node => node.styles.has("font_family") && node.styles.has("text_size"))).toBe(true);
    expect([...expanded.walk()].some(node => node.kind === "AnsiRows")).toBe(true);
    for (const row of tools) expect(expanded.byId(`rpc-tool-${row.id}`).styles.get("accessibility_label")?.[0]).toContain("Collapse");
  } finally { close(); }
});

test("applies a typography revision without replacing history or accepting stale sizes", () => {
  const { view, draw, close } = renderSession("Paper", 520);
  try {
    const initial = draw();
    const chat = view.chat;
    const entries = chat.rows;
    const first = entries[0];
    const anchorIndex = 1;
    const oldMeasurement = [...initial.walk()].find(el => String(el.identifier).startsWith(`rpc-row-size-${first.id}/`))!;
    const start = chat.starts[anchorIndex];
    let offset = start + 7;
    chat.follow = false;
    chat.scroll.offset = () => ({ x: 0, y: offset });
    chat.scroll.scroll_to_offset = (y: number) => { offset = y; };
    const role = { ...defaultTypography.roles["chrome.tab"], family: "Test Serif", sizeDip: 19, lineHeightDip: 29.45 };
    setHostTypography({ ...defaultTypography, revision: defaultTypography.revision + 1,
      roles: { ...defaultTypography.roles, "chrome.tab": role } });
    const updated = draw();
    expect(view.chat.rows).toBe(entries);
    expect(chat.starts[anchorIndex]).not.toBe(start);
    expect(offset).toBe(chat.starts[anchorIndex] + 7);
    const before = chat.measured[0];
    oldMeasurement.fire("on_size_change", { height: 9000 });
    expect(chat.measured[0]).toBe(before);
    const freshMeasurement = [...updated.walk()].find(el => String(el.identifier).startsWith(`rpc-row-size-${first.id}/`))!;
    const measured = Math.ceil(before) + 50;
    freshMeasurement.fire("on_size_change", { height: measured * defaultTypography.zoom });
    expect(chat.measured[0]).toBe(measured);
    expect(offset).toBe(chat.starts[anchorIndex] + 7);
    const reply = (root: Element) => [...root.walk()].find(el => el.kind === "TextView.markdown" &&
      String(el.args[0]).startsWith("stereo-rich-reply-"))!;
    expect(reply(updated).args[0]).toBe(reply(initial).args[0]);
    expect(reply(updated).styles.get("typography")?.[0]).toMatchObject({ body: role });
  } finally { close(); }
});
