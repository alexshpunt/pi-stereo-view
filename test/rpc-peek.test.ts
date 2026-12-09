import { beforeEach, expect, test, vi } from "vitest";
import { Element, setHostTheme, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";

// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { windowKitCopy } from "../herdr/mods/stereo-view/rpc-window-kit.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { terminalPopupHost } from "../herdr/mods/stereo-view/rpc-terminal-popup-host.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { stereoViewShown } from "../herdr/mods/stereo-view/view-placement.js";

const app = vi.hoisted(() => ({
  props: {} as { view: string; pane: string; rpcSocket: string; overlay?: string; rpcReadOnly?: boolean },
  overlay: undefined as string | undefined,
  pane: "tab",
  opened: new Map<string, { props: Record<string, unknown> }>(),
  next: 0,
  save: vi.fn(),
  run: vi.fn(),
}));
vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => ({
  ...(await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host,
  props: () => app.props,
  focused: () => ({ pane: app.pane }),
  window: () => ({ modal_overlay: app.overlay, visible: true }),
  openOverlay: (spec: { props: Record<string, unknown> }) => { const id = `window-${++app.next}`; app.opened.set(id, spec); return id; },
  closeOverlay: (id: string) => { app.opened.delete(id); },
  setShared: app.save,
  run: app.run,
  uiPixels: (n: number) => n,
}));

beforeEach(() => {
  Object.assign(globalThis, { window: { ...windowHost, viewport_size: () => ({ width: 1200, height: 900 }) } });
  setHostTheme({ background: "#ffffff", foreground: "#111111", muted: "#666666", border: "#dddddd" }, 300);
  app.opened.clear();
  app.save.mockClear();
  app.run.mockClear();
});

function mount(place: "tab" | "peek" | "reader", route = "ABCDEF") {
  const props = {
    view: "gui-v2", pane: place, rpcSocket: `/tmp/pi-rpc-preview-${route}/s`,
    rpcViewResults: 3,
    ...(place === "tab" ? {} : { overlay: "terminal-peek", rpcReadOnly: place === "reader" }),
  };
  app.props = props;
  app.overlay = props.overlay;
  const sent: { op: string; writable?: boolean; rq?: number; id?: string; answer?: { confirmed: boolean } }[] = [];
  const actions: (() => Promise<void>)[] = [];
  const jobs: (() => void)[] = [];
  const focus = vi.fn();
  let line: (line: string) => void = () => {};
  const kill = vi.fn();
  const cx = {
    ...viewContext(),
    focus_handle: () => ({ focus, release() {}, is_focused: () => false }),
    spawn: (fn: () => Promise<void>) => { actions.push(fn); },
    timer: { after: (ms: number, task: () => void) => { if (!ms) jobs.push(task); } },
  };
  const view = new RpcPreviewView(cx, () => ({
    onLine(fn: typeof line) { line = fn; }, onExit() {},
    write(packet: string) {
      const message = JSON.parse(packet);
      sent.push(message);
      if (message.op === "dialog") line(JSON.stringify({ type: "response", rq: message.rq, result: { ok: true } }));
      if (message.op === "handoff") line(JSON.stringify({ type: "response", rq: message.rq, result: { outcome: "switching" } }));
    }, kill,
  }), new Map(), () => true);
  actions.length = 0; // The native host independently mounts the browser and composer.
  const runActions = async () => { for (const action of actions.splice(0)) await action(); };
  function ready(writable: boolean, dialog?: unknown, history?: unknown) {
    line(JSON.stringify({ type: "ready", count: 0, composer: { writable }, dialog, history }));
    for (const job of jobs.splice(0)) job();
  }
  return { view, sent, ready, focus, kill, cx, runActions };
}

test("only a native GUI v2 peek counts as shown without a tab", () => {
  const hidden = { visible: false };
  const visible = { visible: true };
  const peek = { view: "gui-v2", overlay: "terminal-peek", pane: "peek" };
  const panes = () => [{ pane: "tab", tab: "work", view: "gui-v2" }];
  const spaces = () => [{ active: true, tabs: [{ id: "work", active: true }] }];
  expect(stereoViewShown(visible, peek, panes, spaces)).toBe(true);
  expect(stereoViewShown(hidden, peek, panes, spaces)).toBe(false);
  expect(stereoViewShown(visible, { ...peek, overlay: "other-dialog" }, panes, spaces)).toBe(false);
  expect(stereoViewShown(visible, { ...peek, view: "gui" }, panes, spaces)).toBe(false);
  expect(stereoViewShown(visible, { view: "gui-v2", pane: "tab" }, panes, spaces)).toBe(true);
  expect(stereoViewShown(visible, { view: "gui-v2", pane: "tab" }, panes, () => [])).toBe(false);
});

test("a fresh relay cannot claim composer ownership using an earlier ready packet", () => {
  const f = mount("tab");
  try {
    expect(f.view.ownsComposer()).toBe(false);
    f.ready(true);
    expect(f.view.ownsComposer()).toBe(true);
    f.view.client.close();
    expect(f.view.ownsComposer()).toBe(false);
    f.view.connect();
    expect(f.view.ownsComposer()).toBe(false);
    f.ready(false);
    expect(f.view.ownsComposer()).toBe(false);
    f.ready(true);
    expect(f.view.ownsComposer()).toBe(true);
  } finally { f.view.close(); }
});

test("only the current writer can confirm that a GUI v2 view mounted", () => {
  const reader = mount("reader");
  const writer = mount("tab");
  const composer = { syncRpcDraft() {}, closeRpc() {} };
  try {
    for (const fixture of [reader, writer]) {
      Object.assign(fixture.view, { width: 900, height: 600, composer });
      fixture.ready(false);
      fixture.view.reportMountedConnection();
    }
    reader.ready(true); // A readonly host must reject even a mislabelled packet.
    reader.view.reportMountedConnection();
    expect(app.run).not.toHaveBeenCalled();

    writer.ready(true);
    writer.view.reportMountedConnection();
    expect(app.run.mock.calls).toEqual([["pane.view_result", { outcome: "ready", connected: true }]]);

    writer.view.client.close();
    writer.view.connect();
    writer.view.reportMountedConnection();
    expect(app.run.mock.calls).toEqual([
      ["pane.view_result", { outcome: "ready", connected: true }],
      ["pane.view_result", { outcome: "ready", connected: false }],
    ]);
  } finally {
    try { reader.view.close(); } finally { writer.view.close(); }
  }
});

test("a duplicate history-only peek leaves the tab as the only view that can hand off Pi", async () => {
  const tab = mount("tab");
  const f = mount("reader");
  try {
    expect(f.sent[0]).toEqual({ op: "subscribe", writable: false });
    const tail = { sessionId: "saved", branch: 1, generation: 1, before: "previous", sourceCount: 1, complete: false };
    f.ready(false, undefined, tail);
    expect(f.view.historyWindow).toEqual(tail);
    expect(f.view.ownsComposer()).toBe(false);
    const tree = f.view.render() as Element;
    expect(tree.byId("rpc-peek-history-only")).toBeTruthy();
    const report = vi.fn();
    f.view.returnTo("tui", report);
    expect(report).toHaveBeenCalledWith("refused");
    expect(f.sent.some(packet => packet.op === "handoff")).toBe(false);

    tab.view.composer = { input: { value: () => "" }, pendingCount: () => 0, syncRpcDraft() {}, closeRpc() {} };
    tab.ready(true);
    expect(tab.view.ownsComposer()).toBe(true);
    tab.view.returnTo("tui", report);
    await tab.runActions();
    expect(tab.sent.filter(packet => packet.op === "handoff")).toHaveLength(1);
    expect(report.mock.calls).toEqual([["refused"], ["switching"]]);
  } finally {
    try { f.view.close(); } finally { tab.view.close(); }
  }
});

test("a writable peek focuses and answers a Pi dialog, then restores its own composer", async () => {
  const f = mount("peek");
  try {
    expect(f.sent[0]).toEqual({ op: "subscribe", writable: true });
    const restore = vi.fn();
    f.view.composer = { input: { focus: restore }, syncRpcDraft() {}, closeRpc() {} };
    f.ready(true, { id: "dialog", method: "confirm", title: "Run the check?" });
    expect(f.focus).toHaveBeenCalledOnce();
    const tree = f.view.render() as Element;
    tree.byId("rpc-dialog-yes").fire("on_click");
    await f.runActions();
    expect(f.sent.filter(packet => packet.op === "dialog")).toMatchObject([{ id: "dialog", answer: { confirmed: true } }]);
    f.ready(true);
    expect(restore).toHaveBeenCalledOnce();
    app.overlay = "settings";
    f.ready(true, { id: "another", method: "confirm", title: "Run again?" });
    expect(f.focus).toHaveBeenCalledOnce();
  } finally { f.view.close(); }
});

test("a peek split does not become a pane preference", () => {
  const f = mount("peek");
  try {
    f.view.setActivityOpen(false);
    expect(f.view.splitState.open).toBe(false);
    expect(app.save).not.toHaveBeenCalled();
  } finally { f.view.close(); }
});

test("a tab remembers child window geometry after remount without sharing it with a peek", () => {
  const first = mount("tab");
  first.view.windowKit.define("geometry-check", { title: "Window", min: [280, 240], pref: [720, 560], build: () => new Element("div") });
  first.view.windowKit.open("geometry-check");
  const rect = first.view.windowKit.place("geometry-check", { x: 100, y: 120, w: 500, h: 400 });
  first.view.close();
  const tab = mount("tab");
  const peek = mount("peek");
  try {
    for (const fixture of [tab, peek]) fixture.view.windowKit.define("geometry-check", { title: "Window", min: [280, 240], pref: [720, 560], build: () => new Element("div") });
    expect(tab.view.windowKit.open("geometry-check")).toEqual(rect);
    expect(peek.view.windowKit.open("geometry-check")).not.toEqual(rect);
  } finally {
    try { peek.view.close(); } finally { tab.view.close(); }
  }
});

test("a closed relay cannot strand the peek's child windows or change the tab's own host", () => {
  const tab = mount("tab");
  const old = mount("peek", "JKLMNO");
  const windowFor = (fixture: ReturnType<typeof mount>, title: string) => {
    const kit = fixture.view.windowKit;
    kit.define("answer", { title, min: [280, 240], pref: [720, 560], build: () => new Element("div") });
    kit.open("answer");
    return [...app.opened.keys()].at(-1)!;
  };
  try {
    expect(old.sent[0]).toEqual({ op: "subscribe", writable: true });
    const tabWindow = windowFor(tab, "Tab answer");
    tab.view.openTerminal("tab-term");
    const tabPopup = [...app.opened.keys()].at(-1)!;
    const peekWindow = windowFor(old, "Peek answer");
    old.view.openTerminal("peek-term");
    const peekPopup = [...app.opened.keys()].at(-1)!;
    const kit = old.view.windowKit;
    kit.place("answer", { x: 25, y: 30, w: 600, h: 500 });
    const lastPeekWindow = [...app.opened.keys()].at(-1)!;
    expect(app.opened.has(peekWindow)).toBe(true); // App is still painting a previous size.
    const copy = (overlay: string) => windowKitCopy(tab.cx, { ...app.opened.get(overlay)?.props, overlay });
    expect(copy(tabWindow).def.title).toBe("Tab answer");
    expect(copy(lastPeekWindow).def.title).toBe("Peek answer");
    expect(terminalPopupHost(tabPopup).store).toBe(tab.view.terminals);
    expect(terminalPopupHost(peekPopup).store).toBe(old.view.terminals);

    const disposeLivePage = vi.fn();
    const disposeHistorySearch = vi.fn();
    old.view.livePages = { hide: disposeLivePage };
    old.view.historySearch = { bar: { dispose: disposeHistorySearch } };
    old.kill.mockImplementation(() => { throw new Error("Relay was already stopped by App"); });
    expect(() => old.view.close()).toThrow();
    expect(disposeHistorySearch).toHaveBeenCalledOnce();
    expect(old.view.historySearch).toBeUndefined();
    expect(disposeLivePage).toHaveBeenCalledWith(true);
    expect([...app.opened.keys()]).toEqual([tabWindow, tabPopup]);
    expect(copy(lastPeekWindow)).toBeUndefined();
    expect(terminalPopupHost(peekPopup)).toBeUndefined();
    expect(copy(tabWindow).def.title).toBe("Tab answer");
    expect(terminalPopupHost(tabPopup)?.store).toBe(tab.view.terminals);
    expect(tab.kill).not.toHaveBeenCalled();
  } finally {
    try { old.view.close(); } finally { tab.view.close(); }
  }
});
