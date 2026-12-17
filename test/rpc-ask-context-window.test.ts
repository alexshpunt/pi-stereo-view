import { defaultTypography, type Element } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import { afterEach, describe, expect, test, vi } from "vitest";
import { setOldTextViewBridge } from "./fixtures/rpc-gui-v2-renderer-host.ts";

const app = vi.hoisted(() => ({ opened: [] as any[], closed: [] as number[], next: 1 }));
vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => {
  const { defaultTypography } = await import("./fixtures/rpc-gui-v2-renderer-host.ts");
  return {
    openOverlay: (spec: any) => { const id = app.next++; app.opened.push({ id, spec }); return id; },
    closeOverlay: (id: number) => { app.closed.push(id); },
    props: () => undefined,
    settings: () => ({ zoom: 1 }),
    typography: () => defaultTypography,
    theme: () => ({ background: "#ffffff", foreground: "#111111", muted: "#777777", border: "#dddddd", accent: "#1f62d0", hover: "#0000000c" }),
    uiPixels: (n: number) => n,
  };
});

// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { createWindowKit, windowKitCopy } from "../herdr/mods/stereo-view/rpc-window-kit.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import * as ctxWindow from "../herdr/mods/stereo-view/rpc-ask-context-window.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { ContextLoader, MAX_CONTEXT } from "../herdr/mods/stereo-view/rpc-ask-context.js";

