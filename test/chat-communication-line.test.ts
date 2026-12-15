import { expect, test } from "vitest";
// @ts-expect-error The native view is JavaScript loaded by Herdr.
import { renderCommunicationLine } from "../herdr/mods/stereo-view/chat-communication-line.js";
// @ts-expect-error The native view is JavaScript loaded by Herdr.
import { WorkDigitMetrics } from "../herdr/mods/stereo-view/chat-work-line.js";
import { Element, defaultTypography } from "./fixtures/rpc-gui-v2-renderer-host.ts";

const theme = { background: "#fff", foreground: "#111", muted: "#888", accent: "#00f", surface: "#eee" };
const role = defaultTypography.roles["chrome.tab"];
const source = new Map<string, { title?: string; caption?: string }>();
const lookup = { getSender: (_id: string) => undefined, getState: (id: string) => source.get(id), getText: (_id: string) => "body" };
const part = { id: "c1", kind: "communication", memberIds: ["row1"], communicationKind: "message", sender: { name: "reviewer", address: "workstation/t9" } };
const base = { t: theme, role, metrics: new WorkDigitMetrics(() => {}), focus: null, hovered: false,
  open: false, onHover: () => {}, onToggle: () => {}, clock: "11:30:07", labelWeight: defaultTypography.weights.label, body: new Element("body"), inBubble: true };
type Part = { id: string; kind: string; memberIds: string[]; communicationKind: string; sender?: { name?: string; address?: string }; duration?: number };
function render(value: Part = part, overrides = {}) {
  return renderCommunicationLine({ ...base, part: value, lookup, ...overrides }) as Element;
}
function text(node: Element) { return [...node.walk()].flatMap(n => n.nodes.filter((x): x is string => typeof x === "string")).join(""); }

test("single messages show the sender in semibold and support disclosure", () => {
  let toggles = 0;
  const body = new Element("body");
  const closed = render(part, { body, onToggle: () => toggles++ });
  const heading = closed.byId("chat-work-c1");
  expect(text(heading)).toContain("reviewer");
  expect(text(heading)).toContain("11:30:07");
  const sender = [...heading.walk()].find(n => n.nodes.includes("reviewer"));
  expect(sender?.styles.get("font_weight")).toEqual([600]);
  expect([...closed.walk()]).not.toContain(body);
  heading.fire("on_click");
  heading.fire("on_key_down", { key: "enter" }, { stop_propagation() {} });
  expect(toggles).toBe(2);
  expect([...render(part, { body, open: true }).walk()]).toContain(body);
  expect(text(render({ ...part, sender: { address: "workstation/t9" } }))).toContain("workstation/t9");
  const adapted = { ...lookup, getSender: (id: string) => id === "row1" ? { name: "adapted sender" } : undefined };
  expect(text(render(part, { lookup: adapted }))).toContain("adapted sender");
});

test("a communication opening a bubble omits its redundant clock", () => {
  const heading = render(part, { opensBubble: true }).byId("chat-work-c1");
  expect(text(heading)).toContain("reviewer");
  expect(text(heading)).not.toContain("11:30:07");
  expect(text(render(part).byId("chat-work-c1"))).toContain("11:30:07");
});

test("stops and answers use metadata from their source row", () => {
  source.set("row1", { title: "Sub-agent failed", caption: "researcher · herdr:workstation/t3" });
  const failed = render({ ...part, communicationKind: "sub-agent", sender: undefined });
  expect(text(failed)).toContain("researcher");
  source.set("row1", { title: "Herdr agents stopped", caption: "alpha, beta" });
  expect(text(render({ ...part, communicationKind: "agents-stopped", sender: undefined }))).toContain("alpha, beta");
  expect(render({ ...part, communicationKind: "answer", sender: undefined }).byId("chat-work-c1")).toBeDefined();
});

test("consecutive communication uses work duration cells only at one second or more", () => {
  const group = { ...part, memberIds: ["row1", "row2"], duration: 73000 };
  const heading = render(group).byId("chat-work-c1");
  expect(text(heading)).toContain("1m 13s");
  expect(text(heading)).not.toContain("11:30:07");
  expect([...render({ ...group, duration: 999 }).walk()].some(n => n.identifier === "chat-work-c1-digit-probe-0")).toBe(false);
  expect([...render({ ...group, duration: undefined }).walk()].some(n => n.identifier === "chat-work-c1-digit-probe-0")).toBe(false);
});
