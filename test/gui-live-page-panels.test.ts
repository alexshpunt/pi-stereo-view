import { defaultTypography } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import { expect, test, vi } from "vitest";
import { ReplyLivePages, liveSourceMarkdown } from "../herdr/mods/stereo-view/reply-live-pages.js";
import { replyMarkdown, replyParts } from "../herdr/mods/stereo-view/rich-replies.js";
import { TreeClient, type ReplyLivePageBlock, type ReplyLivePageResult } from "../herdr/mods/stereo-view/tree-client.js";
import { createTreePanels } from "../herdr/mods/stereo-view/tree-panel.js";

const html = "<!doctype html><button>Local fixture</button>";
const fence = "```html live id=demo height=80\n" + html + "\n```";
const live = (id: string, from = 0, hash = "a".repeat(64)): ReplyLivePageBlock =>
  ({ from, to: from + fence.length, id, hash, height: 80, closed: true });
const part = (block: ReplyLivePageBlock) => ({ livePage: block, source: fence });
const answer = { markdown: fence, liveSession: "session", liveEntry: "entry" };
const layout = () => ({ top: 0, streaming: false });
const settled = () => new Promise(resolve => setImmediate(resolve));

function runtime() {
  const waiting: ((value: ReplyLivePageResult) => void)[] = [];
  const request = vi.fn((_id: string, _spec: Pick<ReplyLivePageBlock, "from" | "hash">) => new Promise<ReplyLivePageResult>(resolve => waiting.push(resolve)));
  const states: ReturnType<typeof state>[] = [];
  function state() {
    return { load: vi.fn(), unload: vi.fn(), setNear: vi.fn(), height: vi.fn<() => number | null>(() => null), error: vi.fn<() => string | null>(() => null) };
  }
  const create = vi.fn((_session: string, _entry: string, _page: string, _body: string) => {
    const native = state();
    states.push(native);
    return native;
  });
  const pages = new ReplyLivePages({ replyLivePage: request }, { LivePageState: create, LivePage: () => undefined }, () => {});
  return { pages, create, request, waiting, states };
}

test("only opts into live metadata explicitly on a supported stream", async () => {
  const sent: { op: string; rq: number; livePages?: boolean }[] = [];
  const client = new TreeClient(() => ({ onLine() {}, onExit() {}, kill() {}, write: line => sent.push(JSON.parse(line)) }),
    { pane: "chat", socket: "/tmp/test-socket" }).start();
  client.line('{"t":"cap","replyMarkdown":true,"replyLivePages":true}');
  const response = { ...answer, livePages: [live("demo")], liveSources: [{ from: fence.length + 2, to: fence.length + 20 }] };
  const source = client.replyMarkdown("row");
  expect(sent[0]).not.toHaveProperty("livePages");
  client.line(JSON.stringify({ t: "replyMarkdown", rq: sent[0].rq, id: "row", ...response }));
  const plain = await source;
  expect(plain).not.toHaveProperty("livePages");
  expect(plain).not.toHaveProperty("liveSources");

  const rich = client.replyMarkdown("row", true);
  expect(sent[1]).toMatchObject({ op: "replyMarkdown", livePages: true });
  client.line(JSON.stringify({ t: "replyMarkdown", rq: sent[1].rq, id: "row", ...response }));
  expect(await rich).toMatchObject(response);
  const load = client.replyLivePage("row", { ...live("demo"), src: "./not-sent.html" } as ReplyLivePageBlock);
  expect(sent[2]).toEqual({ op: "replyLivePage", rq: sent[2].rq, id: "row", from: 0, hash: "a".repeat(64) });
  client.line(JSON.stringify({ t: "replyLivePage", rq: sent[2].rq, result: { html } }));
  expect(await load).toEqual({ html });
});

test("uses the requested chat font without changing the existing GUI font", () => {
  const view = {
    raw_html: vi.fn().mockReturnThis(),
    static_code: vi.fn().mockReturnThis(),
    selectable: vi.fn().mockReturnThis(),
    scrollable: vi.fn().mockReturnThis(),
    font_family: vi.fn().mockReturnThis(),
    text_size: vi.fn().mockReturnThis(),
    w_full: vi.fn().mockReturnThis(),
  };
  const native = { markdown: () => view };
  const legacy = defaultTypography.roles["legacy.stereoHistory"];
  replyMarkdown(native, "legacy", "Reply", legacy.sizeDip, legacy.family);
  replyMarkdown(native, "preview", "Reply", 13, "Test UI Font");
  expect(view.font_family.mock.calls).toEqual([[legacy.family], ["Test UI Font"]]);
  expect(view.text_size.mock.calls).toEqual([[legacy.sizeDip], [13]]);
});

