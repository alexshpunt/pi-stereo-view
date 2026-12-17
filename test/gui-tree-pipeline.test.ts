import { describe, expect, it } from "vitest";
import { GuiTree } from "../src/gui-tree.ts";
import { CompactTool } from "../src/compact-tools.ts";
import { Markdown, Text } from "@earendil-works/pi-tui";
import { TreeClient } from "../herdr/mods/stereo-view/tree-client.js";
import { TreeModel } from "../herdr/mods/stereo-view/tree-model.js";
import { TreeLayout, imageBox, imageCols, imageRows } from "../herdr/mods/stereo-view/tree-layout.js";
import { GuiImages, imageSize } from "../src/gui-images.ts";
import { TreeView } from "../herdr/mods/stereo-view/tree-view.js";
import { TreeSearch } from "../herdr/mods/stereo-view/tree-search.js";
import { cellWidth, wrapAscii, wrapGeneral, wrapRows } from "../herdr/mods/stereo-view/wrap.js";
import { styleMarkdown } from "../herdr/mods/stereo-view/md-style.js";

class UserMessageComponent { text: string; constructor(text: string) { this.text = text; } render() { return [this.text]; } }
class BashExecutionComponent { command: string; outputLines: string[]; constructor(command: string, outputLines: string[]) { this.command = command; this.outputLines = outputLines; } render() { return ["$ " + this.command]; } }

/** A native index with the surface GuiTree reads: entries() and beginFrame(). */
function fakeIndex(sources: object[]) {
  const entries = sources.map(source => ({
    source, owner: source, component: source, spacing: [], compact: false,
    kind: source instanceof BashExecutionComponent ? "shell" : "dialogue",
    search: () => ({}),
  }));
  return { beginFrame() {}, entries: () => entries, set(next: object[]) { sources = next; } } as never;
}
/** Pi's tree and the mod's client joined by an in-memory stream, in the shape of herdr-app's `spawnStream`. */
function connect(tree: GuiTree, pane: "chat" | "activity" | "combined" = "chat") {
  const stream = tree.open(pane);
  const lines: ((line: string) => void)[] = [];
  const out = (messages: unknown) => { for (const message of Array.isArray(messages) ? messages : [messages]) lines.forEach(cb => cb(JSON.stringify(message))); };
  const spawnStream = () => ({
    onLine: (cb: (line: string) => void) => lines.push(cb), onExit: () => {}, kill: () => {},
    write: (line: string) => {
      const request = JSON.parse(line);
      if (request.op === "get") out(stream.bodies(request.rq, request.ids, request.full !== false));
      else if (request.op === "counterpart") out(stream.counterpart(request.rq, request.id));
      else if (request.op === "replyMarkdown") out(stream.replyMarkdown(request.rq, request.id));
      else if (request.op === "rows") out(stream.rows(request.rq, request.id, request.width));
      else if (request.op === "resync") out(stream.snapshot());
      else if (request.op === "cols") for (const chunk of stream.heightChunks(request.cols, 2)) out(chunk);
    },
  });
  const client = new TreeClient(spawnStream, { socket: "unused", pane });
  client.start();
  out(stream.snapshot());
  return { client, stream, out, push: () => { const delta = stream.delta(); if (delta) out(delta); return delta; } };
}

it("serves the current assistant Markdown separately from the rendered rows", async () => {
  const theme = { heading: (s: string) => s } as never;
  const sourceText = "# Original **heading**\n\n```ts\nconst π = 3;\n```";
  const markdown = new Markdown(sourceText, 0, 0, theme);
  class AssistantMessageComponent {
    contentContainer: { children: (Markdown | Text)[] } = { children: [markdown] };
    render() { return ["A different native display row"]; }
  }
  const assistant = new AssistantMessageComponent();
  const user = new UserMessageComponent("# User input");
  const entries = [user, assistant].map(source => ({
    source, owner: source, component: source, spacing: [], compact: false,
    kind: "dialogue", search: () => ({}),
  }));
  const index = { beginFrame() {}, entries: () => entries } as never;
  for (const pane of ["chat", "combined"] as const) {
    markdown.setText(sourceText);
    assistant.contentContainer.children = [markdown];
    const { client, push } = connect(new GuiTree(() => index), pane);
    const [question, answer] = client.model.items;
    expect(await client.replyMarkdown(question.id)).toBeNull();
    expect(await client.replyMarkdown(answer.id)).toEqual({ markdown: sourceText });

    markdown.setText(sourceText + "\n\nNext chunk.");
    push();
    expect(await client.replyMarkdown(answer.id)).toEqual({ markdown: sourceText + "\n\nNext chunk." });

    markdown.setText("x".repeat(65_537));
    push();
    expect(await client.replyMarkdown(answer.id)).toBeNull();

    markdown.setText(sourceText);
    assistant.contentContainer.children.push(new Text("Diagnostic"));
    push();
    expect(await client.replyMarkdown(answer.id)).toBeNull();
  }
});

