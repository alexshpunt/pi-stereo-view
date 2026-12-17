import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AskStore } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The native mod ships as JavaScript.
import { AskFormController } from "../herdr/mods/stereo-view/rpc-ask-form-model.js";
// @ts-expect-error The native mod ships as JavaScript.
import { AskFormOccupant } from "../herdr/mods/stereo-view/rpc-ask-form.js";
import { defaultTypography, Element, renderInHost, setHostTheme, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import * as bridge from "./fixtures/ask-bridge-v1/records.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const theme = { background: "#ffffff", surface: "#f5f5f6", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(theme, 520); });
afterEach(() => vi.unstubAllGlobals());

test("a long context and three options can use the full space above the footer", () => {
  const question = { id: "size", label: "Size fixture", prompt: "Pick a fixture size", type: "single",
    context: "# A long context\n\n" + "detail\n".repeat(100),
    options: [{ value: "s", label: "Small" }, { value: "m", label: "Medium" }, { value: "l", label: "Large" }] };
  const store = new AskStore({ onChange: () => controller.storeChanged(), now: () => 1000 });
  const controller = new AskFormController({ store, wake: () => {}, after: () => {}, writable: () => true,
    call: async () => ({ outcome: "answered" }),
    editorHost: { create: ({ text }: { text: string }) => ({ value: () => text, on: () => {}, release: () => {}, focus: () => {} }) } });
  store.receive(bridge.state(true));
  store.receive(bridge.snapshot("e1", 0, [bridge.flow("f1", { questions: [question] })]));
  const occupant = new AskFormOccupant({ controller });
  const ctx = { t: theme, typography: defaultTypography, placement: "peek", width: 520, height: 800, wake: () => {},
    fitHeight: () => {}, fold: (open: boolean) => new Element("fold", [open]), icon: (name: string) => new Element("icon", [name]) };
  const draw = () => renderInHost(() => occupant.render("expanded", ctx) as Element);
  let tree = draw();
  const measure = (id: string, height: number) => tree.byId(id).fire("on_size_change", { width: 400, height });
  measure("rpc-ask-step-content-f1-0-1", 250);
  measure("rpc-ask-question-rest-f1-0-1", 175);
  measure("rpc-ask-options-scroll-f1-0-1", 70);
  measure("rpc-ask-options-content-f1-0-1", 150);
  measure("rpc-ask-context-reader-f1-0-1", 50);
  measure("rpc-ask-context-reader-f1-0-1-content", 1000);
  tree = draw();
  // The available-height measurement must come from the full parent, not the
  // previous, already-clipped allocation. Otherwise it can never grow back.
  expect(tree.byId("rpc-ask-step-content-f1-0-1").styles.has("flex_1")).toBe(true);
  measure("rpc-ask-step-content-f1-0-1", 600);
  tree = draw();
  expect(tree.byId("rpc-ask-options-frame").styles.get("h")?.[0]).toBe(150);
});
