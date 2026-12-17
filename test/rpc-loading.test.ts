import { expect, test, vi } from "vitest";
// @ts-expect-error The native mod ships as JavaScript.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { viewContext } from "./fixtures/rpc-gui-v2-renderer-host.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
const state = vi.hoisted(() => ({
  terminal: { address: "machine/t1", state: "live", pid: 17, labels: { "herdr.rpc": JSON.stringify({ owner: 17, session: "session-1", socket: "/tmp/pi-rpc-preview-ABCDEF/s" }) } },
  exec: vi.fn(),
  machine: "machine",
  actionOwner: undefined as string | undefined,
}));
vi.mock("herdr", async () => {
  const { host } = await import("./fixtures/rpc-gui-v2-renderer-host.ts");
  return { ...host, props: () => ({ ...host.props(), terminal: "machine/t1", rpcOwner: 17, rpcSession: "session-1", rpcMachine: state.machine, rpcStartupActionOwner: state.actionOwner }),
    panes: () => [{ pane: host.props().pane, terminal: state.terminal.address }],
    theme: () => ({ background: "#ffffff", foreground: "#111111", muted: "#777777", accent: "#444444", hover: "#eeeeee" }),
    terminals: () => [state.terminal], exec: state.exec };
});

function fixture() {
  const jobs: Array<() => Promise<void>> = [];
  const stream = { onLine() {}, onExit() {}, write() {}, kill() {} };
  const view = new RpcPreviewView({ ...viewContext(), spawn: (fn: () => Promise<void>) => jobs.push(fn) }, () => stream, new Map(), () => true);
  jobs.length = 0;
  return { view, drain: async () => { for (const job of jobs.splice(0)) await job(); } };
}

test("the initial view stays loading until startup history arrives", () => {
  const { view } = fixture();
  try {
    view.ready = true;
    view.composerState = { writable: false };
    expect(view.loading()).toBe(true);
    view.historyWindow = { sessionId: "session-1" };
    expect(view.loading()).toBe(false);
  } finally { view.close(); }
});

test("an explicit focus request reaches the loading action only for the active pane", () => {
  const { view } = fixture();
  try {
    const focus = vi.fn();
    view.loadingReturnFocus.focus = focus;
    view.canFocusDialog = () => false;
    view.takeFocus();
    expect(focus).not.toHaveBeenCalled();
    view.canFocusDialog = () => true;
    view.takeFocus();
    expect(focus).toHaveBeenCalledOnce();
    view.loadingReturnPending = true;
    view.takeFocus();
    expect(focus).toHaveBeenCalledOnce();
  } finally { view.close(); }
});

test("App ownership removes the loading control and blocks a previously captured callback", async () => {
  const { view, drain } = fixture();
  try {
    const button = view.render().byId("rpc-loading-open-tui");
    const focus = vi.fn();
    view.loadingReturnFocus.focus = focus;
    state.actionOwner = "app";
    expect([...view.render().walk()].some(node => node.identifier === "rpc-loading-open-tui")).toBe(false);
    view.canFocusDialog = () => true;
    view.takeFocus();
    expect(focus).not.toHaveBeenCalled();
    state.exec.mockClear();
    button.fire("on_click");
    await drain();
    expect(state.exec).not.toHaveBeenCalled();
  } finally { state.actionOwner = undefined; view.close(); }
});

test("App ownership acquired before a queued return starts prevents dispatch", async () => {
  const { view, drain } = fixture();
  try {
    state.exec.mockClear();
    view.openLoadingInTui(view.loadingTarget());
    state.actionOwner = "app";
    await drain();
    expect(state.exec).not.toHaveBeenCalled();
  } finally { state.actionOwner = undefined; view.close(); }
});

test("the TUI action is unavailable without a matching live owner and route", () => {
  const { view } = fixture();
  try {
    expect(view.loadingTarget()).toBeDefined();
    state.terminal.state = "exited";
    expect(view.loadingTarget()).toBeUndefined();
    state.terminal.state = "live";
    state.terminal.pid = 18;
    expect(view.loadingTarget()).toBeUndefined();
  } finally {
    state.terminal.state = "live";
    state.terminal.pid = 17;
    view.close();
  }
});

test("a replacement session cannot enable a new action for stale App props", () => {
  const { view } = fixture();
  try {
    state.terminal.labels["herdr.rpc"] = JSON.stringify({ owner: 17, session: "replacement", socket: "/tmp/pi-rpc-preview-ABCDEF/s" });
    expect(view.loadingTarget()).toBeUndefined();
  } finally {
    state.terminal.labels["herdr.rpc"] = JSON.stringify({ owner: 17, session: "session-1", socket: "/tmp/pi-rpc-preview-ABCDEF/s" });
    view.close();
  }
});

test("a changed route cannot redirect a loading-screen click", async () => {
  const { view, drain } = fixture();
  try {
    const target = view.loadingTarget();
    expect(target?.owner).toBe(17);
    state.terminal.labels["herdr.rpc"] = JSON.stringify({ owner: 17, session: "replacement", socket: "/tmp/pi-rpc-preview-ABCDEF/s" });
    state.exec.mockClear();
    view.openLoadingInTui(target);
    await drain();
    expect(state.exec).not.toHaveBeenCalled();
  } finally {
    state.terminal.labels["herdr.rpc"] = JSON.stringify({ owner: 17, session: "session-1", socket: "/tmp/pi-rpc-preview-ABCDEF/s" });
    view.close();
  }
});

test.each([["", { timeout: 5000 }], ["remote", { on: "remote", timeout: 5000 }]])(
  "the return command uses the selected machine %s without an empty remote target", async (machine, options) => {
    const { view, drain } = fixture();
    try {
      state.machine = machine;
      state.exec.mockReset().mockResolvedValue({ code: 0, stdout: '{"outcome":"switching"}' });
      view.openLoadingInTui(view.loadingTarget());
      await drain();
      expect(state.exec).toHaveBeenCalledOnce();
      expect(state.exec.mock.calls[0][2]).toEqual(options);
    } finally { state.machine = "machine"; view.close(); }
  });

test("an unconfirmed TUI switch is not replayed", async () => {
  const { view, drain } = fixture();
  try {
    state.exec.mockReset().mockRejectedValue(new Error("unknown"));
    const target = view.loadingTarget();
    view.openLoadingInTui(target);
    await drain();
    view.openLoadingInTui(target);
    await drain();
    expect(state.exec).toHaveBeenCalledTimes(1);
  } finally { view.close(); }
});
