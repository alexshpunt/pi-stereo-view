import { expect, test } from "vitest";

// These two native elements expose measured widths, not their glyph counts.
// The test checks the renderer's layout contract; GPUI performs the actual shaping.
class NativeElement {
  nodes: NativeElement[] = [];
  styles = new Map<string, unknown>();
  readonly shapedWidth: number;
  constructor(shapedWidth = 0) {
    this.shapedWidth = shapedWidth;
    return new Proxy(this, {
      get(node, property, receiver) {
        if (property in node) return Reflect.get(node, property, receiver);
        return (value?: unknown) => {
          node.styles.set(String(property), value);
          return receiver;
        };
      },
    });
  }

  child(child: unknown) {
    if (child instanceof NativeElement) this.nodes.push(child);
    return this;
  }

  children(children: NativeElement[]) {
    this.nodes.push(...children);
    return this;
  }

  when(condition: unknown, apply: (node: NativeElement) => NativeElement) {
    return condition ? apply(this) : this;
  }

  renderWidth(viewport: number): number {
    const minimum = Number(this.styles.get("min_w") ?? 0);
    const fillsViewport = this.styles.has("w_full") || this.styles.has("min_w_full");
    const intrinsic = Math.max(this.shapedWidth, ...this.nodes.map(child => child.renderWidth(0)));
    return Math.max(minimum, fillsViewport ? viewport : 0, intrinsic);
  }

  findParentOf(child: NativeElement): NativeElement | undefined {
    if (this.nodes.includes(child)) return this;
    return this.nodes.flatMap(node => node.findParentOf(child) ?? [])[0];
  }

  findById(id: string): NativeElement | undefined {
    if (this.styles.get("id") === id) return this;
    return this.nodes.flatMap(node => node.findById(id) ?? [])[0];
  }
}

const rendererModule = "../herdr/mods/stereo-view/tool-renderers/render.js";
const { paintToolBlock }: {
  paintToolBlock(...args: unknown[]): NativeElement;
} = await import(rendererModule);

test.each([
  { kind: "chip", text: "/home/user/offline-fixture/workspace", shapedWidth: 234.5 },
  { kind: "terminal", text: "\x1b[31mFAIL\x1b[0m  report threshold requires a second sample\n保留色彩", shapedWidth: 308.2 },
])("scrolling a $kind to the end preserves the shaped extent and 8 DIP plate inset", ({ kind, text, shapedWidth }) => {
  const panelWidth = 160;
  const div = () => new NativeElement();
  const nativeText = () => new NativeElement(shapedWidth);
  const ansiOptions: { clipRows?: boolean }[] = [];
  const gpui = { div, v_flex: div, TextView: { html: nativeText, markdown: nativeText },
    AnsiRows: (_rows: string[], options: { clipRows?: boolean }) => {
      ansiOptions.push(options);
      return nativeText();
    },
    Scrollbar: { horizontal: div } };
  const ctx = { theme: { surface: "#ffffff", foreground: "#1b1b1b" }, width: panelWidth,
    fontSize: 13, monoSize: 11.5 };
  const tree = paintToolBlock(gpui, { id: "call" }, { kind, text }, "result", ctx, String);
  const viewport = tree.findById("rpc-tool-details-call/result")!;
  const clip = tree.findParentOf(viewport)!;
  const rails = tree.findParentOf(clip)!;
  const panel = tree.findParentOf(rails)!;
  const inset = Number(panel.styles.get("px"));
  const lane = Number(rails.styles.get("pr"));
  const viewportWidth = panelWidth - 2 * inset - lane;
  const content = viewport.nodes[0]!;
  const extent = content.renderWidth(viewportWidth) - viewportWidth;

  expect(viewport.styles.has("overflow_x_scroll")).toBe(true);
  if (kind === "terminal") expect(ansiOptions).toMatchObject([{ clipRows: true }]);
  expect(content.styles.has("w_auto")).toBe(true);
  expect(content.styles.has("min_w_full")).toBe(true);
  expect(inset).toBe(8);
  expect(extent).toBeCloseTo(shapedWidth - viewportWidth);
  expect(panelWidth - lane - (inset + shapedWidth - extent)).toBeCloseTo(inset);
});
