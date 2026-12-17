import { defaultTypography } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import { expect, test } from "vitest";
import { replyDiagrams } from "../src/gui-reply-diagrams.ts";
import { diagramViewport, GuiDiagramService, type DiagramAsset, type DiagramResult } from "../src/gui-diagram-service.ts";
import { GuiImages } from "../src/gui-images.ts";
import { replyParts } from "../herdr/mods/stereo-view/rich-replies.js";
import { diagramBox, diagramColors, diagramFonts, ReplyDiagrams } from "../herdr/mods/stereo-view/reply-diagrams.js";

const light = { background: "#ffffff", foreground: "#222222", muted: "#555555", border: "#cccccc", accent: "#603995", ansi6: "#16636b" };
const dark = { background: "#17191d", foreground: "#eeeeef", muted: "#a4a4a4", border: "#404040", accent: "#d8b8ff", ansi6: "#9acec8" };
const fonts = diagramFonts(defaultTypography, true);
const colors = (theme = light) => ({ ...diagramColors(theme), fonts });
const viewportAt = (width: number, theme = light) => diagramViewport(width, colors(theme))!;
const flow = "```mermaid height=240 width=540\nflowchart LR\n  Build --> Verify\n```";
const chart = { data: { values: [{ stage: "Build", minutes: 8 }, { stage: "Verify", minutes: 12 }] }, mark: "bar",
  encoding: { x: { field: "stage", type: "nominal" }, y: { field: "minutes", type: "quantitative" } } };
const chartFence = (value: object) => `~~~vega-lite height=200\n${JSON.stringify(value)}\n~~~`;

function one(source: string) {
  const blocks = replyDiagrams(source);
  expect(blocks).toHaveLength(1);
  return blocks[0];
}

function readSvg(store: GuiImages, result: DiagramResult) {
  if (!("asset" in result)) throw new Error(JSON.stringify(result));
  const chunk = store.chunk(result.asset.id, 0, 524_288);
  expect(chunk).toBeDefined();
  return { asset: result.asset, svg: Buffer.from(chunk!.data, "base64").toString() };
}

test("maps top-level closed and pending fences back to source without changing Markdown", () => {
  const open = "~~~vega-lite width=100% height=180\n{";
  const markdown = ["# Before", flow, "![photo](./example.png)", open].join("\r\n\r\n");
  const diagrams = replyDiagrams(markdown);
  expect(diagrams.map(({ block }) => block)).toMatchObject([
    { kind: "mermaid", closed: true, height: 240, width: 540 },
    { kind: "vega-lite", closed: false, height: 180, hash: "" },
  ]);
  const normalized = markdown.replace(/\r\n/g, "\n");
  const split = replyParts({ markdown, diagramBlocks: diagrams.map(item => item.block), imageBlocks: [{
    from: normalized.indexOf("!["), to: normalized.indexOf("![") + "![photo](./example.png)".length, alt: "photo",
  }] });
  expect(split).toMatchObject(["# Before\n\n", { source: expect.stringContaining(flow) }, { alt: "photo" }, { source: open }]);
  expect(markdown).toContain("\r\n");
  expect(replyDiagrams("````js\n" + flow + "\n````\n\n> " + flow.replaceAll("\n", "\n> "))).toEqual([]);
  expect(one("````mermaid\nflowchart LR\nA-->B\n```").block.closed).toBe(false);
  expect(one("````mermaid\nflowchart LR\nA-->B\n`````").block.closed).toBe(true);
  expect(replyDiagrams(Array.from({ length: 10 }, () => flow).join("\n\n"))).toHaveLength(8);
});