it("streams native projected rows and invokes the native disclosure action", () => {
  const source = new UserMessageComponent("body");
  const entry = { source, owner: source, component: source, spacing: [], compact: true, kind: "tool", search: () => ({}) } as any;
  let expanded = false;
  const component = new CompactTool(() => ({ name: "read", status: "success", args: {} }), () => ({ fg: (_: string, text: string) => text }) as any,
    { count: () => 2, expanded: () => expanded, toggle: () => { expanded = !expanded; } });
  const node = { kind: "group" as const, source: source as any, entry, component, depth: 0, turn: 1 };
  const index = fakeIndex([source]);
  const tree = new GuiTree(() => index, () => 80, () => "", () => [node]);
  const stream = tree.open("activity");
  const snapshot = stream.snapshot()[0];
  expect(snapshot.t).toBe("snap");
  if (snapshot.t !== "snap") throw new Error("expected snapshot");
  expect(snapshot.items).toHaveLength(1);
  expect(snapshot.items[0]).toMatchObject({ k: "tool-header", m: { name: "read", count: 2, expanded: false, depth: 0 } });
  expect(stream.activate(snapshot.items[0].id)).toBe(true);
  const delta = stream.delta();
  expect(delta?.[0]).toMatchObject({ t: "delta", items: [{ m: { expanded: true } }] });
  expect(stream.activate("missing")).toBe(false);
});

it("streams the clock and recorded usage with a message", () => {
  const source = new UserMessageComponent("hello");
  const index = fakeIndex([source]) as any;
  index.entries = () => [{ source, owner: source, component: source, spacing: [], compact: false,
    kind: "dialogue", search: () => ({}), modelUsage: () => ({ input: 42, output: 9 }) }];
  const tree = new GuiTree(() => index, () => 80, () => "12:34:56");
  const { client } = connect(tree);
  expect(client.model.items[0].m).toMatchObject({ clock: "12:34:56", usage: "↑42 ↓9" });
});

it("streams the same compact tool description as the terminal", () => {
  const source = { render: () => [] };
  const entry = { source, owner: source, component: source, spacing: [], compact: true, kind: "tool", search: () => ({}),
    tool: () => ({ name: "bash", args: { command: "echo hello\nworld" }, status: "success" }) };
  const index = { beginFrame() {}, entries: () => [entry] } as never;
  const { client } = connect(new GuiTree(() => index), "activity");
  expect(client.model.items[0].m?.description).toBe("echo hello world");
});

it("updates an older message when its clock becomes available", () => {
  const sources = Array.from({ length: 20 }, (_, i) => new UserMessageComponent(`message ${i}`));
  const index = fakeIndex(sources);
  let available = false;
  const tree = new GuiTree(() => index, () => 80, entry => (entry.source as unknown) === sources[0] && available ? "10:00:00" : "");
  const { client, push } = connect(tree);
  expect(client.model.items[0].m?.clock).toBeUndefined();
  available = true;
  push();
  expect(client.model.items[0].m?.clock).toBe("10:00:00");
});

