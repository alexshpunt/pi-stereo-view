import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { CompactMessage } from "./timestamps.ts";
import type { SemanticLine } from "./gui-semantic-body.ts";
import { bodyRows } from "../herdr/mods/stereo-view/wrap.js";
import { GuiImages, type GuiImagePlacement } from "./gui-images.ts";
import type { ReplyImageBlock } from "./gui-reply-images.ts";
import type { ReplyDiagramBlock } from "./gui-reply-diagrams.ts";
import type { LivePageSession } from "./gui-live-page-session.ts";
import { replyLivePages, type ReplyLivePageBlock, type ReplyLivePageResult, type ReplyLiveSource } from "./gui-live-pages.ts";
import type { DiagramResult } from "./gui-diagram-service.ts";
import { GuiProjection, type GuiProjectionRow } from "./gui-projection.ts";
import type { NativeProjectionNode } from "./native.ts";
import type { MessageChromeInput } from "../herdr/mods/stereo-view/message-chrome.js";
import { durationLabel, usageLabel } from "./recorded-metrics.ts";
import { toolDescription } from "./tool-description.ts";
import { componentText, contentText, type ContentEntry, type NativeContentIndex, type Pane as NativePane } from "./content.ts";
/** The tree panes: Chat and Activity, and Pi's single history for Combined. */
export type Pane = NativePane | "combined";

/**
 * LPT-1943 element tree: what the GUI needs to draw every native element itself.
 * Text travels unwrapped; wrapping, layout and selection are the GUI's work.
 */
export type ItemKind = "user" | "md" | "think" | "tool" | "bash" | "rows" | "tool-header" | "gap" | "separator" | "native-tool";
export interface ItemBody { t?: string; a?: string; o?: string; s?: SemanticLine[]; r?: boolean }
export interface TreeItem {
  id: string;
  k: ItemKind;
  /** Logical lines of the unwrapped text. */
  n: number;
  /** Characters of the unwrapped text. */
  c: number;
  /** Small facts: tool name, status. */
  m?: { name?: string; status?: string; description?: string; clock?: string; usage?: string; duration?: string; toolUsage?: string; turn?: number; turnStart?: boolean; depth?: number; count?: number; expanded?: boolean; projected?: boolean; replyMarkdown?: true; replyStreaming?: true; leadingRows?: number; headerRows?: number; bodyRows?: number; copy?: boolean; goTo?: boolean; clockAction?: boolean; images?: number; alignControl?: boolean; glyphs?: [string, number][]; chrome?: MessageChromeInput; turnStyle?: NativeProjectionNode["turnStyle"]; styles?: { dot: string; muted: string; dim: string; accent: string } };
  /** Body, only when it is small or the item is at the tail. */
  b?: ItemBody;
  /** Images of a tool result: id (fetched with `op: "image"`), pixel size, type. The GUI draws them under the text. */
  im?: { id: string; mime: string; w: number; h: number }[];
  /** Lines hidden by the collapsed body (what the TUI shows folded); the full body comes with `get` + `full`. */
  x?: number;
}
export type ServerMessage =
  | { t: "snap"; pane: Pane; epoch: number; rev: number; total: number; at: number; items: TreeItem[]; last: boolean }
  | { t: "delta"; pane: Pane; epoch: number; rev: number; at: number; remove: number; items: TreeItem[] }
  /** Exact wrapped rows (without the GUI's chrome rows) of items at `cols` text cells, so the GUI never estimates. */
  | { t: "heights"; pane: Pane; cols: number; ids: string[]; h: number[]; last: boolean }
  | { t: "bodies"; rq: number; bodies: Record<string, ItemBody | null>; truncated?: string[]; folded?: boolean }
  /** Every body the GUI did not have has been sent. */
  | { t: "bodiesDone"; pane: Pane }
  | { t: "cap"; rowsBatch: true; replyMarkdown: true; replyDiagrams?: true; replyLivePages?: true }
  | { t: "replyMarkdown"; rq: number; id: string; markdown: string | null; imageBlocks?: ReplyImageBlock[]; diagramBlocks?: ReplyDiagramBlock[];
      livePages?: ReplyLivePageBlock[]; liveSources?: ReplyLiveSource[]; liveSession?: string; liveEntry?: string }
  | { t: "replyDiagram"; rq: number; result: DiagramResult }
  | { t: "replyLivePage"; rq: number; result: ReplyLivePageResult }
  | { t: "rows"; rq: number; id: string; lines: readonly string[]; images?: GuiImagePlacement[] }
  | { t: "rowsBatch"; rq: number; items: { id: string; lines: readonly string[]; images?: GuiImagePlacement[] }[]; last: boolean; error?: string }
  | { t: "cp"; rq: number; pane?: Pane; id: string | null };