test("draws SVG with local styles, caches by request, and recomputes when palette and width change", async () => {
  const store = new GuiImages();
  const renderer = new GuiDiagramService(store);
  const { block, text } = one(flow);
  const a = readSvg(store, await renderer.render(block, text, viewportAt(650)));
  const b = readSvg(store, await renderer.render(block, text, viewportAt(650, dark)));
  expect(a.svg).toContain("Build");
  expect(a.svg).toContain(light.foreground);
  expect(b.svg).toContain(dark.foreground);
  expect(a.svg).not.toContain("var(--");
  expect(a.svg).not.toContain("<style");
  const labeled = one("```mermaid height=128\nflowchart LR\n  Build[Build artifact] --> Test[Run checks] --> Review[Review change]\n```");
  const tight = readSvg(store, await renderer.render(labeled.block, labeled.text, viewportAt(650)));
  expect(tight.asset.h).toBe(53);
  expect(diagramBox(labeled.block, 650, tight.asset).height).toBe(53);
  expect(tight.svg).toContain("Review change");
  expect(b.asset.id).not.toBe(a.asset.id);
  expect(await renderer.render(block, text, viewportAt(650))).toEqual({ asset: a.asset });
  expect(store.register(Buffer.from(a.svg).toString("base64"))).toBeUndefined();

  const vega = one(chartFence(chart));
  const full = readSvg(store, await renderer.render(vega.block, vega.text, viewportAt(620)));
  const narrow = readSvg(store, await renderer.render(vega.block, vega.text, viewportAt(330)));
  expect(full.svg).toContain("Verify");
  expect(full.asset).toMatchObject({ mime: "image/svg+xml", w: 620, h: 200 });
  expect(narrow.asset).toMatchObject({ w: 330, h: 200 });
  expect(narrow.asset.id).not.toBe(full.asset.id);
  expect(full.svg).toContain(`fill="${light.accent}"`);
  const darkChart = readSvg(store, await renderer.render(vega.block, vega.text, viewportAt(620, dark)));
  expect(darkChart.svg).toContain(`fill="${dark.accent}"`);
  const series = one(chartFence({ ...chart, encoding: { ...chart.encoding, color: { field: "stage", type: "nominal" } } }));
  const colored = readSvg(store, await renderer.render(series.block, series.text, viewportAt(620)));
  expect(colored.svg).toContain(`fill="${light.accent}"`);
  expect(colored.svg).toContain(`fill="${light.ansi6}"`);
}, 10_000);

test("fits the Chat font's diagram without changing authored Vega labels", async () => {
  const store = new GuiImages();
  const renderer = new GuiDiagramService(store);
  const larger = { ...defaultTypography, roles: { ...defaultTypography.roles,
    "chat.body": { ...defaultTypography.roles["chat.body"], family: "Verdana", sizeDip: 20 },
  } };
  const themed = (width: number, type: typeof defaultTypography) => diagramViewport(width, {
    ...diagramColors(light), fonts: diagramFonts(type),
  })!;
  const wide = one("```mermaid\nflowchart LR\nA[Inventory intake] --> B[Verify the greenhouse records] --> C[Review next rotation]\n```");
  const actual = readSvg(store, await renderer.render(wide.block, wide.text, themed(720, defaultTypography)));
  const grown = readSvg(store, await renderer.render(wide.block, wide.text, themed(720, larger)));
  expect(grown.svg).toContain('font-family="Verdana"');
  expect(grown.svg).toContain("Verify the greenhouse records");
  expect(grown.asset.w).toBeGreaterThan(actual.asset.w);
  expect(grown.asset.h).toBeGreaterThan(actual.asset.h);
  expect(grown.asset.id).not.toBe(actual.asset.id);
  const fit = diagramBox(wide.block, 280, grown.asset);
  expect(fit.width).toBe(280);
  expect(fit.width / fit.height).toBeCloseTo(grown.asset.w / grown.asset.h);

  const vega = one(chartFence({ ...chart, encoding: { ...chart.encoding,
    x: { ...chart.encoding.x, axis: { labelFont: "Times New Roman", labelFontSize: 17 } },
  } }));
  const authored = readSvg(store, await renderer.render(vega.block, vega.text, themed(560, larger)));
  expect(authored.svg).toMatch(/<text[^>]+font-family="Times New Roman"[^>]+font-size="17px"[^>]*>Verify<\/text>/);
  expect(authored.svg).toContain('font-family="Verdana"');
}, 10_000);

