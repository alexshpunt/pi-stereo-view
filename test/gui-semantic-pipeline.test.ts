import { expect, test } from "vitest";
import { Markdown, Text } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { GuiTree } from "../src/gui-tree.ts";
import { CompactMessage } from "../src/timestamps.ts";

const plain = (s: string) => s;
const mdTheme = { heading: plain, link: plain, linkUrl: plain, code: plain, codeBlock: plain, codeBlockBorder: plain,
  quote: plain, quoteBorder: plain, hr: plain, listBullet: plain, bold: (s: string) => `\u001b[1m${s}\u001b[22m`,
  italic: plain, strikethrough: plain, underline: plain };
const theme = { fg: (_: string, s: string) => s, style: (s: string) => s } as unknown as Theme;
function snapshot(source: Text | Markdown) {
  const message = new CompactMessage(source, () => "", () => theme, () => 0, () => false);
  message.prepare(60, false);
  const entry = { source, owner: source, component: source, kind: "dialogue", spacing: [], compact: true, search: () => ({}) } as any;
  const index = { beginFrame() {}, entries: () => [entry], turnMap: () => new Map() } as any;
  const tree = new GuiTree(() => index, () => 60, () => "", () => [{ kind: "body", source, entry, component: message, depth: 0, turn: 1 }]);
  const snap = tree.open("chat").snapshot()[0];
  if (snap.t !== "snap") throw new Error("missing snapshot");
  return { item: snap.items[0], message };
}

test("streams the real Pi Markdown styles, not the Markdown source", () => {
  const { item, message } = snapshot(new Markdown("hello **bold**", 0, 0, mdTheme));
  try {
    expect(item.b?.t).toBe("hello bold");
    expect(item.b?.s?.[0].ansi).toContain("\u001b[1m");
    expect(item.b?.r).toBeUndefined();
  } finally { message.dispose(); }
});

test("width-specific GUI previews keep the TUI's prepared geometry and native width", () => {
  const source = new Text("a long native line that wraps", 0, 0);
  const message = new CompactMessage(source, () => "", () => theme, () => 0, () => false);
  try {
    message.prepare(40, true);
    const before = message.render(40), projection = message.projection();
    const rows = message.preview(12);
    expect(rows.length).toBeGreaterThan(before.length);
    expect(rows[0]).toBe("");
    expect(message.render(40)).toBe(before);
    expect(message.projection()).toEqual(projection);
    expect(Reflect.get(source, "cachedWidth")).toBe(40);
  } finally { message.dispose(); }
});

test("marks width-dependent native Markdown for Pi's resize fallback", () => {
  const { item, message } = snapshot(new Markdown("| A | B |\n|---|---|\n| 1 | 2 |", 0, 0, mdTheme));
  try { expect(item.b?.r).toBe(true); expect(item.b?.s).toBeUndefined(); }
  finally { message.dispose(); }
});
