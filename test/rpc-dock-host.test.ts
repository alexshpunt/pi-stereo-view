import { describe, expect, test, vi } from "vitest";
import { DockHost } from "../herdr/mods/stereo-view/rpc-dock-host.js";
import { Element } from "./fixtures/rpc-gui-v2-renderer-host.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

type Mode = "expanded" | "strip";
/** A test occupant: a plain element that records the mode it was asked for. */
function occupant(id: string, order: number, options: { priority?: "normal" | "exclusive"; visible?: boolean; prefer?: Mode } = {}) {
  const state = { visible: options.visible ?? true, prefer: options.prefer as Mode | undefined, renders: [] as string[] };
  return {
    state,
    id, order, priority: options.priority ?? "normal",
    visible: () => state.visible,
    preferredMode: () => state.prefer,
    render: (mode: Mode) => {
      state.renders.push(mode);
      // The recorder answers any builder call through a proxy that its class type does not declare.
      return (new Element("div") as unknown as { id(value: string): Element }).id(`occupant-${id}`).child(`${id}:${mode}`);
    },
  };
}
const modes = (host: InstanceType<typeof DockHost>) =>
  Object.fromEntries(host.resolve().map(({ occupant: { id }, mode }: { occupant: { id: string }; mode: string }) => [id, mode]));
const ctx = { t: {}, placement: "activity" as const, width: 300, wake: () => {} };

