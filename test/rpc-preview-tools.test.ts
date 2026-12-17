import { expect, test } from "vitest";
// @ts-expect-error The Herdr mod is plain JavaScript without TypeScript declarations.
import { renderToolBody } from "../herdr/mods/stereo-view/rpc-legacy-tool-details.js";

const bitmap = { id: "image", w: 200, h: 100 };

function render(unifiedTypography: boolean, themeName = "paper") {
  const calls: unknown[] = [];
  class Element {
    constructor() {
      return new Proxy(this, { get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        return (value: unknown) => {
          if (prop === "static_code") calls.push(value);
          return receiver;
        };
      } });
    }
  }
  const element = () => new Element();
  const native = {
    div: element,
    v_flex: element,
    TextView: { markdown(id: string, value: string) { calls.push({ id, value }); return element(); } },
  };
  const ctx = {
    width: 100, fontSize: 14, monoSize: 13, fontFamily: unifiedTypography ? "UI" : undefined,
    unifiedTypography, theme: { muted: themeName === "paper" ? "#69696b" : "#96989c" }, toolGap: 8, partGap: 4,
    // These records exercise order between native text and image, not image transport.
    replyImage(_bitmap: typeof bitmap, width: number, height: number) { calls.push({ width, height }); return element(); },
  };
  renderToolBody(native, { id: "call", name: "codemode" }, {
    args: { code: "text('example')" },
    content: [
      { type: "text", text: "First result" },
      { type: "text", text: "A second fragment with ``` in its text" },
      { type: "image", bitmap },
      { type: "text", text: "After the image" },
    ],
  }, ctx);
  return calls;
}

test.each(["paper", "ink"])("puts expanded %s tool output on the card, in order, without separate text tiles", theme => {
  const calls = render(true, theme);
  expect(calls).toEqual([
    expect.objectContaining({ id: expect.stringContaining("rpc-tool-call-0"), value: expect.stringContaining("text('example')") }), true,
    expect.objectContaining({ id: expect.stringContaining("rpc-result-call-0"),
      value: "````text\nFirst result\n\nA second fragment with ``` in its text\n````" }), true,
    { width: 100, height: 50 },
    expect.objectContaining({ id: expect.stringContaining("rpc-result-call-3"), value: "```text\nAfter the image\n```" }), true,
  ]);
});

test("keeps the previous code panels in the single-column preview", () => {
  const calls = render(false);
  expect(calls.filter(call => call === "panel")).toHaveLength(4);
});