/** Items at the end of a pane that always carry their body: streaming happens there. */
export const TAIL = 16;
const SNAPSHOT_CHUNK = 1500;
/** Items at the end of a pane whose bodies ride the snapshot: the GUI opens there. The rest streams in afterwards. */
const FIRST_BODIES = 120;
/** A body above this is cut: the GUI shows the head and the item's real line count. */
export const BODY_LIMIT = 512 * 1024;
const ARGS_LIMIT = 64 * 1024;
// Native Markdown materializes one reply at a time; oversized replies retain the windowed ANSI path.
const NATIVE_MARKDOWN_LIMIT = 64 * 1024;
/** Collapsed form, like the folded rows of the TUI: every item's body is always on the wire, big ones cut. */
const COLLAPSED_TEXT = 20_000;
const COLLAPSED_ARGS_LINES = 12;
const COLLAPSED_OUTPUT_LINES = 10;
const COLLAPSED_PART_CHARS = 4_000;

const lineCount = (text: string): number => {
  let count = 1;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) count++;
  return count;
};
const nameOf = (component: Component): string => component.constructor.name;
const tailHash = (text: string): number => {
  let hash = text.length;
  for (let i = Math.max(0, text.length - 48); i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0;
  return hash;
};

/** Image blocks of a tool result, stored for the GUI to fetch (`op: "image"`); the item carries only id and shape. */
export const treeImages = new GuiImages();
function imageRefs(content: unknown): NonNullable<TreeItem["im"]> {
  const out: NonNullable<TreeItem["im"]> = [];
  if (!Array.isArray(content)) return out;
  for (const block of content as { type?: string; data?: unknown }[]) {
    if (block?.type !== "image" || typeof block.data !== "string") continue;
    const ref = treeImages.register(block.data);
    if (ref) out.push(ref);
  }
  return out;
}

interface ScannedRow { id: string; f: string; d: Described; entry: ContentEntry; projected?: GuiProjectionRow }
interface Described { k: ItemKind; body?: ItemBody; meta?: TreeItem["m"]; images?: NonNullable<TreeItem["im"]>; chars: number; lines: number; collapsed?: { body: ItemBody; hidden: number }; rows?: { cols: number; full: boolean; n: number } }

function describe(entry: ContentEntry): Described {
  const source = entry.source as Component & { text?: unknown; command?: unknown; outputLines?: unknown; customComponent?: unknown };
  if (entry.kind === "dialogue" && nameOf(source) === "UserMessageComponent" && typeof source.text === "string") {
    return text("user", source.text);
  }
  if ((entry.kind === "dialogue" || entry.kind === "thinking") && nameOf(source) === "AssistantMessageComponent") {
    // The pane's view of one assistant message holds its Markdown runs (dialogue) or its thinking blocks (activity).
    const native = source as { isStreaming?: boolean; lastMessage?: { stopReason?: string; content?: { type: string; text?: string; thinking?: string }[] } };
    const message = native.lastMessage;
    const children = (entry.component as { contentContainer?: { children?: Component[] } }).contentContainer?.children ?? [];
    const value = entry.kind === "thinking"
      ? (message?.content ?? []).filter(block => block.type === "thinking" && block.thinking?.trim()).map(block => block.thinking).join("\n\n")
      : children.filter(child => nameOf(child) === "Markdown").map(child => componentText(child) ?? "").join("\n\n");
    if (value) {
      const result = text(entry.kind === "thinking" ? "think" : "md", value);
      // The raw Combined tree also has assistant replies. Mark the source, not the presentation.
      if (result.k === "md" && value.length <= NATIVE_MARKDOWN_LIMIT && children.every(child => ["Markdown", "Spacer"].includes(nameOf(child)))) {
        const streaming = native.isStreaming ?? (message?.stopReason === "pending");
        result.meta = { ...result.meta, replyMarkdown: true, ...(streaming ? { replyStreaming: true } : {}) };
      }
      return result;
    }
  } else if (entry.kind === "dialogue" || entry.kind === "thinking") {
    const value = componentText(entry.component);
    if (value !== undefined) return text(entry.kind === "thinking" ? "think" : "md", value);
  }
  if (entry.kind === "shell" && typeof source.command === "string" && Array.isArray(source.outputLines)) {
    const out = source.outputLines.join("\n");
    return pair("bash", source.command, out, undefined);
  }
  const summary = entry.kind === "tool" ? entry.tool?.() : undefined;
  if (summary && !source.customComponent) {
    const result = (source as { result?: { content?: unknown } }).result;
    let args = "";
    try { args = JSON.stringify(summary.args, null, 2) ?? ""; } catch { /* unserializable arguments */ }
    const described = pair("tool", args.length > ARGS_LIMIT ? args.slice(0, ARGS_LIMIT) : args, contentText(result?.content),
      { name: summary.name, status: summary.status, description: toolDescription(summary.args).slice(0, 4096) });
    const images = imageRefs(result?.content);
    if (images.length) described.images = images;
    return described;
  }
  return { k: "rows", chars: 0, lines: 1 };
}
/** Colour and link escapes of Pi's own rows (notices render with them) have no place in the GUI's text. */
const ESCAPES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;
function text(k: ItemKind, raw: string): Described {
  const value = raw.includes("\u001b") ? raw.replace(ESCAPES, "") : raw;
  return { k, body: { t: value }, chars: value.length, lines: lineCount(value) };
}
function pair(k: ItemKind, a: string, o: string, meta: TreeItem["m"]): Described {
  return { k, body: { a, o }, meta, chars: a.length + o.length, lines: lineCount(a) + (o ? lineCount(o) : 0) };
}
const bodyChars = (body: ItemBody): number => (body.t?.length ?? 0) + (body.a?.length ?? 0) + (body.o?.length ?? 0);
const wireChars = (body: ItemBody): number => bodyChars(body) + (body.s?.reduce((n, line) => n + line.ansi.length + line.continuation.length + (line.background?.length ?? 0) + 64, 0) ?? 0);
const head = (value: string, lines: number, chars: number): string => {
  let end = 0;
  for (let n = 0; n < lines; n++) { const at = value.indexOf("\n", end); if (at < 0) { end = value.length; break; } end = at + 1; }
  if (end === 0) end = value.length;
  return value.slice(0, Math.min(end, chars)).replace(/\n$/, "");
};
/** The folded body of an item (memoized on its description) and how many lines it hides. */
function collapse(d: Described): { body: ItemBody; hidden: number } {
  if (d.collapsed) return d.collapsed;
  const body = d.body ?? {};
  let cut: ItemBody;
  if (body.t !== undefined) cut = { t: body.t.length <= COLLAPSED_TEXT ? body.t : head(body.t, Infinity, COLLAPSED_TEXT) };
  else cut = { a: head(body.a ?? "", COLLAPSED_ARGS_LINES, COLLAPSED_PART_CHARS), o: head(body.o ?? "", COLLAPSED_OUTPUT_LINES, COLLAPSED_PART_CHARS) };
  const shown = (cut.t !== undefined ? lineCount(cut.t) : 0) + (cut.a !== undefined ? lineCount(cut.a) : 0) + (cut.o ? lineCount(cut.o) : 0);
  const stored = bodyChars(cut) < bodyChars(body);
  const hidden = stored ? Math.max(1, d.lines - shown) : 0;
  d.collapsed = { body: cut, hidden };
  return d.collapsed;
}
function limited(body: ItemBody): { body: ItemBody; truncated: boolean } {
  if (bodyChars(body) <= BODY_LIMIT) return { body, truncated: false };
  const cut = (value: string | undefined, budget: number): string | undefined => value === undefined || value.length <= budget ? value : value.slice(0, budget);
  const half = BODY_LIMIT / 2;
  return { body: { t: cut(body.t, BODY_LIMIT), a: cut(body.a, half), o: cut(body.o, half) }, truncated: true };
}

/** Shared per-pane view of the native index: stable ids and cheap fingerprints. */
class PaneModel {
  private readonly ids = new WeakMap<Component, Map<string, string>>();
  private readonly described = new WeakMap<ContentEntry, { d: Described; id: string; f: string }>();
  private next = 0;
  readonly pane: Pane;
  private readonly clock: (entry: ContentEntry) => string;

  constructor(pane: Pane, clock: (entry: ContentEntry) => string) {
    this.pane = pane;
    this.clock = clock;
  }

  private idOf(entry: ContentEntry, ordinal: number): string {
    let byKey = this.ids.get(entry.source);
    if (!byKey) { byKey = new Map(); this.ids.set(entry.source, byKey); }
    const key = `${entry.kind}:${ordinal}`;
    let id = byKey.get(key);
    if (!id) { id = `${this.pane[0]}${(++this.next).toString(36)}`; byKey.set(key, id); }
    return id;
  }

  /** Entries with their ids and fingerprints; unchanged non-tail entries reuse their cached description. */
  scan(entries: readonly ContentEntry[], turns: ReadonlyMap<Component, number> = new Map()): { id: string; f: string; d: Described; entry: ContentEntry }[] {
    const occurrence = new Map<Component, number>();
    const out: { id: string; f: string; d: Described; entry: ContentEntry }[] = [];
    const hot = entries.length - TAIL;
    let previousTurn = 0;
    entries.forEach((entry, position) => {
      const ordinal = occurrence.get(entry.source) ?? 0;
      occurrence.set(entry.source, ordinal + 1);
      let cached = this.described.get(entry);
      const turn = turns.get(entry.source) ?? 0;
      const turnStart = position > 0 && turn > 0 && turn !== previousTurn;
      previousTurn = turn;
      const running = cached?.d.meta?.status === "running";
      const clock = this.clock(entry);
      if (!cached || position >= hot || running || cached.d.meta?.clock !== (clock || undefined) || cached.d.meta?.turn !== (turn || undefined) || !!cached.d.meta?.turnStart !== turnStart) {
        const d = describe(entry);
        const call = entry.kind === "tool" ? entry.tool?.() : undefined;
        const usage = usageLabel(entry.modelUsage?.(), "response");
        const duration = call?.status !== "running" ? durationLabel(call?.durationMs) : "";
        const toolUsage = call?.status !== "running" ? usageLabel(call?.usage, call?.inclusive ? "inclusive" : "tool") : "";
        if (clock || usage || duration || toolUsage || turn) d.meta = { ...d.meta, clock: clock || undefined, usage, duration, toolUsage, turn: turn || undefined, turnStart };
        const id = cached?.id ?? this.idOf(entry, ordinal);
        const f = `${id}|${d.k}|${d.lines}|${d.chars}|${d.images?.length ?? 0}|${JSON.stringify(d.meta ?? {})}|${d.body ? tailHash(d.body.t ?? d.body.o ?? d.body.a ?? "") : 0}`;
        if (!cached || cached.f !== f) { cached = { d, id, f }; this.described.set(entry, cached); }
      }
      out.push({ id: cached.id, f: cached.f, d: cached.d, entry });
    });
    return out;
  }
}

function projectedBody(row: ScannedRow, body: ItemBody): ItemBody {
  const component = row.projected?.component;
  if (!(component instanceof CompactMessage) || row.d.k === "rows") return body;
  const semantic = component.semantic();
  if (semantic.kind !== "logical") return { ...body, r: true };
  const text = semantic.lines.map(line => stripTerminalSequences(line.ansi)).join("\n");
  const size = semantic.lines.reduce((n, line) => n + line.ansi.length + line.continuation.length + (line.background?.length ?? 0), 0);
  // Do not silently discard native output: large bodies stay on Pi's width-aware fallback.
  if (size > BODY_LIMIT) return { ...body, r: true };
  return { t: text, s: semantic.lines };
}

/** `full`: the whole body (the tail, which streams); otherwise the folded one. */
function header(row: ScannedRow, full: boolean, includeBody = true): { item: TreeItem; truncated: boolean } {
  const item: TreeItem = { id: row.id, k: row.d.k, n: row.d.lines, c: row.d.chars };
  if (row.d.meta) item.m = row.d.meta;
  if (row.d.images) item.im = row.d.images;
  let truncated = false;
  if (includeBody && row.d.body && full) {
    const cut = limited(row.d.body);
    item.b = cut.body; truncated = cut.truncated;
  } else if (includeBody && row.d.body) {
    const folded = collapse(row.d);
    item.b = folded.body;
    if (folded.hidden) item.x = folded.hidden;
  }
  if (item.b) {
    item.b = projectedBody(row, item.b);
    if (item.b.s || item.b.r) delete item.x;
  }
  return { item, truncated };
}

/** The tree of every pane, shared by all open streams. */
export class GuiTree {
  private readonly models: Record<Pane, PaneModel>;
  private readonly projections: Record<Pane, GuiProjection> = { activity: new GuiProjection("activity"), chat: new GuiProjection("chat"), combined: new GuiProjection("combined") };
  private epoch = 0;
  private lastIndex: NativeContentIndex | undefined;
  private readonly index: () => NativeContentIndex | undefined;
  private readonly width: () => number;
  private readonly projected: (pane: Pane) => readonly NativeProjectionNode[] | undefined;
  private readonly projectedAction: () => void;

  constructor(index: () => NativeContentIndex | undefined, width = () => 100,
    clock: (entry: ContentEntry) => string = () => "",
    projected: (pane: Pane) => readonly NativeProjectionNode[] | undefined = () => undefined,
    projectedAction: () => void = () => {}) {
    this.index = index;
    this.width = width;
    this.projected = projected;
    this.projectedAction = projectedAction;
    this.models = { activity: new PaneModel("activity", clock), chat: new PaneModel("chat", clock), combined: new PaneModel("combined", clock) };
  }

  private rows(pane: Pane): ScannedRow[] {
    const index = this.index();
    if (!index) throw new Error("History is unavailable");
    if (index !== this.lastIndex) { this.lastIndex = index; this.epoch++; }
    index.beginFrame();
    const raw = this.models[pane].scan(index.entries(pane === "combined" ? undefined : pane), index.turnMap?.());
    const nodes = this.projected(pane);
    if (!nodes) return raw;
    const byEntry = new Map(raw.map(row => [row.entry, row]));
    const bySource = new Map(raw.map(row => [row.entry.source, row]));
    return this.projections[pane].scan(nodes).map(projected => {
      const original = byEntry.get(projected.entry) ?? bySource.get(projected.entry.source);
      const structural = projected.kind === "group" || projected.kind === "tool" || projected.kind === "output";
      const simple = projected.kind === "gap" || projected.kind === "separator";
      const base: Described = structural ? { k: "tool-header", chars: 0, lines: 1 } : simple
        ? { k: projected.kind as "gap" | "separator", chars: 0, lines: 1 }
        : projected.kind === "excerpt" || projected.kind === "notice" ? { k: "rows", chars: 0, lines: 1 }
        : original?.d ?? describe(projected.entry);
      const h = projected.header;
      const message = projected.message;
      const meta: TreeItem["m"] = { ...base.meta, turnStart: undefined, depth: projected.depth, turn: projected.turn || undefined, turnStyle: projected.turnStyle, projected: true,
        ...(h ? { name: h.name, status: h.status, description: h.description, count: h.count, expanded: h.expanded,
          images: h.images, alignControl: h.alignControl, glyphs: h.glyphs, styles: h.styles, clock: h.clock || undefined, duration: h.duration || undefined, toolUsage: h.usage || undefined } : {}),
        ...(message ? { clock: message.clock || undefined, leadingRows: message.leadingRows, headerRows: message.headerRows,
          bodyRows: message.bodyRows, copy: message.copy, goTo: message.goTo, clockAction: message.clockAction, chrome: message.chrome } : {}) };
      const content = message?.nativeText !== undefined ? text("native-tool", message.nativeText) :
        base.k === "think" && message?.bodyText !== undefined ? text("think", message.bodyText) : base;
      const d: Described = { ...content, meta };
      const f = `${projected.id}|${original?.f ?? ""}|${d.k}|${JSON.stringify(meta)}|${content === base ? "" : tailHash(content.body?.t ?? "")}`;
      return { id: projected.id, f, d, entry: projected.entry, projected };
    });
  }

  /** A stream: its own idea of what the client already has. */
  open(pane: Pane): TreeStream { return new TreeStream(this, pane); }

  /** @internal */ scanFor(pane: Pane) { return { rows: this.rows(pane), epoch: this.epoch }; }
  /** Pi's own rendered rows for one item: the fallback for elements without a native component. */
  renderRows(pane: Pane, id: string, width: number): readonly string[] {
    return this.renderScannedRow(this.rows(pane).find(row => row.id === id), width);
  }
  /** Render a row from a stream's current scan without rebuilding the entire projection. */
  renderScannedRow(row: ScannedRow | undefined, width: number): readonly string[] {
    if (!row) return [];
    const component = row.projected?.component ?? row.entry.component;
    return component instanceof CompactMessage ? component.preview(width) : component.render(width);
  }
  /** The element of the other pane at the same point of history, by Pi's own rule (NativeContentIndex.counterpart). */
  counterpart(pane: Pane, id: string): { pane: Pane; id: string } | undefined {
    const index = this.index();
    const found = this.rows(pane).find(row => row.id === id);
    if (!index || !found || pane === "combined") return undefined;
    const target = index.counterpart(found.entry.source, pane);
    if (!target) return undefined;
    const other: Pane = pane === "chat" ? "activity" : "chat";
    const row = this.rows(other).find(candidate => candidate.entry.source === target);
    return row ? { pane: other, id: row.id } : undefined;
  }
  /** Invoke only a currently visible native disclosure. */
  activate(pane: Pane, id: string): boolean {
    const row = this.rows(pane).find(candidate => candidate.id === id);
    if (!row?.projected?.activate || row.projected.header?.expanded === undefined) return false;
    row.projected.activate();
    this.projectedAction();
    return true;
  }
  defaultWidth(): number { return this.width(); }
  /** On-demand native clipboard text for a projected rows fallback; never infer it from screen escape sequences. */
  copyEntry(pane: Pane, entry: ContentEntry): string | undefined {
    const index = this.index();
    const original = index?.entries(pane === "combined" ? undefined : pane).find(candidate => candidate.source === entry.source);
    return original ? index?.copy(original, this.width()) : undefined;
  }
}

export class TreeStream {
  private sentFps: string[] = [];
  /** Items whose body the GUI already has (snapshot tail, background chunks, or asked for). */
  private readonly sentBodies = new Set<string>();
  private epoch = -1;
  private rev = 0;
  private rowsById = new Map<string, ScannedRow>();
  private rowsDirty = true;
  private readonly tree: GuiTree;
  readonly pane: Pane;

  constructor(tree: GuiTree, pane: Pane) {
    this.tree = tree;
    this.pane = pane;
  }

  /** A tree change invalidates the lookup before a pending delta is flushed. */
  invalidateRows(): void { this.rowsDirty = true; }
  private rememberRows(rows: readonly ScannedRow[]): void {
    this.rowsById = new Map(rows.map(row => [row.id, row]));
    this.rowsDirty = false;
  }
  private rowById(id: string): ScannedRow | undefined {
    if (this.rowsDirty) this.rememberRows(this.tree.scanFor(this.pane).rows);
    return this.rowsById.get(id);
  }

  private markdownRow(id: string) {
    const row = this.rowById(id);
    const markdown = row?.d.k === "md" && row.d.meta?.replyMarkdown ? row.d.body?.t : undefined;
    return row && markdown ? { row, markdown, streaming: row.d.meta?.replyStreaming === true } : undefined;
  }

  /** Raw prose is sent on demand; the ANSI stream stays the default for other clients. */
  replyMarkdown(rq: number, id: string, session?: LivePageSession): Extract<ServerMessage, { t: "replyMarkdown" }> {
    const source = this.markdownRow(id);
    const message = { t: "replyMarkdown" as const, rq, id, markdown: source?.markdown ?? null };
    if (!session || !source) return message;
    const { pages, sources } = replyLivePages(source.markdown, source.streaming);
    if (!pages.length && !sources.length) return message;
    const entryId = pages.length ? session.entryId(source.row.entry.source) : undefined;
    return { ...message, livePages: pages.map(({ block }) => block), ...(sources.length ? { liveSources: sources } : {}),
      ...(entryId ? { liveSession: session.sessionId, liveEntry: entryId } : {}) };
  }

  /** Revalidate a narrow render request against the current source, not a path passed by the client. */
  livePage(id: string, from: number, hash: string, session: LivePageSession) {
    const source = this.markdownRow(id);
    if (!source || source.streaming || !session.entryId(source.row.entry.source)) return undefined;
    return replyLivePages(source.markdown, false).pages.find(({ block }) => block.from === from && block.hash === hash && block.closed);
  }

  /** The full snapshot in chunks: headers only, bodies for the tail. */
  snapshot(): ServerMessage[] {
    const { rows, epoch } = this.tree.scanFor(this.pane);
    this.epoch = epoch;
    this.rev++;
    this.sentFps = rows.map(row => row.f);
    this.rememberRows(rows);
    this.sentBodies.clear();
    const messages: ServerMessage[] = [];
    const total = rows.length;
    let at = 0, chunk: TreeItem[] = [], bytes = 0;
    for (let index = 0; index < total; index++) {
      let item: TreeItem;
      if (index >= total - FIRST_BODIES) { this.sentBodies.add(rows[index].id); item = header(rows[index], index >= total - TAIL).item; }
      else if (rows[index].projected?.component instanceof CompactMessage) item = header(rows[index], false, false).item;
      else { item = header(rows[index], false).item; delete item.b; }
      const size = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (chunk.length && (chunk.length >= SNAPSHOT_CHUNK || bytes + size > 1_000_000)) {
        messages.push({ t: "snap", pane: this.pane, epoch, rev: this.rev, total, at, items: chunk, last: false });
        at += chunk.length; chunk = []; bytes = 0;
      }
      chunk.push(item); bytes += size;
    }
    messages.push({ t: "snap", pane: this.pane, epoch, rev: this.rev, total, at, items: chunk, last: true });
    return messages;
  }

  /** One splice against what the client has, or nothing when nothing changed. */
  delta(): ServerMessage[] | undefined {
    const { rows, epoch } = this.tree.scanFor(this.pane);
    if (epoch !== this.epoch) return this.snapshot();
    this.rememberRows(rows);
    const fps = rows.map(row => row.f);
    const old = this.sentFps;
    let start = 0;
    while (start < old.length && start < fps.length && old[start] === fps[start]) start++;
    let oldEnd = old.length, newEnd = fps.length;
    while (oldEnd > start && newEnd > start && old[oldEnd - 1] === fps[newEnd - 1]) { oldEnd--; newEnd--; }
    if (start === oldEnd && start === newEnd) return undefined;
    this.sentFps = fps;
    this.rev++;
    const total = rows.length;
    const items = rows.slice(start, newEnd).map((row, i) => header(row, start + i >= total - TAIL || newEnd - start <= TAIL).item);
    return [{ t: "delta", pane: this.pane, epoch, rev: this.rev, at: start, remove: oldEnd - start, items }];
  }

  /**
   * The folded bodies the GUI does not have yet, nearest to `focus` (an item id; default the tail) first, in messages of
   * about `budget` characters so neither Pi nor the GUI blocks on one. Ends with `bodiesDone`.
   */
  *bodyChunks(focus?: string, budget = 200_000): Generator<ServerMessage> {
    const { rows } = this.tree.scanFor(this.pane);
    const total = rows.length;
    let centre = total - 1;
    if (focus) { const found = rows.findIndex(row => row.id === focus); if (found >= 0) centre = found; }
    const order: number[] = [];
    for (let up = centre, down = centre + 1; up >= 0 || down < total;) {
      if (down < total) order.push(down++);
      if (up >= 0) order.push(up--);
    }
    let bodies: Record<string, ItemBody | null> = {};
    let size = 0, count = 0;
    for (const i of order) {
      const row = rows[i];
      if (!row || this.sentBodies.has(row.id)) continue;
      this.sentBodies.add(row.id);
      if (!row.d.body) continue;
      const folded = projectedBody(row, collapse(row.d).body);
      bodies[row.id] = folded;
      size += wireChars(folded) + row.id.length + 16;
      count++;
      if (size >= budget || count >= 16) { yield { t: "bodies", rq: 0, bodies, folded: true }; bodies = {}; size = 0; count = 0; }
    }
    if (size > 0) yield { t: "bodies", rq: 0, bodies, folded: true };
    yield { t: "bodiesDone", pane: this.pane };
  }

  /**
   * Exact heights of every text item at `cols`, in chunks of `chunk` items (the caller yields between them so Pi's
   * own UI stays responsive). Cached on each item's description: unchanged items cost nothing on a repeat.
   */
  *heightChunks(cols: number, chunk = 400): Generator<ServerMessage> {
    const { rows } = this.tree.scanFor(this.pane);
    const total = rows.length;
    for (let at = 0; at < total || at === 0; at += chunk) {
      const ids: string[] = [];
      const h: number[] = [];
      for (let i = at; i < Math.min(total, at + chunk); i++) {
        const row = rows[i];
        if (row.d.k === "tool-header" || row.d.k === "gap" || row.d.k === "separator") {
          ids.push(row.id); h.push(1); continue;
        }
        if (row.d.k === "rows") {
          // Pi's own rows (notices): their height is the rendered row count, so the GUI never guesses it either.
          let n = 1;
          try { n = Math.max(1, (row.projected?.component ?? row.entry.component).render(cols).length); } catch { /* keep one row */ }
          ids.push(row.id); h.push(n);
          continue;
        }
        if (!row.d.body) continue;
        const full = i >= total - TAIL;
        let cached = row.d.rows;
        if (!cached || cached.cols !== cols || cached.full !== full) {
          cached = { cols, full, n: bodyRows(full ? limited(row.d.body).body : collapse(row.d).body, cols) };
          row.d.rows = cached;
        }
        ids.push(row.id); h.push(cached.n);
      }
      yield { t: "heights", pane: this.pane, cols, ids, h, last: at + chunk >= total };
      if (total === 0) break;
    }
  }

  /** Bodies of the asked items; undefined when the item is gone or has no text body. */
  bodies(rq: number, ids: readonly string[], full = true): ServerMessage {
    const { rows } = this.tree.scanFor(this.pane);
    const wanted = new Set(ids);
    for (const id of ids) this.sentBodies.add(id); // asked for: the background stream need not send it again
    const bodies: Record<string, ItemBody | null> = {};
    const truncated: string[] = [];
    for (const row of rows) {
      if (!wanted.has(row.id)) continue;
      if (!row.d.body) {
        const value = full && row.d.k === "rows" && row.projected?.message?.copy ? this.tree.copyEntry(this.pane, row.entry) : undefined;
        if (!value) { bodies[row.id] = null; continue; }
        const cut = limited({ t: value });
        bodies[row.id] = cut.body;
        if (cut.truncated) truncated.push(row.id);
        continue;
      }
      if (!full) { bodies[row.id] = projectedBody(row, collapse(row.d).body); continue; }
      const cut = limited(row.d.body);
      bodies[row.id] = cut.body;
      if (cut.truncated) truncated.push(row.id);
    }
    return { t: "bodies", rq, bodies, ...(truncated.length ? { truncated } : {}), ...(full ? {} : { folded: true }) };
  }

  activate(id: string): boolean { return this.tree.activate(this.pane, id); }

  counterpart(rq: number, id: string): ServerMessage {
    const found = this.tree.counterpart(this.pane, id);
    return { t: "cp", rq, ...(found ? { pane: found.pane, id: found.id } : { id: null }) };
  }

  rows(rq: number, id: string, width: number): Extract<ServerMessage, { t: "rows" }> {
    const native = this.tree.renderScannedRow(this.rowById(id), width);
    // Placement coordinates and extents are terminal cells relative to this item's first row.
    // Preserve the original row count: the GUI overlays each bitmap on its reserved rows.
    const page = treeImages.page(native, 0, native.length);
    return { t: "rows", rq, id, lines: page.lines, ...(page.images.length ? { images: page.images } : {}) };
  }
}