it("reserves message chrome in the tree and updates selection geometry with preferences", () => {
  const { client } = connect(new GuiTree(() => fakeIndex([new UserMessageComponent("hello")]), () => 80, () => "12:34:56"));
  const layout = new TreeLayout(client.model);
  layout.rebuild(80);
  const before = layout.totalRows;
  (layout as any).setPresentation({ showTimestamps: true, showCopyButtons: true, goTo: "both", turns: true }, "chat");
  expect((layout as any).headerRows(client.model.items[0])).toEqual(["12:34:56"]);
  expect(layout.measureSlice(100)).toBe(true);
  expect(layout.totalRows).toBe(before + 2); // one clock row and one action row
  (layout as any).setPresentation({ showTimestamps: false, showCopyButtons: false, goTo: "off", turns: false }, "chat");
  expect((layout as any).headerRows(client.model.items[0])).toEqual([]);
  expect(layout.measureSlice(100)).toBe(true);
  expect(layout.totalRows).toBe(before);
});

it("resizes an empty tree without trying to measure a missing item", () => {
  const client = new TreeClient((() => ({})) as never, { socket: "unused", pane: "chat" });
  const view = new TreeView(client, { viewport: 10, cols: 80 });
  client.line(JSON.stringify({ t: "snap", pane: "chat", epoch: 2, rev: 1, total: 0, at: 0, items: [], last: true }));
  view.changed({ kind: "snapshot", last: true, at: 0, removed: 0, inserted: 0 });
  expect(() => view.setCols(60)).not.toThrow();
});
describe("wrap", () => {
  it("wraps at words, breaks long words, counts wide characters as two cells", () => {
    expect(wrapRows("aaa bbb ccc", 7)).toEqual(["aaa bbb", "ccc"]);
    expect(wrapRows("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(cellWidth("世".codePointAt(0)!)).toBe(2);
    expect(wrapRows("世世世", 4)).toEqual(["世世", "世"]);
    expect(wrapRows("a\n\nb", 10)).toEqual(["a", "", "b"]);
  });
  it("breaks printable ASCII like the general path", () => {
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let n = 0; n < 4000; n++) {
      const length = Math.floor(random() * 120);
      let line = "";
      for (let i = 0; i < length; i++) line += random() < 0.22 ? " " : String.fromCharCode(97 + Math.floor(random() * 26));
      const cols = 1 + Math.floor(random() * 30);
      const fast: string[] = [], slow: string[] = [];
      wrapAscii(line, cols, fast); wrapGeneral(line, cols, slow);
      expect(fast, JSON.stringify({ line, cols })).toEqual(slow);
    }
  });
});

describe("images", () => {
  // A 3x2 PNG header is enough for the size; the rest of the payload is not decoded.
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), Buffer.from([0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0]), Buffer.alloc(16)]);
  it("registers a payload with its pixel size and serves it in chunks", () => {
    const store = new GuiImages();
    const ref = store.register(png.toString("base64"));
    expect(ref).toMatchObject({ mime: "image/png", w: 3, h: 2 });
    expect(store.chunk(ref!.id, 0, 8)?.total).toBe(png.toString("base64").length);
    expect(imageSize(Buffer.concat([Buffer.from("GIF89a"), Buffer.from([5, 0, 7, 0])]), "image/gif")).toEqual({ w: 5, h: 7 });
  });
  const imageLayout = () => {
    const model = new TreeModel();
    model.apply({ t: "snap", pane: "chat", epoch: 1, rev: 1, total: 1, at: 0, last: true,
      items: [{ id: "a1", k: "tool", n: 1, c: 2, b: { a: "x", o: "y" }, im: [{ id: "i", mime: "image/png", w: 800, h: 400 }] }] } as never);
    const layout = new TreeLayout(model);
    const ready = new Set<string>();
    layout.imageReady = id => ready.has(id);
    layout.rebuild(100);
    return { layout, ready };
  };
  it("adds the rows of a loaded image to its item's height, in the shape of the image", () => {
    const { layout, ready } = imageLayout();
    ready.add("i");
    layout.rebuild(100);
    expect(imageRows({ w: 800, h: 400 }, 100)).toBe(Math.ceil(80 * 0.5 / 2) + 1);
    layout.measure(0);
    expect(layout.heights[0]).toBe(1 + 2 + imageRows({ w: 800, h: 400 }, 100));
  });
  it("gives an image a box of whole rows that keeps its shape at the real cell size, whatever the aspect ratio", () => {
    const ratio = 0.41; // a cell 9 px wide in a 22 px row
    for (const image of [{ w: 2400, h: 646 }, { w: 800, h: 400 }, { w: 600, h: 2400 }, { w: 120, h: 80 }, { w: 800, h: 800 }, { w: 64, h: 64 }]) {
      const box = imageBox(image, 100, ratio);
      expect(Number.isInteger(box.rows)).toBe(true);
      expect(box.rows).toBeGreaterThanOrEqual(1);
      expect(box.rows).toBeLessThanOrEqual(30);
      expect(box.cols).toBeLessThanOrEqual(imageCols(image, 100) + 1e-9);
      // The drawn height (rows) and width (cols x ratio, in rows) have the bitmap's shape.
      const drawn = box.cols * ratio / box.rows;
      expect(Math.abs(drawn / (image.w / image.h) - 1)).toBeLessThan(0.005);
      // The item reserves the box and one row of space, nothing more.
      expect(imageRows(image, 100, ratio)).toBe(box.rows + 1);
    }
    // A wide sheet at 80 cells would be 8.8 rows high; 9 rows would need more than the 80 cells, so it takes 8 (before: 11 rows
    // reserved for a bitmap 8.8 rows high, an empty band of two rows).
    expect(imageBox({ w: 2400, h: 646 }, 100, ratio).rows).toBe(8);
    // A tall image is capped at 30 rows and takes the width of that height.
    const tall = imageBox({ w: 600, h: 2400 }, 100, ratio);
    expect(tall.rows).toBe(30);
    expect(tall.cols * ratio).toBeCloseTo(30 * 600 / 2400, 5);
  });
  it("re-heights loaded images when the cell's shape becomes known", () => {
    const { layout, ready } = imageLayout();
    ready.add("i");
    layout.rebuild(100);
    layout.measure(0);
    expect(layout.heights[0]).toBe(1 + 2 + imageRows({ w: 800, h: 400 }, 100, 0.5));
    layout.setCellRatio(0.41);
    expect(layout.heights[0]).toBe(1 + 2 + imageRows({ w: 800, h: 400 }, 100, 0.41));
    expect(layout.totalRows).toBe(layout.heights[0]);
  });
  it("reserves one line, not the image's height, for a bitmap that is not there yet or cannot be loaded", () => {
    const { layout, ready } = imageLayout();
    expect(layout.heights[0]).toBeLessThan(imageRows({ w: 800, h: 400 }, 100));
    layout.measure(0);
    expect(layout.heights[0]).toBe(1 + 2 + 1);
    ready.add("i");
    // The bitmap arrived: the item takes the image's rows, and the sum of heights follows.
    expect(layout.imageChanged("i")).toBe(imageRows({ w: 800, h: 400 }, 100) - 1);
    expect(layout.heights[0]).toBe(1 + 2 + imageRows({ w: 800, h: 400 }, 100));
    expect(layout.totalRows).toBe(layout.heights[0]);
    ready.delete("i");
    layout.imageChanged("i");
    expect(layout.heights[0]).toBe(1 + 2 + 1);
    expect(layout.imageChanged("other")).toBe(0);
  });
  it("re-heights an unmeasured (estimated) item when its image arrives", () => {
    const { layout, ready } = imageLayout();
    const before = layout.heights[0];
    ready.add("i");
    layout.imageChanged("i");
    expect(layout.heights[0]).toBe(before + imageRows({ w: 800, h: 400 }, 100) - 1);
    expect(layout.totalRows).toBe(layout.heights[0]);
  });
});

