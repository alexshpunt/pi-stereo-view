import { expect, test, vi } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { viewContext } from "./fixtures/rpc-gui-v2-renderer-host.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

function fixture() {
  const outgoing: string[] = [];
  const jobs: Array<() => Promise<void>> = [];
  const timers: Array<{ ms: number; fire: () => void }> = [];
  let onLine: (line: string) => void = () => {};
  let onExit: () => void = () => {};
  let text = "";
  const stream = {
    onLine(fn: typeof onLine) { onLine = fn; },
    onExit(fn: typeof onExit) { onExit = fn; },
    write(line: string) {
      const { op, rq } = JSON.parse(line) as { op: string; rq?: number };
      if (op !== "handoff") return;
      outgoing.push(op);
      onLine(JSON.stringify({ type: "response", rq, result: { outcome: "switching" } }));
    },
    kill() {},
  };
  const view = new RpcPreviewView({ ...viewContext(), spawn: (fn: () => Promise<void>) => jobs.push(fn),
    timer: { after: (ms: number, fire: () => void) => timers.push({ ms, fire }) } }, () => stream, new Map(), () => true);
  jobs.length = 0; // The native host independently mounts the composer and browser.
  timers.length = 0;
  view.composer = {
    input: { value: () => text }, pendingCount: () => 0, syncRpcDraft() {}, closeRpc() {},
  };
  return { view, outgoing, report: vi.fn(), timers,
    ready: () => onLine(JSON.stringify({ type: "ready", count: 0 })),
    lose: () => onExit(),
    draft: (value: string) => { text = value; },
    drain: async () => { for (const job of jobs.splice(0)) await job(); },
  };
}

test("one early TUI click waits for the GUI snapshot and starts exactly one graceful handoff", async () => {
  const f = fixture();
  try {
    f.view.returnTo("tui", f.report);
    expect(f.report).not.toHaveBeenCalled();
    expect(f.outgoing).toEqual([]);
    const duplicate = vi.fn();
    f.view.returnTo("tui", duplicate);
    expect(duplicate).toHaveBeenCalledWith("refused");
    f.ready();
    await f.drain();
    expect(f.outgoing).toEqual(["handoff"]);
    expect(f.report.mock.calls).toEqual([["switching"]]);
  } finally { f.view.close(); }
});

test("the first TUI click during a replacement relay's initial snapshot is kept", async () => {
  const f = fixture();
  try {
    f.ready();
    f.lose();
    f.view.connect();
    f.view.returnTo("tui", f.report);
    expect(f.report).not.toHaveBeenCalled();
    expect(f.outgoing).toEqual([]);
    f.ready();
    await f.drain();
    expect(f.outgoing).toEqual(["handoff"]);
    expect(f.report.mock.calls).toEqual([["switching"]]);
  } finally { f.view.close(); }
});

test("a warm pane times out as a recoverable refusal, not a broken relay", async () => {
  const f = fixture();
  try {
    f.view.returnTo("tui", f.report);
    expect(f.timers).toHaveLength(1);
    expect(f.timers[0].ms).toBeLessThan(8000); // The App's renderer handoff deadline.
    f.timers[0].fire();
    expect(f.report.mock.calls).toEqual([["refused", "warming"]]);
    expect(f.view.notice).toMatch(/still connecting/i);
    f.ready();
    await f.drain();
    expect(f.outgoing).toEqual([]);
  } finally { f.view.close(); }
});

test("a draft entered while the return waits still prevents the handoff", async () => {
  const f = fixture();
  try {
    f.view.returnTo("tui", f.report);
    f.draft("Keep this draft");
    f.ready();
    await f.drain();
    expect(f.report.mock.calls).toEqual([["refused"]]);
    expect(f.outgoing).toEqual([]);
  } finally { f.view.close(); }
});

test("an actual relay exit settles a pending warm return as unavailable", async () => {
  const f = fixture();
  try {
    f.view.returnTo("tui", f.report);
    f.lose();
    await f.drain();
    expect(f.report.mock.calls).toEqual([["unavailable"]]);
    expect(f.outgoing).toEqual([]);
  } finally { f.view.close(); }
});
