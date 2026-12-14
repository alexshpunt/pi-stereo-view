import { describe, expect, it } from "vitest";
import { parseFragment } from "parse5";
import { ReasoningGlide, reasoningHtml } from "../herdr/mods/stereo-view/chat-reasoning.js";

describe("streaming reasoning", () => {
  it("glides to the exact final text, with a higher rate for a larger backlog", () => {
    const short = new ReasoningGlide();
    const long = new ReasoningGlide();
    short.setTarget("a".repeat(20));
    long.setTarget("a".repeat(200));
    const slow = short.advance(0.1);
    const fast = long.advance(0.1);
    expect(slow.text.length).toBeGreaterThan(0);
    expect(slow.text.length).toBeLessThan(20);
    expect(fast.text.length).toBeGreaterThan(slow.text.length);
    let result = fast;
    for (let i = 0; i < 100 && result.pending; i++) result = long.advance(0.1);
    expect(result).toEqual({ text: "a".repeat(200), pending: false });
    expect(long.advance(1)).toEqual(result);
  });

  it("keeps grapheme clusters whole across appended and replaced targets", () => {
    const glide = new ReasoningGlide();
    const text = "a👨‍👩‍👧‍👦é🇺🇦z";
    glide.setTarget(text);
    for (let i = 0; i < 100; i++) {
      const current = glide.advance(0.01);
      expect(["", "a", "a👨‍👩‍👧‍👦", "a👨‍👩‍👧‍👦é", "a👨‍👩‍👧‍👦é🇺🇦", text]).toContain(current.text);
      if (!current.pending) break;
    }
    glide.setTarget("a👨‍👩‍👧‍👦 replacement");
    expect(glide.advance(0).text).toBe("a👨‍👩‍👧‍👦");
    expect(glide.advance(10)).toEqual({ text: "a👨‍👩‍👧‍👦 replacement", pending: false });
    glide.setTarget("");
    expect(glide.advance(0)).toEqual({ text: "", pending: false });
  });

  it("can render saved reasoning immediately and does not advance without elapsed time", () => {
    const glide = new ReasoningGlide("saved text");
    expect(glide.advance(0)).toEqual({ text: "saved text", pending: false });
    glide.setTarget("saved text continues");
    expect(glide.advance(0)).toEqual({ text: "saved text", pending: true });
    expect(glide.advance(10)).toEqual({ text: "saved text continues", pending: false });
  });

  it("places plain text in one paragraph with only its body italic and inert", () => {
    const html = reasoningHtml("06:44:13", "one <img> & two\nnext");
    const root = parseFragment(html);
    const paragraph = root.childNodes[0];
    if (!("tagName" in paragraph)) throw new Error("Expected a paragraph");
    expect(paragraph.tagName).toBe("p");
    const [prefix, emphasis] = paragraph.childNodes;
    expect("value" in prefix && prefix.value).toBe("06:44:13 · ");
    if (!("tagName" in emphasis)) throw new Error("Expected emphasis");
    expect(emphasis.tagName).toBe("em");
    expect(emphasis.childNodes.map(node => "value" in node ? node.value : "tagName" in node ? node.tagName : "")).toEqual([
      "one <img> & two", "br", "next",
    ]);
  });
});
