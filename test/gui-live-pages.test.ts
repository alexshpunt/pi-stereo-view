import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, SessionManager } from "@earendil-works/pi-coding-agent";
import type { MarkdownTheme } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";
import { LivePageSession } from "../src/gui-live-page-session.ts";
import { LIVE_PAGE_BYTES_LIMIT, readReplyLivePage, replyLivePages } from "../src/gui-live-pages.ts";
import { attachTreeStream } from "../src/gui-stream.ts";
import { GuiTree, type ServerMessage } from "../src/gui-tree.ts";

const html = "<!doctype html>\n<h1>Report</h1>";
const fence = (info: string, body = html): string => `\`\`\`html live ${info}\n${body}\n\`\`\``;
const one = (markdown: string, streaming = false) => {
  const { pages } = replyLivePages(markdown, streaming);
  expect(pages).toHaveLength(1);
  return pages[0]!;
};

const theme = {} as MarkdownTheme;
const message = (text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage => ({
  role: "assistant", content: [{ type: "text", text }], timestamp: 0, api: "openai-responses", provider: "openai", model: "fixture", stopReason,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

const guiTree = (assistant: AssistantMessageComponent) => {
  const entries = [{ source: assistant, owner: assistant, component: assistant, spacing: [], compact: false, kind: "dialogue", search: () => ({}) }];
  return new GuiTree(() => ({ beginFrame() {}, entries: () => entries }) as never);
};

const tree = (assistant: AssistantMessageComponent) => guiTree(assistant).open("chat");

function replyId(stream: ReturnType<typeof tree>): string {
  const snap = stream.snapshot()[0];
  if (snap?.t === "snap" && snap.items[0]?.m?.replyMarkdown) return snap.items[0].id;
  throw new Error("Expected a Markdown row");
}

test("maps a top-level inline or workspace fence to LF-normalized Markdown without advertising its document", () => {
  const first = fence("id=report height=420 width=640");
  const second = fence("id=local width=100% src=./out/my%20report.htm", "");
  const source = ["# Before 🌱", first, second, "## After"].join("\n\n");
  const { pages } = replyLivePages(source.replaceAll("\n", "\r\n"), false);
  expect(pages.map(page => page.block)).toEqual([
    { from: source.indexOf(first), to: source.indexOf(first) + first.length, id: "report", height: 420, width: 640,
      closed: true, hash: expect.stringMatching(/^[0-9a-f]{64}$/) },
    { from: source.indexOf(second), to: source.indexOf(second) + second.length, id: "local", height: 360, src: "./out/my%20report.htm",
      closed: true, hash: expect.stringMatching(/^[0-9a-f]{64}$/) },
  ]);
  expect(pages[0].text).toBe(html);
  expect(pages[0].block.hash).not.toBe(one(fence("id=report", "<p>New report</p>")).block.hash);
});

test("reserves a valid open fence while streaming and rejects incomplete or malformed settled fences", () => {
  const pending = "````html live id=chart height=220\n<p>Partial\n```";
  expect(one(pending, true).block).toMatchObject({ id: "chart", height: 220, closed: false, hash: "" });
  expect(replyLivePages(pending, false)).toEqual({ pages: [], sources: [{ from: 0, to: pending.length }] });
  expect(one(`${pending}\x60`).block.closed).toBe(true);
  expect(one("~~~html live id=tilde height=2000\n<h1>A</h1>\n~~~").block.height).toBe(1600);
  const normal = fence("id=valid");
  for (const invalid of [normal.replace("html live", "html"), normal.replace("html live", "html Live"),
    normal.replace("html live", "html lively"), `\`\`\`\`md\n${normal}\n\`\`\`\``, "> " + normal.replaceAll("\n", "\n> "),
    "- " + normal.replaceAll("\n", "\n  "),
    fence("height=360"), fence("id=valid id=twice"), fence("id=invalid.name"), fence(`id=${"a".repeat(65)}`),
    fence("id=valid height=0"), fence("id=valid width=80%"), fence("id=valid eager=yes"), fence("id=valid", ""),
    fence("id=valid", "x".repeat(LIVE_PAGE_BYTES_LIMIT + 1)), normal + "\n\n" + fence("id=valid", "<p>Duplicate</p>")]) {
    expect(replyLivePages(invalid, false).pages, invalid.slice(0, 100)).toEqual([]);
  }
  expect(replyLivePages(Array.from({ length: 10 }, (_, index) => fence(`id=p${index}`)).join("\n\n"), false).pages).toHaveLength(8);
});

test("reads only bounded UTF-8 HTML inside the Pi workspace", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stereo-live-pages-"));
  const cwd = join(dir, "workspace");
  try {
    await mkdir(cwd);
    await Promise.all([
      writeFile(join(cwd, "my report.html"), html), writeFile(join(dir, "outside.html"), html), writeFile(join(cwd, "notes.txt"), html),
      writeFile(join(cwd, "too-big.html"), "x".repeat(LIVE_PAGE_BYTES_LIMIT + 1)), writeFile(join(cwd, "bad-utf8.html"), Buffer.from([0xff, 0x00])),
    ]);
    await Promise.all([
      symlink(join(dir, "outside.html"), join(cwd, "external.html")), symlink(join(cwd, "notes.txt"), join(cwd, "different-type.html")),
    ]);
    expect(await readReplyLivePage(one(fence("id=inline")), cwd)).toEqual({ html });
    const source = (ref: string) => fence(`id=report src=${ref}`, "");
    expect(await readReplyLivePage(one(source("./my%20report.html")), cwd)).toEqual({ html });
    for (const ref of ["./missing.html", "./external.html", "./different-type.html", "./too-big.html", "./bad-utf8.html"]) {
      expect(await readReplyLivePage(one(source(ref)), cwd), ref).toEqual({ error: expect.any(String) });
    }
    for (const ref of ["../outside.html", "%2e%2e/outside.html", "/tmp/outside.html", "C:%5Coutside.html", "https://example.invalid/page.html",
      "./notes.txt", "./my%00report.html", "./my%0Areport.html", "./report%2ehtml%3fdownload", "./my%2report.html"]) {
      const reply = source(ref);
      expect(replyLivePages(reply, false), ref).toEqual({ pages: [], sources: [{ from: 0, to: reply.length }] });
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("keeps a closed streamed document unrequested until Pi binds the real entry, then reuses that ID on replay", () => {
  const manager = SessionManager.inMemory("/tmp");
  const session = new LivePageSession(manager);
  const native = new AssistantMessageComponent(undefined, false, theme);
  const pending = "```html live id=report height=420\n<h1>Partial</h1>";
  native.updateContent(message(pending, "pending"), true);
  const stream = tree(native);
  const id = replyId(stream);
  expect(stream.replyMarkdown(1, id)).toEqual({ t: "replyMarkdown", rq: 1, id, markdown: pending });
  const open = stream.replyMarkdown(2, id, session);
  expect(open.livePages).toMatchObject([{ id: "report", height: 420, closed: false }]);
  expect(open.liveEntry).toBeUndefined();
  const settled = message(fence("id=report height=420"));
  native.updateContent(settled, true);
  stream.invalidateRows();
  const closed = stream.replyMarkdown(3, id, session);
  const block = closed.livePages![0];
  expect(block.closed).toBe(true);
  expect(closed.liveEntry).toBeUndefined();
  expect(stream.livePage(id, block.from, block.hash, session)).toBeUndefined();
  native.updateContent(settled, false);
  stream.invalidateRows();
  expect(stream.replyMarkdown(4, id, session).liveEntry).toBeUndefined();
  const entryId = manager.appendMessage(settled);
  manager.appendCustomEntry("notice", { visible: true });
  const saved = stream.replyMarkdown(5, id, session);
  expect(saved).toMatchObject({ liveSession: manager.getSessionId(), liveEntry: entryId });
  expect(stream.livePage(id, block.from, block.hash, session)?.text).toBe(html);
  expect(stream.livePage(id, block.from + 1, block.hash, session)).toBeUndefined();
  expect(stream.livePage(id, block.from, "0".repeat(64), session)).toBeUndefined();
  const replay = tree(new AssistantMessageComponent(settled, false, theme, "", 1, [], entryId));
  expect(replay.replyMarkdown(6, replyId(replay), new LivePageSession(manager))).toMatchObject({ liveEntry: entryId, liveSession: manager.getSessionId() });
  // Identical text (or a guessed native ID) is not sufficient to authorize another page's storage identity.
  const impostor = tree(new AssistantMessageComponent(message(fence("id=report height=420")), false, theme, "", 1, [], entryId));
  expect(impostor.replyMarkdown(7, replyId(impostor), session).liveEntry).toBeUndefined();
});

class TestSocket extends EventEmitter {
  destroyed = false;
  writableNeedDrain = false;
  readonly sent: ServerMessage[] = [];
  setTimeout() {}
  setNoDelay() {}
  write(line: string) { this.sent.push(JSON.parse(line)); }
  request(message: object) { this.emit("data", Buffer.from(JSON.stringify(message) + "\n")); }
}

test("the reply stream fetches the current fence on demand, never a path from the wire request", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "stereo-live-wire-"));
  const manager = SessionManager.inMemory(cwd);
  const session = new LivePageSession(manager);
  const valid = fence("id=report src=./report.html", "");
  const invalid = fence("id=unsupported src=./report.txt", "");
  const value = message(`${valid}\n\n${invalid}`);
  const native = new AssistantMessageComponent(value, false, theme, "", 1, [], manager.appendMessage(value));
  const socket = new TestSocket();
  const stop = attachTreeStream(socket as unknown as Socket, guiTree(native), "chat", "", 0, undefined, undefined, () => session);
  try {
    expect(socket.sent[0]).toMatchObject({ t: "cap", replyLivePages: true });
    const snap = socket.sent.find(item => item.t === "snap");
    const id = snap?.items[0]?.id;
    expect(id).toBeDefined();
    socket.request({ op: "replyMarkdown", rq: 1, id });
    expect(socket.sent.at(-1)).toMatchObject({ t: "replyMarkdown", rq: 1 });
    expect(socket.sent.at(-1)).not.toHaveProperty("livePages");
    socket.request({ op: "replyMarkdown", rq: 2, id, livePages: true });
    const reply = socket.sent.at(-1);
    expect(reply?.t).toBe("replyMarkdown");
    if (reply?.t !== "replyMarkdown") throw new Error("Missing Markdown reply");
    const block = reply.livePages?.[0];
    expect(block?.src).toBe("./report.html");
    const source = reply.liveSources?.[0];
    expect(source).toBeDefined();
    expect(reply.markdown?.slice(source?.from, source?.to)).toBe(invalid);
    await Promise.all([writeFile(join(cwd, "report.html"), html), writeFile(join(cwd, "other.html"), "<h1>Other</h1>")]);
    socket.request({ op: "replyLivePage", rq: 3, id, from: block?.from, hash: block?.hash, src: "./other.html" });
    await expect.poll(() => socket.sent.find(item => item.t === "replyLivePage" && item.rq === 3))
      .toMatchObject({ t: "replyLivePage", rq: 3, result: { html: expect.stringMatching(/^<!doctype html>.*<style>[^<]+<\/style>\n<h1>Report<\/h1>$/s) } });
    socket.request({ op: "replyLivePage", rq: 4, id, from: block?.from, hash: "0".repeat(64), src: "./report.html" });
    expect(socket.sent.at(-1)).toMatchObject({ t: "replyLivePage", rq: 4, result: { error: expect.any(String) } });
  } finally {
    stop();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the reply stream gives live documents the reply font before authored styles", async () => {
  const cwd = "/tmp";
  const manager = SessionManager.inMemory(cwd);
  const session = new LivePageSession(manager);
  const page = "<!DOCTYPE html><!-- before head --><html lang='en'><head data-fixture>"
    + "<style>@layer page { html { font-family: monospace; } }</style></head><body>Fixture</body></html>";
  const source = fence("id=font", page);
  const reply = message(source);
  const native = new AssistantMessageComponent(reply, false, theme, "", 1, [], manager.appendMessage(reply));
  const socket = new TestSocket();
  const stop = attachTreeStream(socket as unknown as Socket, guiTree(native), "chat", "", 0, undefined, undefined, () => session);
  try {
    const id = socket.sent.find(item => item.t === "snap")?.items[0]?.id;
    const block = one(source).block;
    socket.request({ op: "replyLivePage", rq: 1, id, from: block.from, hash: block.hash });
    await expect.poll(() => socket.sent.find(item => item.t === "replyLivePage" && item.rq === 1)).toMatchObject({
      result: { html: expect.stringMatching(/^<!DOCTYPE html><!-- before head --><html lang='en'><head data-fixture><style>\s*@layer\s*\{[^<]*font-family:\s*Arial[^<]*<\/style><style>@layer page/) },
    });
  } finally { stop(); }
});