const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index} of the context`).join("\n");
const QUESTION = (extra = {}) => ({ id: "q", label: "Print run", prompt: "Confirm?", type: "single", options: [], context: lines(3), ...extra });
const FLOW = (question: any, flowId = "f1") => ({ flowId, questions: [question] });
let currentKit: ReturnType<typeof createWindowKit>;
afterEach(() => { currentKit?.dispose(); setOldTextViewBridge(false); });

function setup(question: any, call: (name: string, fields: any) => Promise<any> = async () => null) {
  app.opened.length = 0; app.closed.length = 0; app.next = 1;
  const flow = FLOW(question);
  let current: any = flow;
  const wake = vi.fn();
  const loader = new ContextLoader({ call, wake });
  const kit = createWindowKit({
    mod: "stereo-view", viewport: () => ({ w: 1280, h: 800 }), form: () => ({ l: 760, t: 440, r: 1272, b: 740 }),
    notify: () => {}, later: () => {},
  });
  currentKit = kit;
  ctxWindow.defineContextWindow(kit, {
    flow: () => current, loader, typography: () => defaultTypography, wake,
  });
  const jobs: Array<() => void> = [];
  const copy = () => {
    const { id, spec } = app.opened.at(-1)!;
    return windowKitCopy({
      focus_handle: () => ({ focus: vi.fn(), release: vi.fn() }), notify: vi.fn(),
      timer: { after: (_ms: number, job: () => void) => jobs.push(job) },
    }, { ...spec.props, overlay: id });
  };
  const flushLayout = () => { for (let i = 0; jobs.length && i < 400; i++) jobs.shift()!(); };
  return { kit, flow, loader, copy, flushLayout, end: () => { current = undefined; } };
}

const textOf = (element: any) => element.snapshotLines().join("\n");

describe("the context window", () => {
  test("Open toggles it: a second Open closes it, and it is shown for that question only", () => {
    const { kit, flow } = setup(QUESTION());
    const question = flow.questions[0];
    expect(ctxWindow.isShown(kit, "f1", "q")).toBe(false);
    expect(ctxWindow.toggleContext(kit, flow, question, {})).toBe(true);
    expect(ctxWindow.isShown(kit, "f1", "q")).toBe(true);
    expect(app.opened).toHaveLength(1);
    expect(app.opened[0].spec.props).toMatchObject({ kitWindow: "context" });
    expect(ctxWindow.toggleContext(kit, flow, question, {})).toBe(false);
    expect(ctxWindow.isShown(kit, "f1", "q")).toBe(false);
  });

  test("Markdown contexts use the native reply renderer rather than raw source rows", () => {
    const source = "# Heading\n\n| A | B |\n| --- | --- |\n| one | two |";
    for (const contextSource of [undefined, { kind: "file", name: "brief.md" }]) {
      const { kit, flow, copy } = setup(QUESTION({ context: source, contextSource }));
      ctxWindow.toggleContext(kit, flow, flow.questions[0], {});
      const view = ctxWindow.buildContext(copy(), kit);
      const markdown = [...view.walk()].find(node => node.kind === "TextView.markdown");
      expect(markdown?.args[1]).toBe(source);
      expect(markdown?.styles.get("scrollable")).toEqual([true]);
      expect(markdown?.styles.get("pr")).toEqual([28]);
      expect(markdown?.styles.get("focus_ring_color")).toEqual(["#1f62d0"]);
    }
  });

  test("literal context rows leave the overlay track outside their content", () => {
    const { kit, flow, copy } = setup(QUESTION({ contextSource: { kind: "file", name: "data.txt" } }));
    ctxWindow.toggleContext(kit, flow, flow.questions[0], {});
    const view = ctxWindow.buildContext(copy(), kit);
    const content = view.byId("kc-list-content");
    expect(content.styles.get("pr")).toEqual([16]);
    expect([...content.walk()].some(node => node.kind === "v_virtual_list")).toBe(true);
    expect([...view.walk()].some(node => node.kind === "Scrollbar.vertical")).toBe(true);
  });

  test("literal context wraps before the track rather than underneath it", () => {
    const source = "x".repeat(53);
    const { kit, flow, copy, flushLayout } = setup(QUESTION({ context: source, contextSource: { kind: "file", name: "data.txt" } }));
    ctxWindow.toggleContext(kit, flow, flow.questions[0], {});
    const window = copy();
    const initial = ctxWindow.buildContext(window, kit);
    const probe = [...initial.walk()].find(node => String(node.identifier).startsWith("kc-probe/"))!;
    probe.fire("on_size_change", { width: 400 * defaultTypography.zoom }); // 10 DIP per character
    ctxWindow.buildContext(window, kit);
    flushLayout();
    const view: Element = ctxWindow.buildContext(window, kit);
    const rows = [...view.walk()].filter(node => node.styles.has("whitespace_nowrap"))
      .flatMap(node => node.nodes.filter((child): child is string => typeof child === "string" && child.includes("x")));
    // 560 DIP window, less 12 DIP on each side and a 16 DIP track: 52 cells.
    expect(rows).toEqual(["x".repeat(52), "x"]);
  });

  test("older Apps open Markdown context with the original scrollable rows", () => {
    setOldTextViewBridge(true);
    const source = "# Heading\n\n" + lines(100);
    const { kit, flow, copy, flushLayout } = setup(QUESTION({ context: source }));
    ctxWindow.toggleContext(kit, flow, flow.questions[0], {});
    const window = copy();
    ctxWindow.buildContext(window, kit);
    flushLayout();
    const view = ctxWindow.buildContext(window, kit);
    expect([...view.walk()].some(node => node.kind === "v_virtual_list")).toBe(true);
    expect(textOf(view)).toContain("line 99 of the context");
  });

  test("a file context also identifies its basename in the floating window title", () => {
    const { kit, flow, copy } = setup(QUESTION({ contextSource: { kind: "file", name: "brief.txt" } }));
    ctxWindow.toggleContext(kit, flow, flow.questions[0], {});
    expect(textOf(copy().render())).toContain("Print run · Context");
    const frame = copy().render().byId("kw-context-frame");
    expect(frame.styles.get("role")).toEqual(["dialog"]);
    expect(frame.styles.get("accessibility_label")).toEqual(["Print run · Context"]);
    expect(kit.shared.defs.context.titleRole).toBe("dialog");
    expect(kit.shared.defs.context.titleDetail()).toBe("brief.txt");
  });

  test("opening a different question replaces the dialog without restoring focus to the old opener", () => {
    const { kit, flow } = setup(QUESTION());
    const [first] = flow.questions;
    const second = QUESTION({ id: "second", label: "Stock" });
    flow.questions.push(second);
    const focus = vi.fn();
    ctxWindow.toggleContext(kit, flow, first, { opener: { focus } });
    ctxWindow.toggleContext(kit, flow, second, {});
    expect(app.closed).toEqual([1]);
    expect(app.opened).toHaveLength(2);
    expect(focus).not.toHaveBeenCalled();
    expect(ctxWindow.isShown(kit, "f1", "second")).toBe(true);
  });

  test("it closes by itself when its flow is gone", () => {
    const { kit, flow, end } = setup(QUESTION());
    ctxWindow.toggleContext(kit, flow, flow.questions[0], {});
    end();
    ctxWindow.closeContextIfGone(kit);
    expect(kit.isOpen(ctxWindow.CONTEXT_KIND)).toBe(false);
  });

  test("the whole context is laid out in rows; a clipped one is read in pages and the window says what it is doing", async () => {
    const full = lines(2000);
    const inline = full.slice(0, 8192);
    const pages: number[] = [];
    const call = async (name: string, fields: any) => {
      expect(name).toBe("context");
      pages.push(fields.offset);
      return { text: full.slice(fields.offset, fields.offset + fields.limit), from: fields.offset, to: fields.offset + fields.limit, total: full.length };
    };
    const { kit, flow, loader, copy, flushLayout } = setup(QUESTION({ context: inline, contextClipped: true, contextLength: full.length }), call);
    ctxWindow.toggleContext(kit, flow, flow.questions[0], {});
    const view = copy();
    const first = ctxWindow.buildContext(view, kit);
    expect(textOf(first)).toMatch(/Loading the rest/);
    for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0));
    expect(pages[0]).toBe(inline.length);
    expect(loader.entry(flow, flow.questions[0]).text).toBe(full);
    flushLayout();
    const done = textOf(ctxWindow.buildContext(view, kit));
    expect(done).not.toMatch(/Loading the rest/);
    expect(done).toMatch(/line 1999 of the context/);
  });

  test("a failed page shows its error with Retry; Retry reads again from where it stopped", async () => {
    const full = lines(1000);
    let fail = true;
    const call = async (_name: string, fields: any) => fail ? null
      : { text: full.slice(fields.offset, fields.offset + fields.limit), from: fields.offset, to: fields.offset + fields.limit, total: full.length };
    const { kit, flow, loader, copy } = setup(QUESTION({ context: full.slice(0, 8192), contextClipped: true, contextLength: full.length }), call);
    ctxWindow.toggleContext(kit, flow, flow.questions[0], {});
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    const view = textOf(ctxWindow.buildContext(copy(), kit));
    expect(view).toMatch(/could not be read/);
    expect(view).toMatch(/Retry/);
    fail = false;
    loader.retry(flow, flow.questions[0]);
    for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0));
    expect(loader.entry(flow, flow.questions[0]).state).toBe("done");
  });

  test("a context longer than the window keeps says so", () => {
    const total = MAX_CONTEXT + 5000;
    const { kit, flow, loader, copy, flushLayout } = setup(QUESTION({ context: "x".repeat(MAX_CONTEXT), contextClipped: true, contextLength: total, contextSource: { kind: "file", name: "large.txt" } }));
    const entry = loader.entry(flow, flow.questions[0]);
    expect(loader.isTruncated(entry)).toBe(true);
    ctxWindow.toggleContext(kit, flow, flow.questions[0], {});
    const view = copy();
    expect(textOf(ctxWindow.buildContext(view, kit))).toMatch(/Laying out the context/);
    flushLayout();
    expect(textOf(ctxWindow.buildContext(view, kit))).toMatch(/Showing the first/);
  });

  test("a window whose question is gone says so instead of drawing nothing", () => {
    const { kit, flow, copy, end } = setup(QUESTION());
    ctxWindow.toggleContext(kit, flow, flow.questions[0], {});
    end();
    expect(textOf(ctxWindow.buildContext(copy(), kit))).toMatch(/no longer available/);
  });
});
