import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { describe, expect, test, vi } from "vitest";
import { AskBridgeHub } from "../src/ask-bridge-hub.ts";
import { AskStore } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

// Exercise the broker's arbitration without opening sockets or starting Pi/Core.
class View extends EventEmitter {
  destroyed = false;
  writableLength = 0;
  records: Array<Record<string, unknown>> = [];
  write(text: string): boolean { this.records.push(JSON.parse(text)); return true; }
  get socket(): Socket { return this as unknown as Socket; }
}

type Internals = {
  plugin: Socket;
  receive(socket: Socket, record: Record<string, unknown>): boolean;
  attach(socket: Socket): void;
};

function setup() {
  const Hub = AskBridgeHub as unknown as new (path: string) => AskBridgeHub;
  const hub = new Hub("unused");
  const internals = hub as unknown as Internals;
  const plugin = new View();
  internals.plugin = plugin.socket;
  const a = new View();
  const b = new View();
  hub.subscribe(a.socket);
  hub.subscribe(b.socket);
  internals.receive(plugin.socket, { type: "snapshot", epoch: "e", seq: 0, flows: [{ flowId: "one" }, { flowId: "two" }] });
  return { hub, internals, plugin, a, b };
}

describe("ask flow ownership", () => {
  test("claims are independent; takeover prevents the old owner from mutating the flow", async () => {
    const { hub, a, b } = setup();
    expect(await hub.request(a.socket, "claim", { flowId: "one" })).toEqual({ owned: true });
    expect(await hub.request(a.socket, "claim", { flowId: "two" })).toEqual({ owned: true });
    expect(await hub.request(b.socket, "claim", { flowId: "one" })).toEqual({ owned: true });
    expect(a.records.at(-1)).toMatchObject({ type: "ask.owner", flowId: "one", owned: false, claimed: true });
    expect(b.records.at(-1)).toMatchObject({ type: "ask.owner", flowId: "one", owned: true, claimed: true });
    for (const call of ["draft", "submit", "cancel", "image", "image-drop", "image-paste"]) {
      expect(await hub.request(a.socket, call, { flowId: "one" })).toMatchObject({ error: { code: "not-owner" } });
    }
    hub.drop(b.socket);
    expect(a.records.at(-1)).toMatchObject({ type: "ask.owner", flowId: "one", owned: false, claimed: false });
    expect(await hub.request(a.socket, "claim", { flowId: "missing" })).toMatchObject({ error: { code: "closed" } });
  });

  test("a passive legacy view cannot take a form from its current owner", async () => {
    const { hub, a, b } = setup();
    await hub.request(a.socket, "claim", { flowId: "one" });
    expect(await hub.request(b.socket, "claim", { flowId: "one", ifUnclaimed: true })).toMatchObject({ error: { code: "not-owner" } });
    expect(a.records.at(-1)).toMatchObject({ type: "ask.owner", owned: true });
    hub.drop(a.socket);
    expect(await hub.request(b.socket, "claim", { flowId: "one", ifUnclaimed: true })).toEqual({ owned: true });
  });

  test("a displaced peek conditionally reclaims when the new owner disconnects", async () => {
    const { hub, internals, plugin, a, b } = setup();
    internals.receive(plugin.socket, { type: "snapshot", epoch: "f", seq: 0,
      flows: [{ flowId: "one", revision: 1, questions: [] }] });
    a.records.length = 0;
    await hub.request(b.socket, "claim", { flowId: "one" });

    const calls: Array<Record<string, unknown>> = [];
    const view = Object.assign(Object.create(RpcPreviewView.prototype), {
      askPeek: true, askPeekId: "one", askCards: new Map(),
      ensureAskFocus() {}, askContextChanged() {}, syncPanel() {}, wake() {},
      client: { ask: (_name: string, fields: Record<string, unknown>) => {
        calls.push(fields);
        return hub.request(a.socket, "claim", fields);
      } },
    });
    view.asks = new AskStore({ onChange: () => view.askStoreChanged() });
    // Deliver broker writes in socket order, not reentrantly as an in-memory write would.
    let cursor = 0;
    const drain = () => { while (cursor < a.records.length) view.asks.receive(a.records[cursor++]); };
    hub.subscribe(a.socket); // Resubscription sends the real snapshot and ownership record.
    drain();
    expect(calls[0]).toEqual({ flowId: "one" }); // Explicit peek takes over even from b.
    expect(view.asks.owners.get("one")).toEqual({ owned: true, claimed: true });

    await hub.request(b.socket, "claim", { flowId: "one" });
    drain();
    expect(view.asks.owners.get("one")).toEqual({ owned: false, claimed: true });
    expect(calls).toHaveLength(1); // The displaced peek must not fight the new owner.
    hub.drop(b.socket);
    drain();
    expect(calls[1]).toEqual({ flowId: "one", ifUnclaimed: true });
    expect(view.asks.owners.get("one")).toEqual({ owned: true, claimed: true });
    expect(calls).toHaveLength(2);
  });

  test("closed flows and reconnected bridges cannot retain an owner", async () => {
    const { hub, internals, plugin, a } = setup();
    await hub.request(a.socket, "claim", { flowId: "one" });
    internals.receive(plugin.socket, { type: "closed", epoch: "e", seq: 1, flowId: "one", outcome: "answered" });
    expect(await hub.request(a.socket, "submit", { flowId: "one" })).toMatchObject({ error: { code: "closed" } });
    await hub.request(a.socket, "claim", { flowId: "two" });
    plugin.destroyed = true;
    const replacement = new View();
    // Avoid a real socket while exercising the same reconnect reset.
    (plugin as View & { destroy: () => void }).destroy = () => {};
    internals.attach(replacement.socket);
    internals.receive(replacement.socket, { type: "snapshot", epoch: "f", seq: 0, flows: [{ flowId: "two" }] });
    expect(await hub.request(a.socket, "submit", { flowId: "two" })).toMatchObject({ error: { code: "not-owner" } });
  });
});