describe("tree pipeline", () => {
  const sources = () => [new UserMessageComponent("hello\nworld"), new BashExecutionComponent("ls", ["a", "b", "c"]), new UserMessageComponent("x".repeat(250))];

  it("opens with headers and the tail's bodies, then streams the rest nearest the focus first", () => {
    const many = Array.from({ length: 300 }, (_, i) => new UserMessageComponent(`message ${i}\n${"lorem ipsum ".repeat(i % 20)}`));
    const tree = new GuiTree(() => fakeIndex(many));
    const { client, stream, out } = connect(tree);
    const items = client.model.items;
    expect(items).toHaveLength(300);
    expect(client.model.bodies.size).toBe(120); // only the tail rode the snapshot
    expect(client.model.bodies.has(items[299]!.id)).toBe(true);
    expect(client.model.bodies.has(items[10]!.id)).toBe(false);
    // The GUI looks at item 50: the stream continues from there, and expanded flags stay untouched.
    for (const chunk of stream.bodyChunks(items[50]!.id, 1500)) out(chunk);
    expect(client.model.bodies.size).toBe(300);
    expect(client.model.full.size).toBe(0);
    expect(client.allLoaded).toBe(true);
    // Nearest first: the first chunk holds items around 50.
    const second = connect(new GuiTree(() => fakeIndex(many)));
    const first = [...second.stream.bodyChunks(second.client.model.items[50]!.id, 1500)][0]!;
    expect(first.t === "bodies" && Object.keys(first.bodies).includes(second.client.model.items[50]!.id)).toBe(true);
  });

  it("answers a priority fetch of folded bodies without expanding them", async () => {
    const many = Array.from({ length: 200 }, (_, i) => new UserMessageComponent(`message ${i}`));
    const tree = new GuiTree(() => fakeIndex(many));
    const { client, stream, out } = connect(tree);
    const ids = client.model.items.slice(0, 3).map(item => item.id);
    expect(client.model.bodies.has(ids[0]!)).toBe(false);
    out(stream.bodies(7, ids, false));
    expect(ids.every(id => client.model.bodies.has(id))).toBe(true);
    expect(client.model.full.size).toBe(0);
    // The background stream skips what was asked for.
    const sent = [...stream.bodyChunks()].flatMap(chunk => chunk.t === "bodies" ? Object.keys(chunk.bodies) : []);
    expect(sent.some(id => ids.includes(id))).toBe(false);
  });

  it("measures loaded bodies locally rather than accepting Pi's generic heights", async () => {
    const many = Array.from({ length: 40 }, (_, i) => i % 3 === 0
      ? new BashExecutionComponent(`cmd ${i} ${"word ".repeat(i)}`, Array.from({ length: i % 17 }, (_, n) => `line ${n} ${"é ".repeat(n * 5)}`))
      : new UserMessageComponent(`message ${i}\n${"lorem ipsum ".repeat(i * 3)}\n\n中文 text`));
    const tree = new GuiTree(() => fakeIndex(many));
    const { client } = connect(tree);
    const withPi = new TreeView(client, { viewport: 30, cols: 37 });
    (client as unknown as { hooks: { heights: (message: never) => void } }).hooks.heights = message => withPi.applyHeights(message);
    withPi.changed({ kind: "snapshot", at: 0, removed: 0, inserted: many.length, last: true });
    withPi.setCols(37); // sends the width; the fake stream answers at once
    expect(withPi.awaitingPi).toBe(0);
    expect(withPi.layout.unmeasured).toBe(many.length); // loaded bodies use GUI wrapping and chrome
    for (let i = 0; i < withPi.layout.count; i++) withPi.layout.measure(i);
    const local = new TreeLayout(client.model);
    local.cols = 37;
    local.rebuild(37);
    for (let i = 0; i < local.count; i++) local.measure(i);
    expect(Array.from(withPi.layout.heights)).toEqual(Array.from(local.heights));
    // A new width is asked for again, and a stale answer for the old width is ignored.
    withPi.setCols(20);
    expect(withPi.layout.cols).toBe(20);
    expect(withPi.layout.unmeasured).toBe(many.length);
    expect(withPi.applyHeights({ cols: 37, ids: [client.model.items[0].id], h: [999], last: true })).toBe(false);
    for (let i = 0; i < withPi.layout.count; i++) withPi.layout.measure(i);
    local.rebuild(20);
    for (let i = 0; i < local.count; i++) local.measure(i);
    expect(Array.from(withPi.layout.heights)).toEqual(Array.from(local.heights));
  });

  it("changes the width without walking the items: heights stay until measured here or sent by Pi", () => {
    const many = Array.from({ length: 60 }, (_, i) => new UserMessageComponent(`message ${i}\n${"lorem ipsum ".repeat(i * 2)}`));
    const tree = new GuiTree(() => fakeIndex(many));
    const { client, stream, out } = connect(tree);
    const view = new TreeView(client, { viewport: 30, cols: 80 });
    (client as unknown as { hooks: { heights: (message: never) => void } }).hooks.heights = () => {}; // Pi's answer is held back
    view.changed({ kind: "snapshot", at: 0, removed: 0, inserted: many.length, last: true });
    for (const chunk of stream.bodyChunks()) out(chunk);
    for (let i = 0; i < view.layout.count; i++) view.layout.measure(i);
    view.scrollTo(100);
    const before = Array.from(view.layout.heights);
    const version = view.layout.version;
    const anchor = view.anchor.index;
    view.setCols(40);
    expect(view.layout.cols).toBe(40);
    // Items away from the top keep their old heights (no pass over everything), nothing was re-sent to the list...
    const same = before.filter((height, i) => i !== anchor && height === view.layout.heights[i]).length;
    expect(same).toBe(before.length - 1);
    expect(view.layout.version).toBe(version + (view.layout.heights[anchor] === before[anchor] ? 0 : 1));
    // ...visible items are measured on the next frame, not during the resize.
    expect(view.layout.unmeasured).toBe(view.layout.count);
    const frame = view.frame();
    const local = new TreeLayout(client.model);
    local.rebuild(40);
    local.measure(anchor);
    expect(view.layout.heights[anchor]).toBe(local.heights[anchor]);
    for (const entry of frame.window) expect(view.layout.measured[entry.index]).toBe(1);
  });

  it("sends headers and tail bodies, then loads the rest on request", async () => {
    const index = fakeIndex(sources());
    const tree = new GuiTree(() => index);
    const { client } = connect(tree);
    expect(client.model.ready).toBe(true);
    expect(client.model.items.map(item => item.k)).toEqual(["user", "bash", "user"]);
    expect(client.model.items[1]).toMatchObject({ n: 4, c: 7 });
    expect(JSON.stringify(client.model.items)).not.toContain("selection");
    const loaded = await client.get(client.model.items.map(item => item.id));
    expect(loaded).toHaveLength(3);
    expect(client.model.body(1)).toEqual({ a: "ls", o: "a\nb\nc" });
  });

  it("streams the combined history as a third pane without a counterpart", async () => {
    const index = fakeIndex(sources());
    const { client } = connect(new GuiTree(() => index), "combined");
    expect(client.model.items.map(item => item.k)).toEqual(["user", "bash", "user"]);
    expect(await client.counterpart(client.model.items[0].id)).toBeFalsy();
  });

  it("strips colour and link escapes from item text", async () => {
    const index = fakeIndex([new UserMessageComponent("\u001b[38;2;1;2;3mUpdate\u001b[0m \u001b]8;;https://x.y\u0007link\u001b]8;;\u0007 ok")]);
    const { client } = connect(new GuiTree(() => index));
    await client.get(client.model.items.map(item => item.id));
    expect(client.model.body(0)).toEqual({ t: "Update link ok" });
  });

  it("applies a streaming change as one splice and keeps ids stable", () => {
    const list = sources();
    const index = fakeIndex(list);
    const tree = new GuiTree(() => index);
    const { client, push } = connect(tree);
    const ids = client.model.items.map(item => item.id);
    (list[2] as UserMessageComponent).text += " more";
    expect(push()).toMatchObject([{ t: "delta", at: 2, remove: 1 }]);
    expect(client.model.items.map(item => item.id)).toEqual(ids);
    expect(client.model.items[2]!.c).toBe(255);
    expect(client.model.body(2)).toEqual({ t: "x".repeat(250) + " more" });
    expect(push()).toBeUndefined();
  });

  it("resyncs after a gap and ignores stale deltas", () => {
    const model = new TreeModel();
    model.apply({ t: "snap", pane: "chat", epoch: 1, rev: 1, total: 1, at: 0, items: [{ id: "a", k: "md", n: 1, c: 1, b: { t: "a" } }], last: true });
    expect(model.apply({ t: "delta", pane: "chat", epoch: 1, rev: 1, at: 0, remove: 0, items: [] })).toMatchObject({ kind: "ignored" });
    expect(model.apply({ t: "delta", pane: "chat", epoch: 2, rev: 5, at: 0, remove: 0, items: [] })).toMatchObject({ resync: true });
    model.apply({ t: "delta", pane: "chat", epoch: 1, rev: 2, at: 1, remove: 0, items: [{ id: "b", k: "md", n: 1, c: 1, b: { t: "b" } }] });
    expect(model.items.map(item => item.id)).toEqual(["a", "b"]);
    expect(model.indexOf("b")).toBe(1);
  });
});

