import { describe, expect, test, vi } from "vitest";
// @ts-expect-error The mod runs as JavaScript against Herdr's native host.
import { ChatWorkCopy } from "../herdr/mods/stereo-view/chat-work-copy.js";
import { Element, kit } from "./fixtures/rpc-gui-v2-renderer-host.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);

const theme = { muted: "muted", foreground: "foreground", hover: "hover", accent: "accent", border: "border", surface: "surface" };
const role = { family: "sans", sizeDip: 14, lineHeightDip: 20 };

function context() {
  const written: string[] = [];
  const pending: Promise<void>[] = [];
  const timers: (() => void)[] = [];
  return {
    written, timers,
    stop_propagation: vi.fn(),
    write_to_clipboard: (text: string) => written.push(text),
    timer: { after: (_ms: number, fn: () => void) => timers.push(fn) },
    spawn(fn: (cx: unknown) => Promise<void>) { pending.push(fn(this)); },
    async drain() { await Promise.all(pending.splice(0)); },
  };
}

describe("individual work copy controls", () => {
  test.each(["reasoning", "delivery"])("%s reserves the copy column and copies its full source", async kind => {
    const request = vi.fn(async () => ({ text: "Complete original\nsecond line" }));
    const copy = new ChatWorkCopy(() => ({ request }), () => {}, () => {});
    const member = { id: kind, sourceId: `${kind}-source`, kind, text: "clipped preview" };
    const render = (): Element => copy.item(member, kit.div().child("preview"), theme, 20);
    const id = `chat-item-copy-${kind}`;
    const row = render();
    const button = row.byId(id);
    const plate = row.nodes[1] as Element;
    expect(row.styles.get("pr")).toEqual([21]); // 22 DIP plate, inset 5, gap 4
    expect(plate.styles.get("right")).toEqual([-5]);
    expect(plate.styles.get("top")).toEqual([-1]);
    expect(button.styles.get("size")).toEqual([22]);
    expect(button.byId(id).nodes[0]).toMatchObject({ args: ["mods/stereo-view/icons/copy.svg"] });
    expect(button.styles.get("opacity")).toEqual([0]);
    expect(button.styles.get("focus")).toEqual([expect.objectContaining({ opacity: [1] })]);
    row.fire("on_hover", true);
    expect(render().byId(id).styles.get("opacity")).toEqual([1]);
    const cx = context();
    render().byId(id).fire("on_click", {}, cx);
    await cx.drain();
    expect(cx.stop_propagation).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith("copy", { id: `${kind}-source` });
    expect(cx.written).toEqual(["Complete original\nsecond line"]);
    render().fire("on_hover", false);
    expect(render().byId(id).styles.get("opacity")).toEqual([1]);
    cx.timers[0]();
    expect(render().byId(id).styles.get("opacity")).toEqual([0]);
  });

  test("tool copy exposes formats by context menu and loads complete source lazily", async () => {
    const source = JSON.stringify({ args: { command: "printf 'complete command'" }, details: { output: "full output" } });
    const request = vi.fn(async (_op: string, { offset }: { offset: number }) => ({ text: source.slice(offset, offset + 13), total: source.length }));
    const copy = new ChatWorkCopy(() => ({ request }), () => {}, () => {});
    const row = { id: "bash", kind: "tool", name: "bash", hint: "clipped" };
    const render = (visible = false): Element => copy.tool(row, theme, role, visible);
    const id = "chat-tool-copy-bash";
    expect(render().byId(id).styles.get("opacity")).toEqual([0]);
    expect(render(true).byId(id).styles.get("opacity")).toEqual([1]);
    expect(request).not.toHaveBeenCalled();
    const cx = context();
    render().byId(id).fire("on_key_down", { key: "F10", modifiers: { shift: true } }, cx);
    const menu = render();
    expect(menu.byId(id).styles.get("opacity")).toEqual([1]);
    expect(menu.byId(`${id}-main`)).toBeDefined();
    expect(menu.byId(`${id}-output`)).toBeDefined();
    menu.byId(`${id}-output`).fire("on_click", {}, cx);
    await cx.drain();
    expect(cx.written).toEqual(["full output"]);
    expect(request.mock.calls.length).toBeGreaterThan(1);
    expect(request).toHaveBeenNthCalledWith(1, "copy-tool", { id: "bash", offset: 0 });
    expect(render().byId(id).styles.get("opacity")).toEqual([1]);
    cx.timers[0]();
    const direct = context();
    render(true).byId(id).fire("on_click", {}, direct);
    await direct.drain();
    expect(direct.written).toEqual(["printf 'complete command'"]);
  });
});
