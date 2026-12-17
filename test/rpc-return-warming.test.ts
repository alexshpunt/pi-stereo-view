import { expect, test, vi } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { viewContext } from "./fixtures/rpc-gui-v2-renderer-host.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
const identity = vi.hoisted(() => ({ rpcOwner: 17, rpcSession: "chat" }));
vi.mock("herdr", async () => {
  const { host } = await import("./fixtures/rpc-gui-v2-renderer-host.ts");
  return { ...host, props: () => ({ ...host.props(), ...identity }) };
});

function fixture() {
  const outgoing: string[] = [];
  const jobs: Array<() => Promise<void>> = [];
  const timers: Array<{ ms: number; fire: () => void }> = [];
  let onLine: (line: string) => void = () => {};
  let onExit: () => void = () => {};
  let text = "";
  let response: unknown = { outcome: "switching" };
  let pendingRequest: number | undefined;
  let hold = false;
  const stream = {
    onLine(fn: typeof onLine) { onLine = fn; },
    onExit(fn: typeof onExit) { onExit = fn; },
    write(line: string) {
      const { op, rq } = JSON.parse(line) as { op: string; rq?: number };
      if (op !== "handoff") return;
      outgoing.push(op);
      if (hold) pendingRequest = rq;
      else onLine(JSON.stringify({ type: "response", rq, result: response }));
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
    setResponse: (value: unknown) => { response = value; },
    holdResponse: () => { hold = true; },
    respond: () => onLine(JSON.stringify({ type: "response", rq: pendingRequest, result: response })),
    ready: (snapshot: { refreshFailure?: string } = {}) => onLine(JSON.stringify({ type: "ready", count: 0, ...snapshot })),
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

test("a data refresh failure reaches the view without blocking the graceful return", async () => {
  const f = fixture();
  try {
    f.view.returnTo("tui", f.report);
    f.ready({ refreshFailure: "History refresh failed" });
    await f.drain();
    expect(f.view.refreshFailure).toBe("History refresh failed");
    expect(f.outgoing).toEqual(["handoff"]);
    expect(f.report.mock.calls).toEqual([["switching"]]);
    f.ready();
    expect(f.view.refreshFailure).toBeUndefined();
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

test("a TUI click during automatic reconnect starts one handoff on the replacement relay", async () => {
  const f = fixture();
  try {
    f.ready();
    f.lose();
    f.view.returnTo("tui", f.report);
    expect(f.report).not.toHaveBeenCalled();
    expect(f.outgoing).toEqual([]);
    f.view.connect();
    expect(f.outgoing).toEqual([]);
    f.ready();
    await f.drain();
    expect(f.outgoing).toEqual(["handoff"]);
    expect(f.report.mock.calls).toEqual([["switching"]]);
  } finally { f.view.close(); }
});

test("a click during automatic reconnect cannot switch a different chat", async () => {
  const f = fixture();
  try {
    f.ready();
    f.lose();
    f.view.returnTo("tui", f.report);
    expect(f.report).not.toHaveBeenCalled();
    identity.rpcSession = "replacement chat";
    f.view.connect();
    f.ready();
    await f.drain();
    expect(f.report.mock.calls).toEqual([["refused"]]);
    expect(f.outgoing).toEqual([]);
  } finally {
    identity.rpcSession = "chat";
    f.view.close();
  }
});

test("an expired reconnect click cannot switch modes when a relay eventually connects", async () => {
  const f = fixture();
  try {
    f.ready();
    f.lose();
    f.view.returnTo("tui", f.report);
    expect(f.report).not.toHaveBeenCalled();
    expect(f.timers).toHaveLength(1);
    f.timers[0].fire();
    f.view.connect();
    f.ready();
    await f.drain();
    expect(f.report.mock.calls).toEqual([["refused", "warming"]]);
    expect(f.outgoing).toEqual([]);
  } finally { f.view.close(); }
});

test("a failed replacement relay is not allowed to replay the same click again", async () => {
  const f = fixture();
  try {
    f.ready();
    f.lose();
    f.view.returnTo("tui", f.report);
    expect(f.report).not.toHaveBeenCalled();
    f.view.connect();
    f.lose();
    expect(f.report.mock.calls).toEqual([["unavailable"]]);
    f.view.connect();
    f.ready();
    await f.drain();
    expect(f.outgoing).toEqual([]);
    expect(f.report.mock.calls).toEqual([["unavailable"]]);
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

test("a draft refusal reports its code on the same v3 attempt", async () => {
  const f = fixture();
  try {
    f.view.returnTo("tui", f.report, "attempt-3");
    f.draft("Keep this draft");
    f.ready();
    await f.drain();
    expect(f.report.mock.calls).toEqual([["refused", "draft"]]);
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

const reservation = "12345678-1234-4abc-8abc-123456789abc";

test.each([
  [reservation, reservation],
  [reservation.toUpperCase(), undefined],
  ["12345678-1234-1abc-8abc-123456789abc", undefined],
  ["12345678-1234-4abc-7abc-123456789abc", undefined],
  ["not-a-uuid", undefined],
  [undefined, undefined],
])("only a canonical v4 reservation is forwarded on v3 refusal (%s)", async (proof, expected) => {
  const f = fixture();
  try {
    f.setResponse({ outcome: "refused", code: "busy", error: "Pi refused to switch views.", reservation: proof });
    f.ready();
    f.view.returnTo("tui", f.report, "attempt-3");
    await f.drain();
    expect(f.report.mock.calls).toEqual([expected ? ["refused", "busy", expected] : ["refused", "busy"]]);
    expect(f.view.notice).not.toContain(reservation);
  } finally { f.view.close(); }
});

test("legacy refusal does not forward a reservation", async () => {
  const f = fixture();
  try {
    f.setResponse({ outcome: "refused", code: "busy", error: "Pi refused to switch views.", reservation });
    f.ready();
    f.view.returnTo("tui", f.report);
    await f.drain();
    expect(f.report.mock.calls).toEqual([["refused"]]);
  } finally { f.view.close(); }
});

test.each(["owner", "session", "client"])("a stale %s cannot forward the refusal proof", async changed => {
  const f = fixture();
  const originalClient = f.view.client;
  try {
    f.setResponse({ outcome: "refused", code: "busy", error: "Pi refused to switch views.", reservation });
    f.holdResponse();
    f.ready();
    f.view.returnTo("tui", f.report, "attempt-3");
    const pending = f.drain();
    if (changed === "owner") identity.rpcOwner++;
    if (changed === "session") identity.rpcSession = "other";
    if (changed === "client") f.view.client = {};
    f.respond();
    await pending;
    expect(f.report.mock.calls).toEqual([["refused", "busy"]]);
  } finally {
    identity.rpcOwner = 17;
    identity.rpcSession = "chat";
    f.view.client = originalClient;
    f.view.close();
  }
});
