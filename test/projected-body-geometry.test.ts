import { expect, test } from "vitest";
import { Text } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { CompactMessage } from "../src/timestamps.ts";
import { TreeLayout } from "../herdr/mods/stereo-view/tree-layout.js";
import { TreeModel } from "../herdr/mods/stereo-view/tree-model.js";

const theme = { fg: (_: string, text: string) => text, style: (text: string) => text } as unknown as Theme;

test.each(["user", "md", "think"])("projected %s message reserves the native clock, body and footer rows", kind => {
  const message = new CompactMessage(new Text("fixture body", 0, 0), () => "12:34:56", () => theme, () => 0,
    () => true, () => {}, () => true, () => "text", undefined, undefined,
    { clock: () => true, button: () => true, go() {} });
  try {
    message.prepare(40, true);
    const projection = message.projection();
    const layout = new TreeLayout(new TreeModel());
    layout.cols = 40;
    const item = { id: "fixture", k: kind, n: 1, c: 12, m: { ...projection, projected: true } } as any;
    expect(layout.headerRows(item).length + 1 + (layout.footer(item) ? 1 : 0)).toBe(message.render(40).length);
    expect(layout.chrome(item) + 1).toBe(message.render(40).length);
  } finally { message.dispose(); }
});

test("nested message wrapping reserves the native indentation", () => {
  const layout = new TreeLayout({ isFolded: () => false } as any);
  layout.cols = 20;
  const chrome = { width: 20, label: "", showTime: false, annotation: "", inline: false, copy: false,
    goTo: false, icons: false, hasBody: true, standalone: false };
  const item = { id: "nested", k: "md", n: 1, c: 20, m: { depth: 2, chrome, projected: true } } as any;
  expect(layout.rowsOf(item, { t: "12345678901234567890" }).total).toBe(2);
});
