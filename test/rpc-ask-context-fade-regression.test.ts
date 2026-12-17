import { describe, expect, test, vi } from "vitest";
import { Element, defaultTypography, renderInHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
// @ts-expect-error The native mod ships as JavaScript.
import { contextViewport } from "../herdr/mods/stereo-view/rpc-ask-context-viewport.js";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

describe("question context overflow cues", () => {
  test("a line-height fade marks each edge with more context, and fitting context has no fade", () => {
    const lineHeight = defaultTypography.roles["chat.body"].lineHeightDip as number;
    let offset = 0;
    let contentHeight = 500;
    const ctx = {
      t: { background: "#fff", foreground: "#000", muted: "#777" },
      flow: { flowId: "flow" }, controller: { after: (_delay: number, fn: () => void) => fn(), wake: () => {} },
      contextScroll: {
        offset: () => ({ x: 0, y: offset }),
        viewport_size: () => ({ width: 300, height: 100 }),
        content_size: () => ({ width: 300, height: contentHeight }),
      },
      typography: defaultTypography, lineHeight, palette: { form: "#eee" }, ring: { accent: "#000" },
      text: () => new Element("div"), track: (element: Element) => element, peekMeasureId: (id: string) => id,
      paintOverflowFade: (_color: string, start: boolean) => new Element("fade", [start]),
    };
    const render = () => renderInHost(() => contextViewport(ctx, { id: "q", context: "Context" }, "reader") as Element);
    const fades = () => [...render().walk()].filter(node => node.kind === "fade");

    let edges = fades();
    expect(edges.map(node => node.args[0])).toEqual([false]);
    expect(edges[0].styles.get("h")).toEqual([lineHeight]);

    offset = 200;
    edges = fades();
    expect(edges.map(node => node.args[0])).toEqual([true, false]);
    expect(edges.map(node => node.styles.get("h"))).toEqual([[lineHeight], [lineHeight]]);

    offset = 400;
    expect(fades().map(node => node.args[0])).toEqual([true]);
    offset = 0;
    contentHeight = 100;
    expect(fades()).toHaveLength(0);
  });
});
