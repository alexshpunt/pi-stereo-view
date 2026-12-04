import { div, image, svg } from "gpui-kit";
import { Button, h_flex, Scrollbar, TextView, v_flex, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { props, settings, theme } from "herdr";
import { RpcPreviewClient } from "./rpc-preview-client.js";
import { renderToolBody, plainHtml, toolStatus } from "./rpc-preview-tools.js";
import { createReplyRenderer } from "./reply-renderer.js";
import { ReplyDiagrams } from "./reply-diagrams.js";
import { ReplyLivePages } from "./reply-live-pages.js";
import { collectImage, publishImage } from "./publish-image.js";

const LIST = "rpc-preview-history";
const FONT = "Arial";
const BODY_SIZE = 14;
const SMALL_SIZE = 12;
const LINE = 20; // First-frame estimate; the native widget reports measured heights.
const GAP = 12; // Space between transcript entries.
const PART_GAP = 6;
const INSET = 16;
const CARD_INSET = 12;
const LANE = 12; // Reserve space for the history scrollbar.
const MAX_TRANSCRIPT_WIDTH = 800; // Keep prose readable on wide windows.
const RADIUS = 6;
const BAR_HEIGHT = 36;
const TOOL_HEIGHT = 32;
const ICON = 12;
const MAX_IN_FLIGHT = 4;
const TICK_MS = 100;
const RETRY_MS = 1500;
const END_SLOP = 4;

function nearEnd(scroll) {
  return scroll.offset().y + scroll.viewport_size().height >= scroll.content_size().height - END_SLOP;
}

/** One opt-in history surface. This instance owns no prompt input, Pi or terminal. */
export class RpcPreviewView {
  constructor(cx, spawnStream, assets, shown) {
    this.cx = cx;
    this.spawnStream = spawnStream;
    this.assets = assets;
    this.shown = shown;
    this.scroll = VirtualListScrollHandle.new();
    this.rows = [];
    this.index = new Map();
    this.sizes = new Float64Array();
    this.starts = new Float64Array(1);
    this.expanded = new Set();
    this.replies = new Map();
    this.tools = new Map();
    this.images = new Map();
    this.follow = true;
    this.height = 0;
    this.width = 0;
    this.generation = 0;
    this.ready = false;
    this.renderReply = createReplyRenderer({ div, h_flex, v_flex, TextView }, { liveBrowser: () => this.browser });
    this.connect();
    cx.spawn(async next => {
      const browser = await import("herdr-browser").catch(() => undefined);
      if (this.closed || typeof browser?.LivePageState !== "function" || typeof browser.LivePage !== "function") return;
      this.browser = browser;
      this.livePages = this.client && new ReplyLivePages(this.client, browser, () => this.wake());
      next.notify();
    });
    cx.timer.after(TICK_MS, () => this.tick());
  }

  wake() { if (!this.closed) { this.generation++; this.cx.notify(); } }

  connect() {
    this.retryAt = undefined;
    const { rpcSocket: socket, rpcMachine: machine } = props() ?? {};
    try {
      this.client = new RpcPreviewClient(this.spawnStream, this.cx, { socket, machine },
        (rows, busy, failure) => this.updateRows(rows, busy, failure), note => {
          this.failure = note;
          this.retryAt = Date.now() + RETRY_MS;
          this.wake();
        });
      this.diagrams = new ReplyDiagrams(this.client, () => this.wake());
      this.livePages?.hide(true);
      this.livePages = this.browser && new ReplyLivePages(this.client, this.browser, () => this.wake());
      this.replies.clear();
      this.tools.clear();
      this.images.clear();
    } catch (error) {
      this.failure = error.message;
      this.wake();
    }
  }

  close() {
    this.closed = true;
    this.client?.close();
    this.livePages?.hide(true);
    this.scroll.release();
  }

  updateRows(rows, busy, failure) {
    const changed = this.rows !== rows;
    const stateChanged = !this.ready || this.busy !== busy || this.failure !== failure;
    this.busy = busy;
    this.failure = failure;
    this.ready = true;
    if (changed) {
      const previous = this.rows;
      const oldIndex = this.index;
      const oldSizes = this.sizes;
      this.rows = rows;
      this.index = new Map(rows.map((row, i) => [row.id, i]));
      this.sizes = Float64Array.from(rows, row => {
        const i = oldIndex.get(row.id);
        return previous[i]?.kind === row.kind ? oldSizes[i] : this.estimate(row);
      });
      for (const id of this.expanded) if (rows[this.index.get(id)]?.kind !== "tool") this.expanded.delete(id);
      this.rebuildPositions();
    }
    if (changed || stateChanged) this.wake();
  }

  estimate(row) {
    if (row.kind === "tool") return TOOL_HEIGHT + GAP;
    const cols = Math.max(24, Math.floor(this.bodyWidth() / (BODY_SIZE * 0.53)));
    const lines = row.text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / cols)), 0);
    return LINE * (1 + lines) + 2 * PART_GAP + GAP;
  }

  bodyWidth() { return Math.max(1, Math.min(MAX_TRANSCRIPT_WIDTH, this.width - 2 * INSET - LANE) - 2 * CARD_INSET); }

  rebuildPositions() {
    if (this.starts.length !== this.sizes.length + 1) this.starts = new Float64Array(this.sizes.length + 1);
    for (let i = 0; i < this.sizes.length; i++) this.starts[i + 1] = this.starts[i] + this.sizes[i];
    if (this.follow) this.scrollEnd();
  }

  scrollEnd() {
    this.scroll.scroll_to_offset(this.starts.at(-1));
    this.pendingScroll = true;
  }

  measure(row, height) {
    const index = this.index.get(row.id);
    if (this.rows[index] !== row) return;
    const total = Math.ceil(height) + GAP;
    if (total <= GAP || this.sizes[index] === total) return;
    const offset = this.scroll.offset().y;
    const shift = this.starts[index + 1] <= offset ? total - this.sizes[index] : 0;
    this.sizes[index] = total;
    this.rebuildPositions();
    if (shift && !this.follow) this.scroll.scroll_to_offset(offset + shift);
    this.wake();
  }

  tick() {
    if (this.closed) return;
    if (this.shown()) {
      if (this.retryAt && Date.now() >= this.retryAt) this.connect();
      if (this.pendingScroll) this.pendingScroll = false;
      else {
        const next = nearEnd(this.scroll);
        if (next !== this.follow) { this.follow = next; this.wake(); }
      }
      this.syncVisible();
    } else if (this.livePages?.hide()) this.wake();
    this.cx.timer.after(TICK_MS, () => this.tick());
  }

  syncVisible() {
    if (!this.client || this.client.closed || !this.shown() || this.height <= 0) return;
    const offset = this.scroll.offset().y;
    const first = Math.max(0, this.starts.findIndex(top => top > Math.max(0, offset - this.height)) - 1);
    const limit = offset + 2 * this.height;
    const jobs = [];
    for (let index = first; index < this.rows.length && this.starts[index] < limit; index++) {
      const row = this.rows[index];
      if (row.kind === "assistant" && row.rich) {
        this.fetch(this.replies, row, "reply");
        for (const block of this.replies.get(row.id)?.data?.diagramBlocks ?? []) jobs.push({ id: row.id, block });
      }
      if (row.kind === "tool" && this.expanded.has(row.id)) this.fetch(this.tools, row, "tool");
    }
    for (const cache of [this.replies, this.tools]) for (const id of cache.keys()) {
      const index = this.index.get(id);
      if (index === undefined || index < first || this.starts[index] >= limit || (cache === this.tools && !this.expanded.has(id))) cache.delete(id);
    }
    const t = theme();
    if (this.diagrams.sync(jobs, this.bodyWidth(), t, (ms, task) => this.cx.timer.after(ms, task), im => this.stageImage(im))) this.wake();
    if (this.livePages?.update(offset, this.height, (id, reply) => {
      const index = this.index.get(id);
      const row = this.rows[index];
      if (!row || index < first || this.starts[index] >= limit || this.replies.get(id)?.data !== reply) return null;
      return { top: this.starts[index], streaming: !!row.streaming || !row.saved };
    })) this.wake();
  }

  fetch(cache, row, op) {
    const key = row.kind === "tool" ? row.version : `${row.saved}:${row.streaming}:${row.text}`;
    const previous = cache.get(row.id);
    if (previous?.key === key || previous?.pending || (this.fetches ?? 0) >= MAX_IN_FLIGHT) return;
    const slot = { key, data: previous?.data, pending: true };
    cache.set(row.id, slot);
    this.fetches = (this.fetches ?? 0) + 1;
    this.client.request(op, { id: row.id }).then(data => {
      this.fetches--;
      if (cache.get(row.id) !== slot) return;
      slot.pending = false;
      slot.data = data ?? { error: "The preview could not read this call." };
      this.wake();
    });
  }

  stageImage(bitmap) {
    const path = this.assets.get(bitmap.id);
    if (path) return { path };
    const slot = this.images.get(bitmap.id);
    if (slot || !this.client || this.client.closed) return slot;
    if ((this.imageFetches ?? 0) >= MAX_IN_FLIGHT) return undefined;
    const client = this.client;
    const pending = { pending: true };
    this.images.set(bitmap.id, pending);
    this.imageFetches = (this.imageFetches ?? 0) + 1;
    this.assets.load(bitmap.id, async () => {
      const encoded = await collectImage(offset => client.request("image", { id: bitmap.id, offset }));
      return publishImage(bitmap.id, bitmap.mime, encoded);
    }).catch(() => {
      if (this.images.get(bitmap.id) === pending) this.images.set(bitmap.id, { failed: true });
    }).finally(() => {
      this.imageFetches--;
      if (this.images.get(bitmap.id) === pending) this.images.delete(bitmap.id);
      this.wake();
    });
    return undefined;
  }

  image(bitmap, width, height, alt, t) {
    const state = this.stageImage(bitmap);
    const box = div().w(width).h(Math.max(LINE, height)).flex_none();
    return state?.path ? box.tooltip(alt || "Image").child(image(state.path).w(width).h(height))
      : box.text_color(t.muted).child(state?.failed ? `[Image unavailable: ${alt || "image"}]` : `[Loading image: ${alt || "image"}]`);
  }

  row(row, t) {
    const zoom = settings().zoom || 1;
    const width = this.bodyWidth();
    const ctx = { theme: t, scale: zoom, fontSize: BODY_SIZE, width, gap: GAP, partGap: PART_GAP,
      replyImage: (bitmap, w, h, alt) => this.image(bitmap, w, h, alt, t),
      drawDiagram: (path, w, h, label) => div().w(w).h(h).flex_none().role("image").accessibility_label(label).child(image(path).size_full()) };
    const content = v_flex().id(`rpc-row-size-${row.id}`).w_full().flex_none()
      .on_size_change(size => this.measure(row, size.height / zoom));
    if (row.kind === "tool") {
      const open = this.expanded.has(row.id);
      const card = v_flex().w_full().bg(t.surface).rounded(RADIUS);
      card.child(Button.new(`rpc-tool-${row.id}`).w_full().h(TOOL_HEIGHT).px(CARD_INSET).rounded(RADIUS)
        .cursor_pointer().hover(style => style.bg(t.hover)).tooltip(`${open ? "Collapse" : "Expand"} ${row.name}`)
        .on_click(() => {
          this.follow = false;
          this.pendingScroll = true;
          if (open) this.expanded.delete(row.id); else this.expanded.add(row.id);
          this.syncVisible();
          this.wake();
        }).child(h_flex().w_full().items_center().gap(PART_GAP)
          .child(svg(`mods/stereo-view/icons/${open ? "rpc-chevron-down" : "rpc-chevron-right"}.svg`).size(ICON).text_color(t.muted))
          .child(div().text_size(SMALL_SIZE).font_semibold().child(row.name))
          .child(div().min_w(0).flex_1().truncate().text_size(SMALL_SIZE).text_color(t.muted).child(row.hint))
          .child(div().text_size(SMALL_SIZE).text_color(row.status === "failed" ? t.danger ?? t.error : row.status === "running" ? t.working ?? t.accent : t.muted).child(toolStatus[row.status] ?? ""))));
      if (open) card.child(div().px(CARD_INSET).pb(CARD_INSET).pt(PART_GAP).child(renderToolBody({ div, v_flex, TextView }, row, this.tools.get(row.id)?.data, ctx)));
      content.child(card);
    } else if (row.kind === "assistant") {
      const data = this.replies.get(row.id)?.data;
      const reply = typeof data?.markdown === "string" && (data.markdown === row.text || !row.streaming) ? data : { markdown: row.text };
      content.child(v_flex().gap(PART_GAP).px(CARD_INSET).py(PART_GAP)
        .child(div().text_size(SMALL_SIZE).font_semibold().text_color(t.muted).child("Pi"))
        .child(this.renderReply({ diagrams: this.diagrams }, { id: row.id, m: { replyStreaming: !!row.streaming || !row.saved } }, reply, width, ctx, {
          pages: this.livePages && typeof data?.markdown === "string" && reply === data ? this.livePages : undefined,
          headerHeight: LINE + 2 * PART_GAP,
          onSize: () => {},
        })));
    } else {
      const text = TextView.html(`rpc-${row.id}`, plainHtml(row.text)).selectable(true).scrollable(false).font_family(FONT).text_size(BODY_SIZE).w_full();
      content.child(v_flex().w_full().rounded(RADIUS).bg(row.kind === "user" ? t.raised ?? t.surface : t.surface)
        .gap(PART_GAP).px(CARD_INSET).py(PART_GAP)
        .child(div().text_size(SMALL_SIZE).font_semibold().text_color(t.muted).child(row.kind === "user" ? "You" : "Pi status"))
        .child(text));
    }
    return v_flex().w_full().h(this.sizes[this.index.get(row.id)]).px(INSET).pr(INSET + LANE).items_center().overflow_hidden().child(content.max_w(MAX_TRANSCRIPT_WIDTH));
  }

  render() {
    const t = theme();
    const app = v_flex().size_full().min_h(0).bg(t.background).text_color(t.foreground).font_family(FONT);
    const header = h_flex().h(BAR_HEIGHT).flex_none().items_center().gap(GAP).px(INSET).border_b_1().border_color(t.border)
      .child(div().font_semibold().text_size(BODY_SIZE).child("Pi history"))
      .child(div().text_size(SMALL_SIZE).text_color(t.muted).child("RPC preview"));
    const status = this.failure ?? (!this.ready ? "Connecting…" : this.busy ? "Pi is working…" : "Read only");
    header.child(div().flex_1().min_w(0).truncate().text_right().text_size(SMALL_SIZE).text_color(this.busy ? t.working ?? t.accent : t.muted).child(status));
    if (this.retryAt) header.child(Button.new("rpc-reconnect").px(PART_GAP).h(TOOL_HEIGHT).cursor_pointer().hover(e => e.bg(t.hover)).on_click(() => this.connect()).child("Retry"));
    if (!this.follow && this.rows.length) header.child(Button.new("rpc-latest").px(PART_GAP).h(TOOL_HEIGHT).cursor_pointer().hover(e => e.bg(t.hover)).on_click(() => { this.follow = true; this.scrollEnd(); this.wake(); }).child("Jump to latest"));
    const area = div().id("rpc-history-area").relative().flex_1().min_h(0).w_full().on_size_change(size => {
      const zoom = settings().zoom || 1;
      const width = size.width / zoom, height = size.height / zoom;
      if (this.width === width && this.height === height) return;
      this.width = width;
      this.height = height;
      this.wake();
    });
    if (this.rows.length && this.height > 0) {
      const rows = this.rows;
      area.child(v_virtual_list(LIST, rows.length, this.sizes, index => rows[index].id,
        range => rows.slice(range.start, range.end).map(row => this.row(row, t)),
        { content_key: `${this.generation}:${JSON.stringify(t)}` }).w_full().h(this.height).track_scroll(this.scroll));
      area.child(Scrollbar.vertical(LIST).absolute().inset_0());
    } else if (!this.rows.length) {
      const empty = this.failure ? "Start a preview broker and reconnect to its socket." : this.ready ? "No messages in this Pi session yet." : "Loading Pi history…";
      area.child(h_flex().size_full().items_center().justify_center().text_color(t.muted).child(empty));
    }
    return app.child(header).child(area);
  }
}