test("draws decision branches, subgraphs and sequences with non-Latin labels", async () => {
  const cases = [
    { text: `flowchart LR
  A[Ответ агента] --> B{Блок}
  B -->|текст| C[Нативный Markdown]
  B -->|mermaid| D[SVG-схема]
  B -->|vega-lite| E[SVG-график]
  B -->|html live| F[Живая страница WebView2]
  F --> G[pierdr.saveState]
  G --> H[Состояние переживает выгрузку]`, labels: ["Ответ агента", "Блок", "текст", "html live", "Живая страница WebView2", "pierdr.saveState", "Состояние переживает выгрузку"], edges: 7 },
    { text: 'flowchart TD\n  subgraph Передача\n  A["Этап (1): setup.js"] -->|"да: 2.0"| B{Готово?}\n  end',
      labels: ["Передача", "Этап (1): setup.js", "да: 2.0", "Готово?"] },
    { text: "sequenceDiagram\n  participant P as Пи\n  participant H as Herdr 2.0\n  P->>H: Привет! Что нового?\n  H-->>P: SVG: готово.",
      labels: ["Пи", "Herdr 2.0", "Привет! Что нового?", "SVG: готово."] },
  ];
  const store = new GuiImages();
  const renderer = new GuiDiagramService(store);
  for (const theme of [light, dark]) {
    for (const sample of cases) {
      const { block, text } = one("```mermaid\n" + sample.text + "\n```");
      const { svg } = readSvg(store, await renderer.render(block, text, viewportAt(750, theme)));
      for (const label of sample.labels) expect(svg).toContain(label);
      expect(svg).toContain(`fill="${theme.foreground}"`);
      if (sample.edges) expect(svg.match(/marker-end="url\(#arrowhead\)"/g)).toHaveLength(sample.edges);
    }
  }
}, 10_000);

test("returns a source fallback reason for unsupported diagrams and charts with non-inline features", async () => {
  const renderer = new GuiDiagramService(new GuiImages());
  const viewport = viewportAt(500);
  const sources = [
    ["```mermaid\npie\n A : 5\n```", /Mermaid diagram type/],
    [chartFence({ ...chart, data: { url: "https://example.invalid/data.json" } }), /inline data/],
    [chartFence({ ...chart, mark: "image" }), /image marks/],
    [chartFence({ ...chart, transform: [{ calculate: "datum.minutes + 1", as: "new" }] }), /expression/],
    [chartFence({ ...chart, transform: [{ filter: { and: [{ field: "stage", equal: "Build" }, "datum.minutes > 0"] } }] }), /expression/],
    [chartFence({ ...chart, encoding: { ...chart.encoding, href: { field: "stage" } } }), /without links/],
  ] as const;
  for (const [source, reason] of sources) {
    const { block, text } = one(source);
    expect(await renderer.render(block, text, viewport)).toEqual({ error: expect.stringMatching(reason) });
    expect(replyParts({ markdown: source, diagramBlocks: [block] })).toEqual([{ diagram: block, source }]);
  }
  expect(diagramViewport(9999, colors())).toBeUndefined();
  expect(diagramViewport(500, { ...colors(), border: "transparent" })).toBeUndefined();
  expect(diagramViewport(500, { ...colors(), category: [] })).toBeUndefined();
}, 10_000);

