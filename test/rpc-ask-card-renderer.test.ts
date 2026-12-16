import { describe, expect, test, vi } from "vitest";
// @ts-expect-error Herdr loads the native view as JavaScript.
import { renderAskCard } from "../herdr/mods/stereo-view/rpc-ask-card.js";
import { defaultTypography, Element } from "./fixtures/rpc-gui-v2-renderer-host.ts";

const theme = { background: "#ffffff", foreground: "#222222", muted: "#666666", working: "#bd6e1d", hover: "#eeeeee", accent: "#336699", solid: "#234d42", solid_foreground: "#ffffff" };
const icon = (name: string, color: string) => new Element("icon", [name, color]);
const text = (element: Element) => [...element.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));

function card(answered: boolean, onAnswer = vi.fn(), questionCount = 2) {
  return { onAnswer, tree: renderAskCard({ id: "flow-1", title: "Greenhouse plans", questionCount, answered, onAnswer, t: theme, typography: defaultTypography, icon }) as Element };
}

describe("question card in Chat", () => {
  test("shows the title and question count and opens the answer on click", () => {
    const { tree, onAnswer } = card(false);
    expect(text(tree).join(" ")).toContain("Greenhouse plans");
    expect(text(tree).join(" ")).toContain("2 questions");
    const button = tree.byId("rpc-ask-card-answer-flow-1");
    expect(button.styles.has("tab_stop")).toBe(true);
    expect(button.styles.has("hover")).toBe(true);
    button.fire("on_click");
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  test("uses the warm question icon at the text cap height", () => {
    const { tree } = card(false);
    const question = [...tree.walk()].find(node => node.kind === "icon");
    expect(question?.args).toEqual(["ask-question", theme.working]);
    expect(question?.styles.get("size")?.[0]).toBeLessThan(defaultTypography.roles["composer.body"].sizeDip);
  });

  test.each(["enter", "space"])("opens the answer with %s", key => {
    const { tree, onAnswer } = card(false);
    const stop = vi.fn();
    tree.byId("rpc-ask-card-answer-flow-1").fire("on_key_down", { keystroke: key }, { stop_propagation: stop });
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test("keeps the answered card without an answer action", () => {
    const { tree, onAnswer } = card(true, vi.fn(), 1);
    expect(text(tree).join(" ")).toContain("Greenhouse plans");
    expect(text(tree).join(" ")).toContain("1 question");
    expect([...tree.walk()].some(node => node.identifier === "rpc-ask-card-answer-flow-1")).toBe(false);
    expect(onAnswer).not.toHaveBeenCalled();
  });
});
