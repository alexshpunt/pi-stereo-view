import { describe, expect, test, vi } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { TerminalPopupModel } from "../herdr/mods/stereo-view/rpc-terminal-popup-model.js";
import { TerminalStore } from "../herdr/mods/stereo-view/rpc-terminal-store.js";
import * as frozen from "./fixtures/terminal-bridge-v1/records.ts";

const ID = "a1b2c3d4e5f6";
const ok = { ok: true, result: {} };

function setup(feedOverrides: Record<string, unknown> = {}, itemOverrides: object = {}) {
  const store = new TerminalStore();
  store.receive(frozen.snapshot("g1", 0, [frozen.item({ id: ID, ...itemOverrides })]));
  store.receive(frozen.state(true));
  const feed = {
    input: vi.fn(async () => ok), key: vi.fn(async () => ok), stop: vi.fn(async () => ok),
    readAll: vi.fn(async () => ({ ok: true, text: "all\n", truncated: false })), close: vi.fn(),
    ...feedOverrides,
  };
  const changed = vi.fn();
  let now = 1000;
  const model = new TerminalPopupModel({ id: ID, feed, store, changed, now: () => now });
  return { model, feed, store, changed, tick: (ms: number) => { now += ms; } };
}

const gate = () => { let release!: (value: unknown) => void; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };

describe("stop", () => {
  test("asks first, stops only on confirm, and a cancel sends nothing", async () => {
    const { model, feed } = setup();
    expect(model.askStop()).toBe(true);
    expect(model.view().confirming).toBe(true);
    expect(model.cancelStop()).toBe(true);
    await model.confirmStop();
    expect(feed.stop).not.toHaveBeenCalled();
    model.askStop();
    await model.confirmStop();
    expect(feed.stop).toHaveBeenCalledTimes(1);
    expect(model.view().confirming).toBe(false);
  });

  test("a terminal that ended while the confirmation was open closes it", () => {
    const { model, store } = setup();
    model.askStop();
    store.receive(frozen.changed("g1", 1, frozen.item({ id: ID, status: "completed", exitCode: 0 })));
    expect(model.view().confirming).toBe(false);
    model.sync();
    expect(model.confirming).toBe(false);
    expect(model.askStop()).toBe(false);
  });

  test("a stop that was not answered says it may still be stopping and is not retried", async () => {
    const { model, feed } = setup({ stop: vi.fn(async () => ({ ok: false, code: "unavailable", message: "Nothing answered.", uncertain: true })) });
    model.askStop();
    await model.confirmStop();
    expect(model.view().notice).toBe("Nothing answered. It may still be stopping.");
    expect(feed.stop).toHaveBeenCalledTimes(1);
  });

  test("two confirms in a row stop once", async () => {
    const { model, feed } = setup();
    model.askStop();
    await Promise.all([model.confirmStop(), model.confirmStop()]);
    expect(feed.stop).toHaveBeenCalledTimes(1);
  });

  test("a popup closed during the stop does not show the answer", async () => {
    const wait = gate();
    const { model, changed } = setup({ stop: vi.fn(async () => { await wait.promise; return { ok: false, code: "failed", message: "x", uncertain: false }; }) });
    model.askStop();
    const stopping = model.confirmStop();
    model.dispose();
    changed.mockClear();
    wait.release(undefined);
    await stopping;
    expect(changed).not.toHaveBeenCalled();
  });
});

describe("send", () => {
  test("appends Enter, allows a bare Enter, and keeps the order of quick sends", async () => {
    const first = gate();
    const sent: string[] = [];
    const { model } = setup({ input: vi.fn(async (data: string) => { sent.push(data); if (sent.length === 1) await first.promise; return ok; }) });
    const a = model.send("one");
    const b = model.send("");
    const c = model.send("três 🚀");
    first.release(undefined);
    await Promise.all([a, b, c]);
    expect(sent).toEqual(["one\r", "\r", "três 🚀\r"]);
  });

  test("an ended terminal refuses input without asking the bridge", async () => {
    const { model, feed } = setup({}, { status: "completed", exitCode: 0 });
    expect(await model.send("ls")).toEqual({ ok: false });
    expect(feed.input).not.toHaveBeenCalled();
    expect(model.view().placeholder).toBe("Input unavailable");
  });

  test("a failed send says what is known and returns ok false so the text can come back", async () => {
    const lost = setup({ input: vi.fn(async () => ({ ok: false, code: "unavailable", message: "No answer.", uncertain: true })) });
    expect(await lost.model.send("x")).toMatchObject({ ok: false, uncertain: true });
    expect(lost.model.view().notice).toBe("Input was not confirmed. No answer.");
    const refused = setup({ input: vi.fn(async () => ({ ok: false, code: "not-running", message: "The terminal has ended.", uncertain: false })) });
    await refused.model.send("x");
    expect(refused.model.view().notice).toBe("Input was not delivered. The terminal has ended.");
  });

  test("notices never contain what was typed", async () => {
    const { model } = setup({ input: vi.fn(async () => ({ ok: false, code: "failed", message: "Could not send.", uncertain: true })) });
    await model.send("SECRET-TOKEN");
    expect(model.view().notice).not.toContain("SECRET");
  });
});