test("interleaves live slots with Markdown and preserves raw source on invalid metadata", () => {
  const markdown = "Before\r\n\r\n" + fence.replaceAll("\n", "\r\n") + "\r\n\r\nAfter";
  const page = live("demo", "Before\n\n".length);
  expect(replyParts({ markdown, livePages: [page] })).toEqual(["Before\n\n", part(page), "\n\nAfter"]);
  expect(replyParts({ markdown, livePages: [{ ...page, width: 9999 }] })).toEqual([markdown]);
  expect(replyParts({ markdown, livePages: [{ ...page, from: -1 }] })).toEqual([markdown]);
});

test("shows the info string when a file-only fence falls back to selectable source", () => {
  const fileOnly = "```html live id=report src=./unsupported.txt\n\n```";
  expect(replyParts({ markdown: fileOnly, liveSources: [{ from: 0, to: fileOnly.length }] })).toEqual([{ liveSource: fileOnly }]);
  expect(liveSourceMarkdown(fileOnly)).toBe("````\n" + fileOnly + "\n````");
});

test("uses each page's measured geometry, suspends then unloads, and restores the same identity", async () => {
  const { pages, create, request, waiting, states } = runtime();
  const first = live("first"), second = live("second", 500);
  const row = pages.prepare("row", answer, [part(first), "Long prose", part(second)], 0)!;
  const update = (offset: number) => pages.update(offset, 200, layout);
  update(0);
  expect(request.mock.calls).toEqual([["row", first]]);
  waiting.shift()!({ html }); await settled();
  update(0);
  expect(create.mock.calls).toEqual([["session", "entry", "first", html]]);
  pages.measure(row, 1, 1200);
  update(300);
  expect(states[0].setNear.mock.calls).toEqual([[true], [false]]);
  expect(states[0].unload).not.toHaveBeenCalled();
  update(1100);
  expect(states[0].unload).toHaveBeenCalledOnce();
  expect(request.mock.calls.at(-1)).toEqual(["row", second]);
  waiting.shift()!({ html }); await settled();
  update(1100);
  expect(create.mock.calls.at(-1)).toEqual(["session", "entry", "second", html]);
  update(0);
  expect(states[1].unload).toHaveBeenCalledOnce();
  waiting.shift()!({ html }); await settled();
  update(0);
  expect(create.mock.calls.at(-1)).toEqual(create.mock.calls[0]);
});

test("remeasures prose after a typography change without remounting an existing page", async () => {
  const { pages, create, request, waiting, states } = runtime();
  const parts = ["Preceding prose", part(live("demo"))];
  const row = pages.prepare("row", answer, parts, 0, 14, "280/1")!;
  const oldSerial = row.serial;
  pages.measure(row, 0, 80, oldSerial);
  pages.update(0, 200, layout);
  waiting.shift()!({ html });
  await settled();
  pages.update(0, 200, layout);
  expect(create).toHaveBeenCalledOnce();

  const revised = pages.prepare("row", answer, parts, 0, 14, "280/2")!;
  expect(revised).toBe(row);
  expect(revised.serial).not.toBe(oldSerial);
  pages.measure(revised, 0, 9000, oldSerial);
  pages.update(0, 200, layout);
  pages.measure(revised, 0, 120, revised.serial);
  pages.update(0, 200, layout);
  expect(states[0].unload).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledOnce();
});

test("loads a live page at the viewport margin including the view's rich block spacing", () => {
  const { pages, request } = runtime();
  const block = live("second", 500);
  const row = pages.prepare("row", answer, ["A preceding rich block", part(block)], 0, 14)!;
  pages.measure(row, 0, 190);
  pages.update(0, 100, layout);
  expect(request).not.toHaveBeenCalled();
  pages.update(4, 100, layout);
  expect(request).toHaveBeenCalledWith("row", block);
});

test("reserves while streaming, caps reported height, and anchors text below a resized slot", async () => {
  const { pages, create, request, waiting, states } = runtime();
  const block = live("demo");
  const streaming = () => ({ top: 0, streaming: true });
  const uncommitted = { markdown: fence, liveSession: "session" };
  const open = pages.prepare("row", uncommitted, [part({ ...block, closed: false, hash: "" })], 10)!;
  pages.update(0, 100, streaming);
  expect(open.slots.get(0)?.height).toBe(80);
  pages.prepare("row", { ...uncommitted }, [part(block)], 10);
  pages.update(0, 100, streaming);
  expect(request).not.toHaveBeenCalled();
  const saved = pages.prepare("row", answer, [part(block)], 10)!;
  pages.update(0, 100, layout);
  waiting.shift()!({ html }); await settled();
  pages.update(0, 100, layout);
  expect(create).toHaveBeenCalledOnce();
  states[0].height.mockReturnValue(1000);
  pages.update(0, 200, layout);
  expect(saved.slots.get(0)?.height).toBe(160);
  states[0].height.mockReturnValue(130);
  const anchor = vi.fn();
  pages.update(175, 200, layout, anchor);
  expect(anchor).toHaveBeenCalledWith("row", -30);
  expect(saved.slots.get(0)?.height).toBe(130);
});

