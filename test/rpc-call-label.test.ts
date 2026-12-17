import { expect, test } from "vitest";
import { detailColors } from "../herdr/mods/stereo-view/tool-renderers/presentation.js";
// @ts-expect-error The Herdr mod is plain JavaScript.
import { callDisclosureLabel, callLabelHeight, paintCallLabel } from "../herdr/mods/stereo-view/tool-renderers/call-label.js";
import { RpcPreviewHistory, type ToolRow } from "../src/rpc-preview-history.ts";
import { nestedHeaders, terminalPayload, toolCallHeader } from "../src/rpc-tool-specialties.ts";

// Record the native renderer's element and style requests without a GPUI host.
class Element {
  readonly children: (Element | string)[] = [];
  readonly styles: Record<string, unknown> = {};
  constructor() {
    return new Proxy(this, {
      get: (target, key, receiver) => {
        if (typeof key !== "string" || key in target) return Reflect.get(target, key, receiver);
        return (value?: unknown) => {
          target.styles[key] = value ?? true;
          return receiver;
        };
      },
    });
  }
  child(node: Element | string) { this.children.push(node); return this; }
  when(condition: boolean, update: (node: Element) => Element) { return condition ? update(this) : this; }
  text(): string { return this.children.map(node => typeof node === "string" ? node : node.text()).join(""); }
  find(text: string): Element | undefined {
    if (this.children.includes(text)) return this;
    for (const child of this.children) {
      if (typeof child === "string") continue;
      const found = child.find(text);
      if (found) return found;
    }
  }
}
const el = () => new Element();
const theme = { background: "#ffffff", foreground: "#17171a", surface: "#f6f6f6", muted: "#69696b", danger: "#aa2332", ansi2: "#376947" };
const wide = { theme, width: 440, fontFamily: "UI", fontSize: 14, monoFamily: "Mono", monoSize: 13, callHeight: 26 };
// Available label widths after the clock and fold have been allocated, not pane widths.
const narrow = { ...wide, width: 146 };
type LabelContext = typeof wide & { showDuration?: boolean; firstLineEndInset?: number; firstLineActionOverlay?: number; textBaselines?: boolean };
test("capable hosts align call name, metadata, and hint on one baseline while older hosts keep their layout", () => {
  const row = { name: "bash", status: "failed", durationMs: 182, exitCode: 4, hint: "run command" };
  const role = { family: "UI", sizeDip: 14, weight: 400, lineHeightDip: 20, lineHeight: null };
  const ctx = { ...wide, toolName: role, toolHint: { ...role, family: "Mono" }, metaRole: { ...role, sizeDip: 12 }, singleLine: true };
  const modern = render(row, { ...ctx, textBaselines: true });
  const old = render(row, { ...ctx, textBaselines: false });
  const modernName = modern.find("bash")!;
  const modernHint = modern.find("run command")!;
  const modernMetric = modern.find("182 ms")!;
  const oldHint = old.find("run command")!;
  function path(root: Element, target: Element): Element[] | undefined {
    if (root === target) return [root];
    for (const child of root.children) {
      if (typeof child === "string") continue;
      const suffix = path(child, target);
      if (suffix) return [root, ...suffix];
    }
  }
  const namePath = path(modern, modernName)!;
  const hintPath = path(modern, modernHint)!;
  const metricPath = path(modern, modernMetric)!;
  const shared = namePath.filter((node, i) => hintPath[i] === node && metricPath[i] === node).at(-1)!;
  expect(shared.styles.items_baseline).toBe(true);
  expect(metricPath.slice(metricPath.indexOf(shared) + 1, -1).every(node => node.styles.items_baseline)).toBe(true);
  expect(modernHint.styles.top).toBeUndefined();
  expect(oldHint.styles.top).toBe(1);
});
const render = (row: object, ctx: LabelContext = wide) => paintCallLabel({ div: el, h_flex: el, v_flex: el }, row, {
  ...ctx, paintCallStatus: (color: string) => el().child(color),
}) as Element;

function replayRemoteBash(isError: boolean, exitCode: number): ToolRow {
  const history = new RpcPreviewHistory();
  history.commit({ leafId: "result", entries: [
    { id: "call", parentId: null, type: "message", message: { role: "assistant", content: [
      { type: "toolCall", id: "fixture-remote_bash", name: "remote_bash", arguments: { command: "npm run inspect" } },
    ] } },
    { id: "result", parentId: "call", type: "message", message: { role: "toolResult", toolName: "remote_bash",
      toolCallId: "fixture-remote_bash", isError, details: { status: isError ? "failed" : "completed", elapsedMs: 182, exitCode } } },
  ] });
  const row = history.rows()[0];
  if (row?.kind !== "tool") throw new Error("Expected a saved call row");
  return row;
}

const mono = { font_family: wide.monoFamily, text_size: wide.monoSize };
const metricStyle = (color: string) => ({ ...mono, text_color: color });
const header = (row: ToolRow) => ({ id: row.id, name: row.name, ...toolCallHeader(row) });

