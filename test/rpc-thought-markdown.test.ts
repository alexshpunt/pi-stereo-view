import { defaultTypography } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { describe, expect, it, vi } from "vitest";
import { thoughtPreviewParts, softWrapThoughtHtml, thoughtMarkdown } from "../herdr/mods/stereo-view/rpc-thought-markdown.js";
import { inertThoughtHtml } from "../src/rpc-thought-markdown.ts";

function fragment(source: string): DefaultTreeAdapterTypes.DocumentFragment {
  const html = inertThoughtHtml(source);
  if (html === undefined) throw new Error("Thought did not render");
  return parseFragment(html);
}

function elements(root: DefaultTreeAdapterTypes.ParentNode): DefaultTreeAdapterTypes.Element[] {
  return root.childNodes.flatMap(entry => "tagName" in entry ? [entry, ...elements(entry)] : []);
}

function text(root: DefaultTreeAdapterTypes.ParentNode): string {
  return root.childNodes.map(entry => "value" in entry ? entry.value : "childNodes" in entry ? text(entry) : "").join("");
}

describe("inert thoughts Markdown", () => {
  it("renders emphasis, code, lists and line breaks without changing the saved source", () => {
    const source = "**Plan**: read `key`.\nFollow-up.\n\n- first\n- *second*";
    const document = fragment(source);
    expect(elements(document).map(element => element.tagName)).toEqual([
      "p", "strong", "code", "br", "ul", "li", "li", "em",
    ]);
    expect(text(document)).toContain("Plan: read key.");
  });

  it("keeps raw HTML as text and leaves no fetch, navigation or input actions", () => {
    const document = fragment([
      "[**Details**](https://example.test/hidden) ![Description](https://example.test/pixel)",
      "",
      "Try <img src='https://example.test/html' onerror='alert(1)'> and <a href='https://example.test/other'>click</a>.",
      "",
      "<script>evil()</script>",
      "",
      "- [x] Confirmed",
      "",
      "<https://example.test/shown>",
    ].join("\n"));
    for (const tag of ["a", "img", "script", "input"]) {
      expect(elements(document).find(node => node.tagName === tag)).toBeUndefined();
    }
    expect(elements(document).flatMap(node => node.attrs)).toEqual([]);
    const body = text(document);
    expect(body).toContain("Details Description");
    expect(body).toContain("<img src='https://example.test/html' onerror='alert(1)'>");
    expect(body).toContain("<script>evil()</script>");
    expect(body).toContain("[✓] Confirmed");
    expect(body).not.toContain("https://example.test/pixel");
    expect(body).not.toContain("https://example.test/hidden");
  });

  it("keeps heading text at the body size, and fenced HTML inert as code", () => {
    const document = fragment("# Header\n\n~~~html\n<script>example & text</script>\n~~~");
    expect(elements(document).map(node => node.tagName)).toEqual(["p", "strong", "pre", "code"]);
    expect(text(document)).toContain("<script>example & text</script>");
  });

  it("allows the caller to fall back before a source or escaped document exceeds its wire budget", () => {
    expect(inertThoughtHtml("❄".repeat(34_000))).toBeUndefined();
    expect(inertThoughtHtml("<".repeat(40_000))).toBeUndefined();
  });
});

describe("single-line thought preview", () => {
  it("keeps a Markdown title distinct from the flattened body", () => {
    const source = "# Shelf & labels\n\nRead `A-1`.\nCheck it.";
    expect(thoughtPreviewParts(source, inertThoughtHtml(source))).toEqual({
      title: "Shelf & labels", tail: " Read A-1. Check it.",
    });
  });

  it("preserves punctuation against an inline title and handles plain text", () => {
    const source = "**Plan**: read the label.";
    expect(thoughtPreviewParts(source, inertThoughtHtml(source))).toEqual({
      title: "Plan", tail: ": read the label.",
    });
    expect(thoughtPreviewParts("Old broker\nwithout HTML", undefined)).toEqual({
      title: "", tail: "Old broker without HTML",
    });
  });
});