test("does not create native state from stale HTML after hiding or changing a fence", async () => {
  const { pages, create, waiting, request, states } = runtime();
  const block = live("demo");
  pages.prepare("row", answer, [part(block)], 0);
  pages.update(0, 200, layout);
  pages.hide(true);
  waiting.shift()!({ html }); await settled();
  pages.update(0, 200, layout);
  expect(create).not.toHaveBeenCalled();
  pages.prepare("row", answer, [part(block)], 0);
  pages.update(0, 200, layout);
  const newer = { ...answer, markdown: fence + " revision" };
  pages.prepare("row", newer, [part(live("demo", 0, "b".repeat(64)))], 0);
  waiting.shift()!({ html }); await settled();
  pages.update(0, 200, layout);
  expect(create).not.toHaveBeenCalled();
  expect(request.mock.calls.at(-1)?.[1]?.hash).toBe("b".repeat(64));
  waiting.shift()!({ html }); await settled();
  pages.update(0, 200, layout);
  pages.hide(true);
  expect(states[0].unload).toHaveBeenCalledOnce();
});

test("releases the old native page when a dead pane is reopened before the next tick", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  let receive!: (line: string) => void;
  let exit!: (code: number) => void;
  const sent: { op: string; rq: number }[] = [];
  const unload = vi.fn();
  const element = () => {
    const node: object = new Proxy({}, { get: () => () => node });
    return node;
  };
  let renderRange!: (range: { start: number; end: number }) => unknown;
  const panels = createTreePanels({
    div: element, h_flex: element, v_flex: element, TextView: { markdown: element },
    v_virtual_list: (_id: string, _n: number, _sizes: number[], _key: unknown, render: typeof renderRange) => {
      renderRange = render;
      return element();
    },
  }, {
    spawnStream: () => ({
      onLine(cb: typeof receive) { receive = cb; }, onExit(cb: typeof exit) { exit = cb; },
      write(line: string) { sent.push(JSON.parse(line)); }, kill() {},
    }),
    target: () => ({ socket: "unused" }),
    liveBrowser: () => ({
      LivePageState: () => ({ load() {}, unload, setNear() {}, height: () => null, error: () => null }),
      LivePage: element,
    }),
  });
  const deliver = (message: object) => receive(JSON.stringify(message));
  try {
    panels.claim("chat");
    deliver({ t: "cap", replyMarkdown: true, replyLivePages: true });
    deliver({ t: "snap", epoch: 1, rev: 1, at: 0, total: 1, last: true, items: [
      { id: "row", k: "md", n: 1, c: fence.length, b: { t: fence }, m: { projected: true, replyMarkdown: true } },
    ] });
    const handle = { offset: () => ({ y: 0 }), content_size: () => ({ height: 100 }),
      viewport_size: () => ({ height: 100 }), scroll_to_bottom() {} };
    panels.list("chat", { width: 80, height: 100, handle }, {
      theme: { foreground: "fg", muted: "muted" }, lineHeight: 20, type: defaultTypography, cellWidth: 8, font: "mono", fontSize: 12, gutter: 0,
      notify() {}, preferences: { advancedRendering: true },
    });
    deliver({ t: "replyMarkdown", rq: sent.find(x => x.op === "replyMarkdown")!.rq, id: "row", ...answer, livePages: [live("demo")] });
    await settled();
    renderRange({ start: 0, end: 1 });
    panels.setVisibleLivePanes(new Set(["chat"]));
    panels.tickLivePages(true);
    deliver({ t: "replyLivePage", rq: sent.find(x => x.op === "replyLivePage")!.rq, result: { html } });
    await settled();
    panels.tickLivePages(true);
    expect(unload).not.toHaveBeenCalled();

    exit(1);
    clock.mockReturnValue(3000);
    panels.claim("chat");
    panels.tickLivePages(true);
    expect(unload).toHaveBeenCalledOnce();
  } finally {
    panels.close();
    clock.mockRestore();
  }
});