test("the same failed saved call keeps its status and exit at wide and narrow, including under Code mode", () => {
  const row = replayRemoteBash(true, 4);
  const top = header(row);
  const nested = nestedHeaders({ root: "script", calls: [{ ...row, parent: "script" }] })[0]!;
  const danger = detailColors(theme, theme.surface).dangerText;
  expect(top).toMatchObject({ status: "failed", exitCode: 4, durationMs: 182 });
  expect(nested).toMatchObject(top);

  for (const call of [top, nested]) {
    const inline = render(call, wide);
    expect(callLabelHeight(call, wide)).toBe(wide.callHeight);
    expect(inline.children).toHaveLength(1);
    expect(inline.text()).not.toContain("Failed");

    const stacked = render(call, narrow);
    expect(callLabelHeight(call, narrow)).toBeGreaterThan(narrow.callHeight);
    expect(stacked.children).toHaveLength(2);
    expect((stacked.children[0] as Element).text()).not.toContain("exit");
    expect((stacked.children[1] as Element).text()).toBe("182 ms · exit 4");
    expect((stacked.children[1] as Element).styles.pl).toBe(14);

    for (const painted of [inline, stacked]) {
      expect(painted.find(theme.danger)).toBeDefined();
      expect(painted.find("exit 4")?.styles).toMatchObject(metricStyle(danger));
      expect(painted.find("182 ms")?.styles).toMatchObject(metricStyle(theme.muted));
    }
    expect(callDisclosureLabel(call, false)).toContain("Failed · 182 ms · exit 4");
  }
});

test("an explicit older nonzero exit fixes a stale success state in top-level and grouped nested headers", () => {
  const row = replayRemoteBash(false, 4);
  const other = { ...replayRemoteBash(false, 0), id: "other" };
  expect(header(row)).toMatchObject({ status: "failed", exitCode: 4 });
  expect(terminalPayload(row)).toMatchObject({ status: "failed", exitCode: 4 });
  expect(nestedHeaders({ root: "script", calls: [{ ...row, parent: "script" }, { ...other, parent: "script" }] }))
    .toMatchObject([{ status: "failed", count: 2 }, { status: "failed", exitCode: 4 }, { status: "completed", exitCode: 0 }]);
});

test("duration-only calls wrap rather than dropping the duration, and respect the duration setting", () => {
  const row = header({ id: "chart", kind: "tool", name: "render_chart", status: "completed", args: { path: "inventory.svg" }, durationMs: 132 });
  expect(render(row, wide).children).toHaveLength(1);
  expect(render(row, wide).find("132 ms")?.styles).toMatchObject(metricStyle(theme.muted));
  const stacked = render(row, narrow);
  expect(stacked.children).toHaveLength(2);
  expect(callLabelHeight(row, narrow)).toBeGreaterThan(narrow.callHeight);
  expect((stacked.children[0] as Element).text()).toContain("render_chart");
  expect((stacked.children[1] as Element).text()).toBe("132 ms");
  expect((stacked.children[1] as Element).styles.pl).toBe(14);
  expect(stacked.find("132 ms")?.styles).toMatchObject(metricStyle(theme.muted));
  expect(callLabelHeight(row, { ...narrow, showDuration: false })).toBe(narrow.callHeight);
  expect(render(row, { ...narrow, showDuration: false }).text()).not.toContain("132 ms");
});

test("first-line action space does not eat the metric line, and exit zero is neutral", () => {
  const row = header(replayRemoteBash(false, 0));
  const reserved = 32;
  const ctx = { ...narrow, width: 218, firstLineEndInset: reserved };
  expect(callLabelHeight(row, { ...ctx, firstLineEndInset: 0 })).toBe(wide.callHeight);
  expect(callLabelHeight(row, ctx)).toBeGreaterThan(wide.callHeight);
  const [first, second] = render(row, ctx).children as Element[];
  expect(first.styles.pr).toBe(reserved);
  expect(second.styles.pr).toBeUndefined();
  expect(second.find("exit 0")?.styles).toMatchObject(metricStyle(theme.muted));
});
test("hover reserves real argument space without moving the wrapped metrics", () => {
  const row = header(replayRemoteBash(true, 4));
  const resting = { ...narrow, width: 218, firstLineActionOverlay: 58 };
  const hovered = { ...narrow, width: 218, firstLineEndInset: 58 };
  expect(callLabelHeight(row, resting)).toBe(callLabelHeight(row, hovered));
  const [rest, restMetrics] = render(row, resting).children as Element[];
  const [hot, hoverMetrics] = render(row, hovered).children as Element[];
  expect(rest.styles.pr).toBeUndefined();
  expect(hot.styles.pr).toBe(58);
  expect(hoverMetrics.text()).toBe(restMetrics.text());
});

test("a narrow finished ask wraps a single ellipsizing status line away from its actions", () => {
  const row = { name: "ask_user", status: "completed", askStatus: "cancelled", durationMs: 11_000, hint: "Greenhouse opening plan" };
  const ctx = { ...narrow, firstLineEndInset: 52 };
  const [name, metrics] = render(row, ctx).children as Element[];
  expect(name.styles.pr).toBe(52);
  expect(metrics.find("11.0 s cancelled · Greenhouse opening plan")?.styles).toMatchObject({ min_w: 0, pr: 4, truncate: true });
  expect(callDisclosureLabel(row, true)).toContain("11.0 s · cancelled · Greenhouse opening plan");
});
