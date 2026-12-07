import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { rpcMarkdownCodeSurface } from "../herdr/mods/stereo-view/rpc-turn-colors.js";
// @ts-expect-error The Herdr mod is plain JavaScript.
import { renderInertMarkdown } from "../herdr/mods/stereo-view/reply-renderer.js";

test("renders delivery body as selectable native Markdown with Chat's static code and chips", () => {
  const view = Object.fromEntries([
    "raw_html", "unified_typography", "static_code", "selectable", "scrollable", "font_family",
    "text_size", "w_full", "font_weight", "inline_code_style", "min_w", "on_link_click",
  ].map(name => [name, vi.fn().mockReturnThis()]));
  const TextView = { markdown: vi.fn().mockReturnValue(Object.assign(view, {
    when: (condition: boolean, style: (target: typeof view) => typeof view) => condition ? style(view) : view,
  })) };
  const ctx = {
    theme: { background: "#ffffff", foreground: "#1c1c1c", raised: "#eee" },
    markdownParent: "#f6f6f6",
    fontSize: 15, fontFamily: "Inter", inlineCode: true, unifiedTypography: true, monoSize: 13,
  };
  const source = [
    "**Paper:** `light / paper` · [Notes](https://example.com)",
    "<img src=\"https://example.com/paper.png\"> ![preview][preview]",
    "[preview]: https://example.com/preview.png",
    "```html live id=paper\n<script>open('https://example.com')</script>\n```",
    "```mermaid\ngraph LR\nA-->B\n```",
  ].join("\r\n\r\n");

  expect(renderInertMarkdown(TextView, "delivery", source, ctx)).toBe(view);
  expect(TextView.markdown).toHaveBeenCalledWith("delivery/Inter/15/13", source);
  expect(view.raw_html).toHaveBeenCalledWith(false);
  expect(view.selectable).toHaveBeenCalledWith(true);
  expect(view.scrollable).toHaveBeenCalledWith(false);
  expect(view.font_family).toHaveBeenCalledWith("Inter");
  expect(view.text_size).toHaveBeenCalledWith(15);
  expect(view.w_full).toHaveBeenCalled();
  expect(view.min_w).toHaveBeenCalledWith(0);
  expect(view.unified_typography).toHaveBeenCalledWith(true);
  expect(view.static_code).toHaveBeenCalledWith("panel", 13);
  expect(view.font_weight).toHaveBeenCalledWith(400);
  expect(view.inline_code_style).toHaveBeenLastCalledWith(rpcMarkdownCodeSurface(ctx.theme, ctx.markdownParent), 0.175, "#1c1c1c", 13);

  expect(view.on_link_click).toHaveBeenCalledTimes(1);
  const [onLinkClick] = view.on_link_click.mock.calls[0];
  const cx = { open_url: vi.fn() };
  onLinkClick("https://example.com", cx);
  expect(cx.open_url).not.toHaveBeenCalled();

  const tintedParent = "#f4eff4";
  renderInertMarkdown(TextView, "delivery", source, { ...ctx, markdownParent: tintedParent });
  expect(TextView.markdown).toHaveBeenNthCalledWith(2, "delivery/Inter/15/13", source);
  const tintedChip = rpcMarkdownCodeSurface(ctx.theme, tintedParent);
  expect(tintedChip).not.toBe(rpcMarkdownCodeSurface(ctx.theme, ctx.markdownParent));
  expect(view.inline_code_style).toHaveBeenLastCalledWith(tintedChip, 0.175, "#1c1c1c", 13);
});

test("the Stereo mod does not grant native TextView permission to load remote Markdown images", () => {
  const manifestUrl = new URL("../herdr/mods/stereo-view/mod.json", import.meta.url);
  const manifest = JSON.parse(readFileSync(manifestUrl, "utf8"));
  // Native TextView also refuses non-HTTP(S) URLs, regardless of filesystem grants.
  expect(manifest.capabilities?.network ?? []).toEqual([]);
});
