import { afterEach, beforeEach, expect, test, vi } from "vitest";
// @ts-expect-error The mod runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
// @ts-expect-error The mod ships as JavaScript.
import { paintToolImageDialog } from "../herdr/mods/stereo-view/tool-renderers/image-dialog.js";
import { defaults } from "../src/preferences.ts";
import { Element, setHostTheme, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
const native = vi.hoisted(() => ({ open: vi.fn((_options: unknown) => "overlay"), close: vi.fn() }));
vi.mock("herdr", async () => ({ ...(await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host,
  openOverlay: native.open, closeOverlay: native.close }));

const theme = { background: "#fff", surface: "#fff", foreground: "#111", raised: "#eee", muted: "#666",
  dim: "#777", hover: "#ddd", border: "#ccc", accent: "#16c", selection: "#def", working: "#970", blocked: "#c32", done: "#26e" };
const path = `data/stereo-view/images/session/${"a".repeat(64)}.png`;
const bitmap = { id: "bitmap", mime: "image/png", w: 800, h: 400 };
const row = { id: "user-1", kind: "user", text: "See attachments", turn: 1, imageCount: 1,
  fileAttachments: ["long-report.pdf", "notes.txt"] };

beforeEach(() => {
  vi.stubGlobal("window", { ...windowHost, viewport_size: () => ({ width: 1000, height: 800 }) });
  setHostTheme(theme, 520);
  native.open.mockClear(); native.close.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

function fixture() {
  let receive = (_line: string) => {};
  const requests: any[] = [];
  const stream = { onLine: (fn: typeof receive) => { receive = fn; }, onExit: () => {}, kill: () => {},
    write: (line: string) => {
      const message = JSON.parse(line); requests.push(message);
      if (message.op === "user-image") queueMicrotask(() => receive(JSON.stringify({ type: "response", rq: message.rq, result: bitmap })));
    } };
  const view = new RpcPreviewView(viewContext(), () => stream, { get: () => path }, () => true);
  const draw = (): Element => view.render();
  draw();
  for (const packet of [{ type: "reset" }, { type: "rows", at: 0, rows: [row] },
    { type: "ready", count: 1, display: defaults, composer: { writable: true },
      history: { sessionId: "fixture", branch: 1, start: 0, total: 1, before: null } }]) receive(JSON.stringify(packet));
  draw().byId("rpc-history-area").fire("on_size_change", { width: 1168, height: 1200 });
  view.syncVisible();
  return { view, draw, requests };
}

test("attached image opens the image viewer and its close button and scrim dismiss it", async () => {
  const { view, draw, requests } = fixture();
  try {
    draw();
    await vi.waitFor(() => expect(requests.some(r => r.op === "user-image" && r.id === row.id && r.index === 0)).toBe(true));
    await vi.waitFor(() => expect([...draw().walk()].some(node => node.identifier === "rpc-user-image-user-1:0")).toBe(true));
    const thumbnail = draw().byId("rpc-user-image-user-1:0");
    expect([...thumbnail.walk()].some(node => node.kind === "image" && node.args[0] === path)).toBe(true);
    thumbnail.fire("on_click");
    expect(native.open).toHaveBeenCalledOnce();
    const options = native.open.mock.calls[0]![0] as any;
    expect(options.props.toolImageDialog.path).toBe(path);
    const dialog = paintToolImageDialog({ overlay: "overlay", ...options.props });
    expect([...dialog.walk()].some((node: Element) => node.kind === "image" && node.args[0] === path)).toBe(true);
    dialog.byId("stereo-tool-image-close").fire("on_click");
    expect(native.close).toHaveBeenCalledWith("overlay");
    const scrim = [...dialog.walk()].find((node: Element) => node.handlers.has("on_click") && node.styles.has("inset_0"));
    expect(scrim).toBeDefined();
    scrim!.fire("on_click");
    expect(native.close).toHaveBeenCalledTimes(2);
  } finally { view.close(); }
});

test("file attachments are rendered as individually truncated chips with full-name tooltips", () => {
  const { view, draw } = fixture();
  try {
    const tree = draw().byId(`rpc-turn-part-${row.id}`);
    for (const name of row.fileAttachments) {
      const chip = [...tree.walk()].find(node => node.nodes.includes(name));
      expect(chip).toBeDefined();
      expect(chip!.styles.has("truncate")).toBe(true);
      expect(chip!.styles.get("tooltip")).toEqual([name]);
    }
  } finally { view.close(); }
});