describe("Ctrl+C", () => {
  test("goes through key interrupt, only while the terminal takes input", async () => {
    const running = setup();
    await running.model.interrupt();
    expect(running.feed.key).toHaveBeenCalledWith("interrupt");
    const ended = setup({}, { status: "stopped" });
    expect(await ended.model.interrupt()).toEqual({ ok: false });
    expect(ended.feed.key).not.toHaveBeenCalled();
  });
});

describe("copy", () => {
  test("writes the whole log, shows Copied for a moment and then Copy output again", async () => {
    const { model, tick } = setup();
    const write = vi.fn();
    const copying = model.copy({ write, loaded: () => "partial" });
    expect(model.view()).toMatchObject({ copyLabel: "Copying…", copyBusy: true });
    await copying;
    expect(write).toHaveBeenCalledWith("all\n");
    expect(model.view().copyLabel).toBe("Copied");
    tick(3000);
    expect(model.view().copyLabel).toBe("Copy output");
    model.sync();
    expect(model.copying).toBe("idle");
  });

  test("an expired log falls back to the loaded text and says so", async () => {
    const { model } = setup({ readAll: vi.fn(async () => ({ ok: false, code: "expired", message: "gone", uncertain: false })) },
      { status: "completed", exitCode: 0 });
    const write = vi.fn();
    await model.copy({ write, loaded: () => "partial" });
    expect(write).toHaveBeenCalledWith("partial");
    expect(model.expired).toBe(true);
    expect(model.view().notice).toBe("Copied what is still loaded: the rest of the output is no longer kept.");
    expect(model.state()).toMatchObject({ kind: "expired", canInput: false });
  });

  test("a longer log is copied from its newest end and says so", async () => {
    const { model } = setup({ readAll: vi.fn(async () => ({ ok: true, text: "tail", truncated: true })) });
    await model.copy({ write: vi.fn(), loaded: () => "" });
    expect(model.view().notice).toContain("newest part");
  });

  test("a clipboard that refuses is an error line, not a crash", async () => {
    const { model } = setup();
    await model.copy({ write: () => { throw new Error("no clipboard"); }, loaded: () => "" });
    expect(model.view()).toMatchObject({ copyLabel: "Copy output", notice: "The clipboard could not take the output." });
  });

  test("a read error shows its fixed sentence and a closed popup writes nothing", async () => {
    const failed = setup({ readAll: vi.fn(async () => ({ ok: false, code: "failed", message: "Could not read.", uncertain: true })) });
    await failed.model.copy({ write: vi.fn(), loaded: () => "" });
    expect(failed.model.view().notice).toBe("Could not read the output. Could not read.");
    const wait = gate();
    const closing = setup({ readAll: vi.fn(async () => { await wait.promise; return { ok: true, text: "x", truncated: false }; }) });
    const write = vi.fn();
    const copying = closing.model.copy({ write, loaded: () => "" });
    closing.model.dispose();
    wait.release(undefined);
    await copying;
    expect(write).not.toHaveBeenCalled();
    expect(closing.feed.close).toHaveBeenCalled();
  });

  test("a second Copy while one runs does nothing", async () => {
    const wait = gate();
    const { model, feed } = setup({ readAll: vi.fn(async () => { await wait.promise; return { ok: true, text: "x", truncated: false }; }) });
    const first = model.copy({ write: vi.fn(), loaded: () => "" });
    await model.copy({ write: vi.fn(), loaded: () => "" });
    wait.release(undefined);
    await first;
    expect(feed.readAll).toHaveBeenCalledTimes(1);
  });
});

describe("states", () => {
  test("the header keeps the terminal after the manager forgot it, as expired", () => {
    const { model, store } = setup({}, { name: "dev-server" });
    store.receive(frozen.removed("g1", 1, ID));
    expect(model.view().item).toMatchObject({ id: ID, name: "dev-server" });
    expect(model.view().state).toMatchObject({ kind: "expired", canInput: false, canStop: false });
  });

  test("a lost plugin connection disables input and Stop for a live terminal", () => {
    const { model, store } = setup();
    store.receive(frozen.state(false));
    expect(model.view().state).toMatchObject({ kind: "offline", canInput: false, canStop: false });
    expect(model.askStop()).toBe(false);
  });
});