describe("layout, view and search", () => {
  const model = new TreeModel();
  const count = 2000;
  model.apply({ t: "snap", pane: "chat", epoch: 1, rev: 1, total: count, at: 0, last: true,
    items: Array.from({ length: count }, (_, i) => ({ id: `i${i}`, k: "md", n: 3, c: 30, b: { t: `item ${i}\nsecond line\nthird` } })) });

  it("locates rows through prefix sums and keeps the anchored item while heights change", () => {
    const layout = new TreeLayout(model);
    layout.rebuild(80);
    expect(layout.locate(layout.prefix(500) + 1)).toEqual({ index: 500, offset: 1 });
    const before = layout.prefix(900);
    layout.setHeight(10, layout.heights[10] + 5);
    expect(layout.prefix(900)).toBe(before + 5);
  });

  it("measures visible items, scrolls without gaps and re-wraps on a width change", () => {
    const client = { model, closed: true, get: () => Promise.resolve([]), rows: () => Promise.resolve([]) };
    const view = new TreeView(client as never, { viewport: 30, cols: 80 });
    view.changed({ kind: "snapshot", at: 0, removed: 0, inserted: count, last: true });
    expect(view.frame().pending).toEqual([]);
    view.scrollTo(1234);
    const frame = view.frame();
    expect(frame.window.length).toBeGreaterThan(0);
    expect(frame.pending).toEqual([]);
    const anchored = view.anchor.index;
    view.setCols(10);
    expect(view.anchor.index).toBe(anchored);
    expect(view.frame().pending).toEqual([]);
  });

  it("folds big items on the wire, expands to the full body and folds back", async () => {
    const big = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
    const index = fakeIndex([new BashExecutionComponent(big.slice(0, 40), big.split("\n")), ...Array.from({ length: 20 }, (_, i) => new UserMessageComponent(`hi ${i}`))]); // the last 16 items are the tail and are never folded
    const tree = new GuiTree(() => index, () => 80);
    const { client } = connect(tree);
    const model = client.model;
    const item = model.items.find(entry => entry.k === "bash")!;
    expect(item.x).toBeGreaterThan(300);
    expect(model.isFolded(item)).toBe(true);
    expect(model.bodies.get(item.id)!.o!.split("\n").length).toBeLessThanOrEqual(10);
    const view = new TreeView(client, { viewport: 10, cols: 40 });
    view.changed({ kind: "snapshot", at: 0, removed: 0, inserted: model.items.length, last: true });
    view.layout.remeasure(item.id); // the exact folded height, not the estimate
    const folded = view.layout.heights[model.indexOf(item.id)];
    const expanded = await view.expand(item.id);
    expect(expanded).toBe(true);
    expect(model.isFolded(item)).toBe(false);
    expect(view.layout.heights[model.indexOf(item.id)]).toBeGreaterThan(folded);
    expect(view.fold(item.id)).toBe(true);
    expect(view.layout.heights[model.indexOf(item.id)]).toBe(folded);
  });

  it("styles markdown rows line by line, carrying the code fence down", () => {
    const styled = styleMarkdown(["# Title", "text", "```ts", "# not a heading", "```", "> quote", "---", "### small"]);
    expect(styled.map(row => row.style)).toEqual(["h1", "plain", "fence", "code", "fence", "quote", "rule", "h3"]);
  });

  it("searches in slices", () => {
    const search = new TreeSearch(model);
    search.start("ITEM 77");
    while (!search.done) search.step(1);
    expect(search.hits.map(hit => hit.id)).toContain("i77");
  });
});
