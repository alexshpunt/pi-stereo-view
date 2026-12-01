import { createHash } from "node:crypto";
import { Marked } from "marked";
import { defaultTreeAdapter, parse } from "parse5";
import { LIVE_PAGE_FONT_STYLE } from "../herdr/mods/stereo-view/rich-replies.js";
import { readWorkspaceFile, workspaceFilePath } from "./gui-workspace-file.ts";

export const LIVE_PAGE_BYTES_LIMIT = 128 * 1024;
const MAX_PAGES = 8;
const MAX_SIDE = 1600;
const MAX_SOURCE_CHARS = 2048;
const lexer = new Marked();
const OPEN = /^ {0,3}(`{3,}|~{3,})[\t ]*html[\t ]+live(?=[\t \n]|$)([^\n]*)/;
const HTML_PATH = /\.html?$/i;
const PAGE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface ReplyLiveSource {
  /** UTF-16 offsets into LF-normalized Markdown. */
  from: number;
  to: number;
}

export interface ReplyLivePageBlock extends ReplyLiveSource {
  id: string;
  height: number;
  width?: number;
  src?: string;
  closed: boolean;
  hash: string;
}

export type ReplyLivePageResult = { html: string } | { error: string };
interface LivePage { block: ReplyLivePageBlock; text: string }
interface Header { id: string; height: number; width?: number; src?: string }

/** Recognize only dedicated top-level fences; other Markdown and malformed fences stay selectable. */
export function replyLivePages(markdown: string, streaming: boolean): { pages: LivePage[]; sources: ReplyLiveSource[] } {
  const empty = { pages: [], sources: [] };
  if (!markdown.includes("html") || !markdown.includes("live")) return empty;
  const source = markdown.replace(/\r\n?/g, "\n");
  let tokens: ReturnType<typeof lexer.lexer>;
  try { tokens = lexer.lexer(source); } catch { return empty; }
  const candidates: LivePage[] = [];
  const sources: ReplyLiveSource[] = [];
  const keepSource = (range: ReplyLiveSource) => { if (sources.length < MAX_PAGES) sources.push(range); };
  const seen = new Set<string>();
  const duplicate = new Set<string>();
  let at = 0;
  for (const token of tokens) {
    if (!source.startsWith(token.raw, at)) return empty;
    const from = at;
    at += token.raw.length;
    if (token.type !== "code" || token.codeBlockStyle === "indented") continue;
    const opening = OPEN.exec(token.raw);
    if (!opening) continue;
    const range = { from, to: at };
    const header = attributes(opening[2]!);
    if (!header) { keepSource(range); continue; }
    if (seen.has(header.id)) { duplicate.add(header.id); keepSource(range); continue; }
    seen.add(header.id);
    const fence = opening[1]!;
    const trailing = token.raw.slice(opening[0].length);
    const closed = new RegExp(`\\n {0,3}${fence[0]}{${fence.length},}[\\t ]*\\n*$`).test(trailing);
    const text = token.text;
    const validBody = header.src ? sourcePath(header.src) : !closed || validInlineHtml(text);
    if (!validBody || (!closed && !streaming) || candidates.length >= MAX_PAGES) {
      keepSource(range);
      continue;
    }
    // Open fences keep their reservation without hashing the partial document on every token.
    const hash = !closed ? "" : createHash("sha256").update(JSON.stringify([header.id, header.src ?? null, header.src ? "" : text])).digest("hex");
    candidates.push({ block: { ...range, ...header, closed, hash }, text });
  }
  const pages = candidates.filter(({ block }) => {
    if (!duplicate.has(block.id)) return true;
    keepSource({ from: block.from, to: block.to });
    return false;
  });
  return { pages, sources };
}

function attributes(info: string): Header | undefined {
  const attrs = new Map<string, string>();
  for (const token of info.trim().split(/[ \t]+/).filter(Boolean)) {
    const match = /^(id|height|width|src)=(\S+)$/.exec(token);
    if (!match || attrs.has(match[1]!)) return undefined;
    attrs.set(match[1]!, match[2]!);
  }
  const id = attrs.get("id") ?? "";
  const height = pixels(attrs.get("height"), 360);
  const width = attrs.get("width") === "100%" ? undefined : pixels(attrs.get("width"));
  const src = attrs.get("src");
  if (!PAGE_ID.test(id) || !height || width === false) return undefined;
  return { id, height, ...(width ? { width } : {}), ...(src ? { src } : {}) };
}

function pixels(text: string | undefined, fallback?: number): number | undefined | false {
  if (text === undefined) return fallback;
  const value = Number(text);
  return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(value) ? Math.min(MAX_SIDE, value) : false;
}

function validInlineHtml(text: string): boolean {
  return !!text.trim() && !text.includes("\0") && Buffer.byteLength(text) <= LIVE_PAGE_BYTES_LIMIT;
}

function sourcePath(src: string): boolean {
  const path = src.length <= MAX_SOURCE_CHARS ? workspaceFilePath(src) : undefined;
  return !!path && !/[\x00-\x1f\x7f]/.test(path) && HTML_PATH.test(path);
}

/** Insert the reply's fallback before authored styles without reserializing the page. */
export function withReplyFont(html: string): string {
  const document = parse(html, { sourceCodeLocationInfo: true });
  const root = document.childNodes.find(defaultTreeAdapter.isElementNode);
  const head = root?.childNodes.filter(defaultTreeAdapter.isElementNode).find(node => node.tagName === "head");
  const doctype = document.childNodes.find(defaultTreeAdapter.isDocumentTypeNode);
  const offset = head?.sourceCodeLocation?.startTag?.endOffset
    ?? root?.sourceCodeLocation?.startTag?.endOffset
    ?? doctype?.sourceCodeLocation?.endOffset
    ?? (html.startsWith("\uFEFF") ? 1 : 0);
  return html.slice(0, offset) + LIVE_PAGE_FONT_STYLE + html.slice(offset);
}

/** Use only a block already validated against the current reply, never a path from the wire request. */
export async function readReplyLivePage(page: LivePage, cwd: string): Promise<ReplyLivePageResult> {
  if (!page.block.closed) return { error: "The live page fence is incomplete" };
  if (!page.block.src) return { html: page.text };
  const bytes = await readWorkspaceFile(cwd, page.block.src, LIVE_PAGE_BYTES_LIMIT, path => HTML_PATH.test(path));
  if (bytes) {
    try {
      const html = decoder.decode(bytes);
      if (html.trim() && !html.includes("\0")) return { html };
    } catch { /* not UTF-8 */ }
  }
  return { error: "Could not read the HTML file from this Pi workspace" };
}