describe("native thought code styling", () => {
  it("sets the chip surface and ink independently from prose without rewriting the code", () => {
    const view = Object.fromEntries([
      "typography", "static_code", "inline_code_style", "selectable", "scrollable",
      "font_family", "text_size", "line_height", "italic", "text_color", "w_full", "min_w", "flex_none",
    ].map(name => [name, vi.fn().mockReturnThis()]));
    const TextView = { html: vi.fn().mockReturnValue(view) };
    const source = "Read `key`.\n\n```text\nabc\n```";
    const html = "<p>Read <code>key</code>.</p><pre><code>abc</code></pre>";
    const options = {
      type: defaultTypography, width: 400, html,
      color: "#717171" as const, codeSurface: "#eaeaea", codeColor: "#676767" as const,
    };
    expect(thoughtMarkdown(TextView, "thought", source, options)).toBe(view);
    expect(TextView.html).toHaveBeenCalledWith("thought", html);
    expect(view.inline_code_style).toHaveBeenCalledWith(options.codeSurface, 0.175, options.codeColor);
    expect(view.text_color).toHaveBeenCalledWith(options.color);
    expect(view.static_code).toHaveBeenCalledWith(true)
    expect(view.typography).toHaveBeenCalledWith(expect.objectContaining({
      body: defaultTypography.roles["activity.body"], inlineCode: defaultTypography.roles["code.inline"], blockCode: defaultTypography.roles["code.block"],
    }));
    expect(view.scrollable).toHaveBeenCalledWith(false);
    expect(view.selectable).toHaveBeenCalledWith(false);
  });
});

describe("native thought wrap", () => {
  const hint = "\u200b";

  it("starts an overlong word on the next line, leaving short words to native wrapping", () => {
    const wrapped = parseFragment(softWrapThoughtHtml("<p>Preparing local workspace</p>", 5));
    const [paragraph] = elements(wrapped);
    expect(paragraph?.childNodes.map(node => "value" in node ? node.value.replaceAll(hint, "") : node.nodeName))
      .toEqual(["Preparing local ", "br", "workspace"]);
    expect(text(wrapped)).toContain("local ");
    expect(text(wrapped)).toContain("w" + hint + "o");
    expect(softWrapThoughtHtml("<p>Preparing local workspace</p>", 50)).toBe("<p>Preparing local workspace</p>");
  });

  it("recognizes word boundaries across inline formatting but not across block starts or explicit breaks", () => {
    const wrapped = parseFragment(softWrapThoughtHtml(
      "<p>This <strong>work<em>space</em></strong><br><em>workspace</em></p><p><strong>Preparing</strong></p>", 5,
    ));
    const tags = elements(wrapped).map(node => node.tagName);
    expect(tags).toEqual(["p", "strong", "br", "em", "br", "em", "p", "strong"]);
    expect(text(wrapped).replaceAll(hint, "")).toBe("This workspaceworkspacePreparing");
  });

  it("does not split a grapheme across inline formatting", () => {
    const wrapped = softWrapThoughtHtml("<p>Go abcd<strong>e</strong>\u0301f</p>", 5);
    const doc = parseFragment(wrapped);
    expect(elements(doc).map(node => node.tagName)).toEqual(["p", "br", "strong"]);
    expect(text(doc)).toBe(`Go ${["a", "b", "c", "d", "e\u0301", "f"].join(hint)}`);
  });

  it("keeps entities, combining characters, emoji and fenced code intact", () => {
    const fenced = "<pre><code>abc  workspace\n&amp;def</code></pre>";
    const clusters = ["x", "e\u0301", "👩🏽‍💻", "🇺🇦", "&amp;", "y"];
    const html = `<p>Go ${clusters.join("")}</p>${fenced}`;
    const wrapped = softWrapThoughtHtml(html, 5);
    expect(wrapped).toContain(`<br>${clusters.join(hint)}`);
    expect(wrapped).toContain(fenced);
  });
});
