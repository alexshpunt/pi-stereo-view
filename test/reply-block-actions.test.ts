import { expect, test } from "vitest";
import { base, Element, kit } from "./fixtures/rpc-gui-v2-renderer-host.ts";
// The reply renderer is shipped as a JavaScript mod rather than a TypeScript module.
// @ts-expect-error No declaration is needed by the mod host.
import { createReplyRenderer } from "../herdr/mods/stereo-view/reply-renderer.js";

const render = createReplyRenderer({ div: kit.div, h_flex: base.h_flex, v_flex: base.v_flex, TextView: base.TextView }, {});
const context = { theme: {}, fontSize: 14 };
const item = { id: "answer", m: {} };

function renderReply(reply: object, callback?: (view: Element, key: string) => Element) {
  return render({}, item, reply, 500, { ...context, replyBlockActions: callback }, { onSize() {} }) as Element;
}

test("attaches block actions to each Markdown document while preserving the original text", () => {
  const markdown = "Before\n\n```js\nhello()\n```\n\n![photo](local.png)\n\n| A | B |\n|---|---|\n| x | y |";
  const image = "![photo](local.png)";
  const from = markdown.indexOf(image);
  const seen: Array<{ key: string; source: unknown }> = [];
  const result = renderReply({ markdown, imageBlocks: [{ from, to: from + image.length, alt: "photo" }] }, (view, key) => {
    seen.push({ key, source: view.args[1] });
    return view;
  });
  expect(seen).toEqual([
    { key: "answer/0", source: markdown.slice(0, from) },
    { key: "answer/2", source: markdown.slice(from + image.length) },
  ]);
  expect([...result.walk()].filter(node => node.kind === "TextView.markdown")).toHaveLength(2);
});

test("renders an ordinary reply without requiring block actions on other surfaces", () => {
  const markdown = "```text\nsource\n```";
  const result = renderReply({ markdown });
  const views = [...result.walk()].filter(node => node.kind === "TextView.markdown");
  expect(views).toHaveLength(1);
  expect(views[0].args[1]).toBe(markdown);
});
