import { parseFragment } from "parse5";
import { expect, test } from "vitest";
// @ts-expect-error The Herdr mod is plain JavaScript without TypeScript declarations.
import { chatToolTextHtml } from "../herdr/mods/stereo-view/tool-renderers/chat-tool-block.js";

test.each([
  "  indented    text\n\nlast line\n",
  "\nfirst line\nsecond",
  "<tag> & </textarea> x",
  "a long unbroken output value",
])("preserves plain output as text, not markup: %s", source => {
  const fragment = parseFragment(chatToolTextHtml(source));
  expect(fragment.childNodes).toHaveLength(1);
  const node = fragment.childNodes[0];
  expect(node.nodeName).toBe("textarea");
  if (!("childNodes" in node)) throw new Error("Expected a text container");
  expect(node.childNodes).toHaveLength(1);
  const text = node.childNodes[0];
  if (!("value" in text)) throw new Error("Expected a text node");
  expect(text.value).toBe(source);
});

test("normalizes terminal tabs and CRLF for readable selection", () => {
  const fragment = parseFragment(chatToolTextHtml("\tfirst\r\n\tsecond"));
  const node = fragment.childNodes[0];
  if (!("childNodes" in node)) throw new Error("Expected a text container");
  const text = node.childNodes[0];
  if (!("value" in text)) throw new Error("Expected a text node");
  expect(text.value).toBe("    first\n    second");
});
