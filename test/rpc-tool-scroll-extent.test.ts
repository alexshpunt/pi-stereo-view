import { expect, test } from "vitest";

// These two native elements expose measured widths, not their glyph counts.
// The test checks the renderer's layout contract; GPUI performs the actual shaping.
class NativeElement {
  nodes: NativeElement[] = [];
  styles = new Map<string, unknown>();
  constructor(readonly shapedWidth = 0) {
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
const { paintToolDetails }: {
  paintToolDetails(...args: unknown[]): NativeElement;
} = await import(rendererModule);

test.each([
  { kind: "chip", text: "/home/user/offline-fixture/workspace", shapedWidth: 234.5 },
  { kind: "terminal", text: "\x1b[31mFAIL\x1b[0m  report threshold requires a second sample\n保留色彩", shapedWidth: 308.2 },
])("scrolling a $kind to the end preserves the 8 DIP inset", ({ kind, text, shapedWidth }) => {
  const panelWidth = 160;
  const div = () => new NativeElement();
  const nativeText = () => new NativeElement(shapedWidth);
  const gpui = { div, v_flex: div, TextView: { html: nativeText }, AnsiRows: nativeText,
    Scrollbar: { horizontal: div } };
  const ctx = { theme: { surface: "#ffffff", foreground: "#1b1b1b" }, width: panelWidth - 8,
    fontSize: 13, monoSize: 11.5 };
  const block = { kind, text };
  const model = kind === "chip" ? { arguments: [block], output: [] } :
    { arguments: [], output: [block], title: "Command output" };
  const tree = paintToolDetails(gpui, { id: "call" }, { model, unfolded: new Set() }, ctx, String);
  const key = kind === "chip" ? "argument-0" : "output-0";
  const viewport = tree.findById(`rpc-tool-details-call/${key}/excerpt/scroll`)!;
  const panel = tree.findParentOf(viewport)!;
  const leftInset = -Number(panel.nodes[0]!.styles.get("left"));
  const rightPadding = Number(panel.styles.get("pr"));
  const viewportWidth = panelWidth - leftInset - rightPadding;
  const extent = viewport.nodes[0]!.renderWidth(viewportWidth) - viewportWidth;

  expect(viewport.styles.has("overflow_x_scroll")).toBe(true);
  expect(leftInset).toBe(8);
  expect(extent).toBeCloseTo(shapedWidth - viewportWidth);
  expect(panelWidth - (leftInset + shapedWidth - extent)).toBeCloseTo(leftInset);
});