describe("dock host v1", () => {
  test("occupants stack in order and an invisible one takes no space", () => {
    const host = new DockHost();
    host.register(occupant("later", 2));
    host.register(occupant("hidden", 1, { visible: false }));
    host.register(occupant("first", 0));
    expect(host.resolve().map(({ occupant: { id } }: { occupant: { id: string } }) => id)).toEqual(["first", "hidden", "later"]);
    expect(modes(host)).toEqual({ first: "expanded", hidden: "hidden", later: "expanded" });
    const stack = host.render(ctx) as Element;
    expect(stack.byId("rpc-dock").nodes.map(node => (node as Element).identifier)).toEqual(["occupant-first", "occupant-later"]);
  });

  test("with nothing visible the host renders nothing and reports itself as not shown", () => {
    const host = new DockHost();
    const only = occupant("a", 0, { visible: false });
    host.register(only);
    expect(host.render(ctx)).toBeNull();
    expect(host.shown).toBe(false);
    only.state.visible = true;
    expect(host.shown).toBe(true);
  });

  test("an occupant's own preference decides between expanded and a strip", () => {
    const host = new DockHost();
    const a = occupant("a", 0, { prefer: "strip" });
    host.register(a);
    expect(modes(host)).toEqual({ a: "strip" });
    a.state.prefer = "expanded";
    expect(modes(host)).toEqual({ a: "expanded" });
    a.state.prefer = undefined;
    expect(modes(host)).toEqual({ a: "expanded" });
  });

  test("a visible exclusive occupant turns normal ones into strips and keeps its own space", () => {
    const host = new DockHost();
    const normal = occupant("terminals", 0, { prefer: "expanded" });
    const form = occupant("form", 1, { priority: "exclusive", visible: false });
    host.register(normal);
    host.register(form);
    expect(modes(host)).toEqual({ terminals: "expanded", form: "hidden" });
    form.state.visible = true;
    expect(modes(host)).toEqual({ terminals: "strip", form: "expanded" });
    // The preference was never written: it comes back when the exclusive occupant goes.
    form.state.visible = false;
    expect(modes(host)).toEqual({ terminals: "expanded", form: "hidden" });
    normal.state.prefer = "strip";
    form.state.visible = true;
    expect(modes(host)).toEqual({ terminals: "strip", form: "expanded" });
    form.state.visible = false;
    expect(modes(host)).toEqual({ terminals: "strip", form: "hidden" });
  });

  test("an exclusive occupant ignores a preference for a strip", () => {
    const host = new DockHost();
    host.register(occupant("form", 0, { priority: "exclusive", prefer: "strip" }));
    expect(modes(host)).toEqual({ form: "expanded" });
  });

  test("the host says when a visible exclusive occupant is shown, so the view can give the stack more room", () => {
    const host = new DockHost();
    const form = occupant("form", 0, { priority: "exclusive" });
    host.register(occupant("terminals", 1));
    expect(host.exclusiveShown).toBe(false);
    host.register(form);
    expect(host.exclusiveShown).toBe(true);
    form.state.visible = false;
    expect(host.exclusiveShown).toBe(false);
  });

  test("only visible occupants are rendered, with the mode the host chose", () => {
    const host = new DockHost();
    const normal = occupant("terminals", 0);
    const form = occupant("form", 1, { priority: "exclusive" });
    const hidden = occupant("other", 2, { visible: false });
    for (const o of [normal, form, hidden]) host.register(o);
    host.render(ctx);
    expect(normal.state.renders).toEqual(["strip"]);
    expect(form.state.renders).toEqual(["expanded"]);
    expect(hidden.state.renders).toEqual([]);
  });

  test("an occupant learns that it is a strip only because an exclusive one is shown", () => {
    const host = new DockHost();
    const seen: { forced?: boolean }[] = [];
    const normal = { ...occupant("terminals", 0, { prefer: "strip" }), render: (_mode: string, c: { forced?: boolean }) => {
      seen.push(c);
      return new Element("div");
    } };
    const form = occupant("form", 1, { priority: "exclusive", visible: false });
    host.register(normal);
    host.register(form);
    host.render(ctx);
    form.state.visible = true;
    host.render(ctx);
    expect(seen.map(c => c.forced)).toEqual([false, true]);
    expect(host.snapshotForProbe().occupants.map(o => [o.id, o.forced]))
      .toEqual([["terminals", true], ["form", false]]);
  });

  test("with a budget the host gives each occupant the room left after the padding and the gaps", () => {
    const host = new DockHost();
    const rooms: unknown[] = [];
    for (const id of ["a", "b"]) {
      host.register({ ...occupant(id, id === "a" ? 0 : 1), render: (_mode: string, c: { height?: number }) => {
        rooms.push(c.height);
        return new Element("div");
      } });
    }
    host.render({ ...ctx, maxHeight: 400 });
    // 400 minus 8 above, 10 below and one gap of 8.
    expect(rooms).toEqual([374, 374]);
    rooms.length = 0;
    host.render(ctx);
    expect(rooms).toEqual([undefined, undefined]);
  });

  test("registering again replaces an occupant and the returned function removes only that one", () => {
    const host = new DockHost();
    const first = occupant("a", 0);
    const second = occupant("a", 0, { prefer: "strip" });
    const removeFirst = host.register(first);
    host.register(second);
    removeFirst();
    expect(modes(host)).toEqual({ a: "strip" });
  });

  test("in Chat the stack keeps the composer's reading column", () => {
    const host = new DockHost();
    host.register(occupant("a", 0));
    const chat = host.render({ ...ctx, placement: "chat" as const }) as Element;
    expect(chat.byId("rpc-dock-chat")).toBeDefined();
    expect(chat.byId("rpc-dock").styles.get("max_w")?.[0]).toBe(784);
    const activity = host.render(ctx) as Element;
    expect(() => activity.byId("rpc-dock-chat")).toThrow();
  });

  test("the probe lists every occupant with its mode and no content", () => {
    const host = new DockHost();
    host.register({ ...occupant("a", 0), probe: () => ({ count: 2 }) });
    host.register(occupant("b", 1, { visible: false }));
    expect(host.snapshotForProbe()).toEqual({ occupants: [
      { id: "a", order: 0, priority: "normal", mode: "expanded", visible: true, forced: false, count: 2 },
      { id: "b", order: 1, priority: "normal", mode: "hidden", visible: false, forced: false },
    ] });
  });
});
