import { beforeEach, describe, expect, test, vi } from "vitest";
import { defaultTypography, Element, setHostTheme, setHostTypography, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

// @ts-expect-error The Herdr mod ships as JavaScript and runs against the host API.
import { AskWidthProbe, renderFrozenPeekWidthProbe } from "../herdr/mods/stereo-view/rpc-ask-peek-width-probe.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the host API.
import { askPalette } from "../herdr/mods/stereo-view/rpc-ask-form.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the host API.
import { readDraft } from "../herdr/mods/stereo-view/rpc-ask-form-answers.js";

const theme = { background: "#ffffff", surface: "#f5f5f6", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };

const flow = {
  flowId: "f1", revision: 2, title: "Frozen",
  draft: { v: 1, step: 0, answers: { q1: { values: ["a"], note: "kept note" } }, types: {} },
  questions: [
    { id: "q1", label: "First", prompt: "Pick first", type: "single", options: [{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }],
      context: "inline only", contextClipped: true, contextLength: 40 },
    { id: "q2", label: "Second", prompt: "Pick second with a longer prompt", type: "multi",
      options: [{ value: "c", label: "Gamma", recommended: true }, { value: "d", label: "Delta" }] },
  ],
};
const contexts = new Map([["q1", { text: "inline only and the rest of the frozen context line", total: 40, state: "done" }]]);
const texts = (tree: Element) => [...tree.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));

beforeEach(() => {
  vi.stubGlobal("window", windowHost);
  setHostTheme(theme, 520);
  setHostTypography({ ...defaultTypography, revision: 3, zoom: 1 });
});

describe("passive frozen peek width probe", () => {
  test("lays out every frozen step and full context once and reports unzoomed DIP", () => {
    const form = readDraft(flow, flow.draft) ?? { step: 0, answers: {}, types: {}, skipped: [], comments: { submit: "", cancel: "" } };
    const sizes: number[] = [];
    const tree = renderFrozenPeekWidthProbe({
      basis: { flow, form, contexts }, typography: defaultTypography, t: theme, palette: askPalette(theme), zoom: 1.1, renderKey: "g1",
      onSize: (width: number) => sizes.push(width),
    }) as Element;
    const probe = tree.byId("rpc-ask-width-probe-g1");
    const all = texts(tree);
    expect(all).toContain("Pick first");
    expect(all).toContain("Pick second with a longer prompt");
    const markdown = [...tree.walk()].filter(node => node.kind === "TextView.markdown").map(node => node.args[1]);
    expect(markdown).toContain("inline only and the rest of the frozen context line");
    expect(all).toContain("kept note");
    // Review step of the same frozen form is included as well as both question steps.
    expect(all).toContain("Review");
    expect(all).toContain("Alpha");
    // No transient editor or status chrome contributes to the deck width.
    expect([...tree.walk()].some(node => node.identifier === "rpc-ask-editor")).toBe(false);
    expect(all).not.toContain("This form is open in another view.");
    probe.fire("on_size_change", { width: 660, height: 100 });
    expect(sizes).toEqual([600]);
  });

  test("the probe controller measures ready bases and replies through terminal.peek.width", async () => {
    const replies: any[] = [];
    const wake = vi.fn();
    const hosts: any[] = [];
    const spawnStream = () => {
      const stream: any = {
        lines: [] as Array<(line: string) => void>, exits: [] as Array<(info: any) => void>, kills: 0,
        onLine(handler: (line: string) => void) { stream.lines.push(handler); },
        onExit(handler: (info: any) => void) { stream.exits.push(handler); },
        emit(record: object) { for (const line of stream.lines) line(JSON.stringify(record)); },
        write(line: string) {
          const message = JSON.parse(line);
          if (message.op === "ask" && message.call === "state") {
            stream.emit({ type: "response", rq: message.rq, result: { status: "open", revision: 2 } });
          } else if (message.op === "ask" && message.call === "context") {
            const remaining = 40 - message.offset;
            stream.emit({ type: "response", rq: message.rq, result: { text: "y".repeat(remaining), from: message.offset, to: 40, total: 40 } });
          }
        },
        kill() { stream.kills++; },
      };
      hosts.push(stream);
      return stream;
    };
    const host = {
      spawnStream, run: (name: string, args: unknown) => replies.push({ name, args }),
      typography: () => ({ ...defaultTypography, revision: 3 }), theme: () => theme, settings: () => ({ zoom: 1 }),
    };
    const probe = new AskWidthProbe({ host, palette: askPalette, wake });
    probe.handle(JSON.stringify({
      v: 1, type: "peek-width", key: "k1", terminal: "machine/helper", flowId: "f1",
      route: { socket: "/tmp/pi-rpc-preview-Abc123/s", owner: 11, pid: 22, session: "sess-1", machine: null },
    }));
    expect(hosts).toHaveLength(1);
    hosts[0].emit({ v: 1, type: "ask.snapshot", epoch: "e1", seq: 0, flows: [flow] });
    for (let i = 0; i < 40; i++) await Promise.resolve();
    expect(wake).toHaveBeenCalled();
    const tree = probe.render() as Element;
    const measure = [...tree.walk()].find(node => String(node.identifier ?? "").startsWith("rpc-ask-width-probe-") && node.handlers.has("on_size_change"));
    expect(measure).toBeDefined();
    measure!.fire("on_size_change", { width: 500, height: 50 });
    expect(replies.at(-1)).toEqual({ name: "terminal.peek.width", args: {
      v: 1, key: "k1", terminal: "machine/helper", flowId: "f1", status: "measured", width: 500,
      stamp: {
        route: { socket: "/tmp/pi-rpc-preview-Abc123/s", owner: 11, pid: 22, session: "sess-1", machine: null },
        terminal: "machine/helper", flowId: "f1", revision: 2, epoch: "e1", seq: 0,
        basisGeneration: expect.stringMatching(/^.+$/u), typographyRevision: 3,
      },
    } });
    expect(replies.slice(0, -1).every(reply => reply.name === "terminal.peek.width" && reply.args.status === "pending")).toBe(true);
    expect(replies.slice(0, -1).every(reply => !("width" in reply.args))).toBe(true);
    expect(hosts[0].kills).toBe(1);
    probe.close();
    expect(hosts[0].kills).toBeGreaterThan(0);
  });
});