test("does not render a partial fence; while resizing keeps the last image until the new one is ready", async () => {
  const closed = one(flow).block;
  const pending = one(flow.slice(0, -3)).block;
  const calls: { width: number; reply: (result: DiagramResult) => void }[] = [];
  const display = new Map<string, string>();
  const wakeups: (() => void)[] = [];
  const cache = new ReplyDiagrams({ supportsReplyDiagrams: true, replyDiagram: (_id, _block, width) =>
    new Promise(resolve => calls.push({ width, reply: resolve })) }, () => {});
  const context = (now: number, width: number, block = closed, theme = light) => cache.sync([{ id: "answer", block }], width, theme, fonts,
    (_delay, wake) => wakeups.push(wake), asset => ({ path: display.get(asset.id) }), now);
  const lightKey = JSON.stringify(diagramColors(light));
  const svg = (digit: string, w: number): DiagramAsset => ({ id: digit.repeat(64), w, h: 100, mime: "image/svg+xml" });
  const first = svg("a", 500), next = svg("b", 300);
  expect(diagramBox(pending, 500)).toEqual({ width: 500, height: 240 });
  context(0, 500, pending);
  expect(calls).toHaveLength(0);
  context(1, 500);
  expect(calls.map(x => x.width)).toEqual([500]);
  calls[0].reply({ asset: first });
  await Promise.resolve();
  expect(cache.get("answer", closed, lightKey)).toBeUndefined();
  display.set(first.id, "first.svg");
  context(2, 500);
  expect(cache.get("answer", closed, lightKey)).toEqual({ path: "first.svg", asset: first });
  context(3, 300);
  expect(wakeups).toHaveLength(1);
  expect(cache.get("answer", closed, lightKey)).toMatchObject({ path: "first.svg" });
  expect(diagramBox(closed, 300, first)).toEqual({ width: 300, height: 60 });
  context(150, 300);
  expect(calls.map(x => x.width)).toEqual([500, 300]);
  calls[1].reply({ asset: next });
  await Promise.resolve();
  context(151, 300);
  expect(cache.get("answer", closed, lightKey)).toMatchObject({ path: "first.svg" });
  display.set(next.id, "next.svg");
  context(152, 300);
  expect(cache.get("answer", closed, lightKey)).toEqual({ path: "next.svg", asset: next });
  context(153, 300, closed, dark);
  expect(cache.get("answer", closed, JSON.stringify(diagramColors(dark)))).toBeUndefined();
  expect(calls).toHaveLength(3);
});

test("a stale pre-Apply diagram never replaces the newly requested font", async () => {
  const block = one(flow).block;
  const calls: ((result: DiagramResult) => void)[] = [];
  const first: DiagramAsset = { id: "d".repeat(64), w: 440, h: 100, mime: "image/svg+xml" };
  const current: DiagramAsset = { ...first, id: "e".repeat(64), w: 560 };
  const cache = new ReplyDiagrams({ supportsReplyDiagrams: true, replyDiagram: () =>
    new Promise(resolve => calls.push(resolve)) }, () => {});
  const changed = { ...fonts, label: { ...fonts.label, family: "Verdana", sizeDip: 20 } };
  const stage = (asset: DiagramAsset) => ({ path: asset.id + ".svg" });
  const sync = (now: number, typography: typeof fonts) => cache.sync([{ id: "answer", block }], 640, light, typography, () => {}, stage, now);
  const palette = JSON.stringify(diagramColors(light));

  sync(100, fonts);
  sync(101, changed);
  expect(calls).toHaveLength(2);
  calls[1]({ asset: current });
  await Promise.resolve();
  sync(102, changed);
  expect(cache.get("answer", block, palette)).toMatchObject({ asset: current });
  calls[0]({ asset: first });
  await Promise.resolve();
  sync(103, changed);
  expect(cache.get("answer", block, palette)).toMatchObject({ asset: current });
});

test("recovers a rendered diagram when the local image cache can stage it on retry", async () => {
  const block = one(flow).block;
  const wakes: { delay: number; wake: () => void }[] = [];
  const asset = { id: "c".repeat(64), mime: "image/svg+xml" as const, w: 400, h: 100 };
  let local: { retryAt?: number; path?: string } = { retryAt: 550 };
  const diagrams = new ReplyDiagrams({ supportsReplyDiagrams: true, replyDiagram: async () => ({ asset }) }, () => {});
  const sync = (now: number) => diagrams.sync([{ id: "answer", block }], 500, light, fonts,
    (delay, wake) => wakes.push({ delay, wake }), () => local, now);
  const palette = JSON.stringify(diagramColors(light));

  sync(100);
  await Promise.resolve();
  sync(150);
  expect(diagrams.get("answer", block, palette)).toBeUndefined();
  expect(wakes.map(({ delay }) => delay)).toEqual([400]);

  wakes[0]!.wake();
  local = { path: "recovered.svg" };
  sync(550);
  expect(diagrams.get("answer", block, palette)).toEqual({ path: "recovered.svg", asset });
});
