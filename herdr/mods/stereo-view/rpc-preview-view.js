import { Background, PathBuilder, div, image, svg } from "gpui-kit";
import { Button, h_flex, Scrollbar, TextView, v_flex, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import * as gpuiBase from "gpui-base";
import { focused, props, settings, theme } from "herdr";
import { RpcPreviewClient } from "./rpc-preview-client.js";
import { reconcilePreviewRows } from "./rpc-preview-rows.js";
import { RpcDialogView } from "./rpc-dialog-view.js";
import { renderToolBody, plainHtml, toolStatus } from "./rpc-preview-tools.js";
import { ToolDetailsCache } from "./tool-renderers/cache.js";
import { openToolImage } from "./tool-renderers/image-dialog.js";
import { paintToolCopy } from "./tool-renderers/render.js";
import { ToolOverflowScrolls } from "./tool-renderers/overflow-scrolls.js";
import { ToolImageFocus } from "./tool-renderers/image-focus.js";
import { createReplyRenderer } from "./reply-renderer.js";
import { ReplyDiagrams } from "./reply-diagrams.js";
import { ReplyLivePages } from "./reply-live-pages.js";
import { collectImage, publishImage } from "./publish-image.js";
import { copyMessageText, COPY_FEEDBACK_MS } from "./copy-message.js";

const LIST = "rpc-preview-history";
const ESTIMATED_LINE_HEIGHT = 1.45; // The native widget reports the measured height.
const GAP = 20; // Space between messages; adjacent tool rows have their own compact rhythm.
const PART_GAP = 6;
const RICH_PART_GAP = 14;
const INSET = 20; // Shared side gutter for history and the composer.
const CARD_INSET = 12;
const MAX_TRANSCRIPT_WIDTH = 760; // One reading column on wide windows.
const BUBBLE_RADIUS = 16;
const BUBBLE_MAX_FRACTION = 0.78;
const BUBBLE_MIN_WIDTH = 48;
const AVERAGE_GLYPH_EM = 0.56; // Estimate the width of short bubbles; the text view wraps normally.
// The tool title starts after the header inset, chevron and following gap.
const TOOL_INSET = 2 * PART_GAP + 14;
const TOOL_RADIUS = 6;
const TOOL_HEIGHT = 26;
const BAR_HEIGHT = 32;
const ACTION_HEIGHT = 24;
const ICON = 14;
const HISTORY_FADE_HEIGHT = 32; // About one and a half body lines; separate from the composer shadow.
const HISTORY_FADE_ANGLE = 180;
const HISTORY_FADE_START = 0.125; // Leave the upper edge untouched before approaching the composer.
const TAIL_SPACE = HISTORY_FADE_HEIGHT + PART_GAP;
const FADE_SHAPE = PathBuilder.fill().move_to(0, 0).line_to("100%", 0)
  .line_to("100%", "100%").line_to(0, "100%").close().build();
const MAX_IN_FLIGHT = 4;
const TICK_MS = 100;
const RETRY_MS = 1500;
const END_SLOP = 4;

function nearEnd(scroll) {
  return scroll.offset().y + scroll.viewport_size().height >= scroll.content_size().height - END_SLOP;
}

/** One opt-in conversation. The broker owns the only Pi process and the session file. */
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
    this.measured = new Float64Array();
    this.copies = new Map();
    this.starts = new Float64Array(1);
    this.expanded = new Set();
    this.replies = new Map();
    this.tools = new ToolDetailsCache();
    this.toolScrolls = gpuiBase.ScrollHandle && new ToolOverflowScrolls(() => gpuiBase.ScrollHandle.new());
    this.toolImageFocus = new ToolImageFocus(() => this.cx.focus_handle());
    this.images = new Map();
    this.follow = true;
    this.height = 0;
    this.width = 0;
    this.generation = 0;
    this.ready = false;
    this.dialog = new RpcDialogView(cx, () => this.wake(), async (id, answer) => {
      this.clearNotice();
      const result = await this.client?.request("dialog", { id, answer });
      if (!result || result.error) throw new Error(result?.error ?? "Pi did not confirm the answer.");
    }, () => this.shown() && focused()?.pane === props()?.pane, () => this.composer?.input.focus());
    this.renderReply = createReplyRenderer({ div, h_flex, v_flex, TextView }, { liveBrowser: () => this.browser });
    this.connect();
    cx.spawn(async next => {
      try {
        const { createRpcComposer } = await import("./paste-composer/main.js");
        if (this.closed) return;
        this.composer = createRpcComposer({
          state: () => this.composerState,
          writable: () => !this.switching && this.composerState?.writable === true && !this.client?.closed,
          draftKey: id => `stereo-rpc-draft:${props()?.rpcMachine ?? ""}:${id}`,
          width: MAX_TRANSCRIPT_WIDTH,
          viewportWidth: () => this.bodyWidth(),
          inset: INSET,
          assetRoot: "mods/stereo-view/paste-composer",
          request: async (op, fields) => {
            this.clearNotice();
            const response = await this.client?.request(op, fields);
            if (response?.error) throw new Error(response.error);
            if (!response) throw new Error("Pi did not confirm the action. Check the conversation before trying it again.");
            if (op === "prompt") {
              this.follow = true;
              this.scrollEnd();
              this.wake();
            }
            return response;
          },
        }, next);
        this.composer.syncRpcDraft();
      } catch {
        this.composerMissing = true;
      }
      this.wake();
    });
    cx.spawn(async next => {
      const browser = await import("herdr-browser").catch(() => undefined);
      if (this.closed || typeof browser?.LivePageState !== "function" || typeof browser.LivePage !== "function") return;
      this.browser = browser;
      this.livePages = this.client && new ReplyLivePages(this.client, browser, () => this.wake());
      next.notify();
    });
    cx.timer.after(TICK_MS, () => this.tick());
  }

  wake(history = true) {
    if (this.closed) return;
    if (history) this.generation++;
    this.cx.notify();
  }

  clearNotice() {
    if (!this.notice) return;
    this.notice = undefined;
    this.wake();
  }

  connect() {
    this.retryAt = undefined;
    const { rpcSocket: socket, rpcMachine: machine } = props() ?? {};
    try {
      this.client = new RpcPreviewClient(this.spawnStream, this.cx, { socket, machine },
        (rows, busy, failure, composer, dialog) => this.updateRows(rows, busy, failure, composer, dialog), note => {
          this.failure = note;
          this.retryAt = Date.now() + RETRY_MS;
          this.wake();
        }, note => {
          this.notice = note;
          this.wake();
        });
      this.diagrams = new ReplyDiagrams(this.client, () => this.wake());
      this.livePages?.hide(true);
      this.livePages = this.browser && new ReplyLivePages(this.client, this.browser, () => this.wake());
      this.replies.clear();
      this.tools.clear();
      this.toolScrolls?.clear();
      this.toolImageFocus.clear();
      this.images.clear();
    } catch (error) {
      this.failure = error.message;
      this.wake();
    }
  }

  close() {
    this.dialog.close();
    this.composer?.closeRpc();
    this.closed = true;
    this.client?.close();
    this.livePages?.hide(true);
    this.toolScrolls?.clear();
    this.toolImageFocus.clear();
    this.scroll.release();
  }

  takeFocus() {
    if (this.dialog.dialog) (this.dialog.field ?? this.dialog.focus).focus();
    else if (!this.toolImageFocus.restore(id => this.expanded.has(id) && this.index.has(id))) {
      this.composer?.input.focus();
    }
  }

  returnTo(mode) {
    if (this.switching) return;
    if (!this.composer || this.composer.input.value() || this.composer.sending || this.composer.pendingCount()) {
      this.notice = "Finish the current editor action or send or clear the GUI v2 draft before switching.";
      this.wake();
      return;
    }
    const { rpcOwner: owner, rpcSession: session } = props() ?? {};
    this.switching = true;
    this.notice = "Returning to Pi…";
    this.wake();
    this.cx.spawn(async () => {
      try {
        const result = await this.client?.request("handoff", { owner, session, mode, draft: false });
        if (result?.outcome !== "switching") throw new Error(result?.error ?? "Pi did not confirm the switch. Check the pane before retrying.");
      } catch (error) {
        this.switching = false;
        this.notice = error.message;
        this.wake();
      }
    });
  }

  updateRows(rows, busy, failure, composer, dialog) {
    const dialogChanged = this.dialog.update(dialog);
    const previous = this.rows;
    if (this.receivedRows !== rows || previous.length !== rows.length) {
      this.receivedRows = rows;
      this.rows = reconcilePreviewRows(previous, rows, this.expanded);
    }
    const changed = this.rows !== previous;
    const stateChanged = !this.ready || this.busy !== busy || this.failure !== failure;
    const composerChanged = JSON.stringify(this.composerState) !== JSON.stringify(composer);
    this.composerState = composer;
    this.composer?.syncRpcDraft();
    this.busy = busy;
    this.failure = failure;
    this.ready = true;
    if (changed) {
      const oldIndex = this.index;
      const oldSizes = this.measured;
      this.index = new Map(this.rows.map((row, i) => [row.id, i]));
      this.measured = Float64Array.from(this.rows, row => {
        const i = oldIndex.get(row.id);
        return previous[i]?.kind === row.kind ? oldSizes[i] : this.estimate(row);
      });
      this.sizes = new Float64Array(this.rows.length);
      for (const id of this.expanded) if (this.rows[this.index.get(id)]?.kind !== "tool") this.expanded.delete(id);
      this.rebuildPositions();
    }
    if (changed || stateChanged || composerChanged || dialogChanged) this.wake(changed);
  }

  estimate(row) {
    if (row.kind === "tool") return TOOL_HEIGHT;
    const fontSize = settings().ui_font_size;
    const cols = Math.max(12, Math.floor((row.kind === "user" ? this.bubbleWidth(row, fontSize) : this.bodyWidth()) / (fontSize * AVERAGE_GLYPH_EM)));
    const lines = row.text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / cols)), 0);
    return Math.ceil(fontSize * ESTIMATED_LINE_HEIGHT) * lines + (row.kind === "notice" ? 0 : ACTION_HEIGHT + PART_GAP) + (row.kind === "user" ? 2 * CARD_INSET : 0);
  }

  bodyWidth() { return Math.max(1, Math.min(MAX_TRANSCRIPT_WIDTH, this.width - 2 * INSET)); }

  bubbleWidth(row, fontSize) {
    const longest = row.text.split("\n").reduce((n, line) => Math.max(n, [...line].length), 0);
    return Math.min(this.bodyWidth() * BUBBLE_MAX_FRACTION,
      Math.max(BUBBLE_MIN_WIDTH, longest * fontSize * AVERAGE_GLYPH_EM + 2 * CARD_INSET));
  }

  rebuildPositions() {
    if (this.starts.length !== this.sizes.length + 1) this.starts = new Float64Array(this.sizes.length + 1);
    for (let i = 0; i < this.sizes.length; i++) {
      const row = this.rows[i];
      const next = this.rows[i + 1];
      const gap = !next ? TAIL_SPACE : row.kind === "tool" && next.kind === "tool" ? 0
        : row.kind === "tool" || next.kind === "tool" ? PART_GAP : GAP;
      this.sizes[i] = this.measured[i] + gap + (i === 0 ? GAP : 0);
      this.starts[i + 1] = this.starts[i] + this.sizes[i];
    }
    if (this.follow) this.scrollEnd();
  }

  scrollEnd() {
    this.scroll.scroll_to_offset(this.starts.at(-1));
    this.pendingScroll = true;
  }

  measure(row, height) {
    const index = this.index.get(row.id);
    if (this.rows[index] !== row) return;
    const measured = Math.ceil(height);
    if (measured <= 0 || this.measured[index] === measured) return;
    const offset = this.scroll.offset().y;
    const shift = this.starts[index + 1] <= offset ? measured - this.measured[index] : 0;
    const reveal = this.toolReveal?.id === row.id && measured > this.toolReveal.before
      ? this.toolReveal : undefined;
    this.measured[index] = measured;
    this.rebuildPositions();
    if (reveal) {
      this.toolReveal = undefined;
      this.cx.timer.after(0, () => {
        this.follow = false;
        this.pendingScroll = true;
        this.scroll.scroll_to_offset(Math.max(0, this.starts[this.index.get(row.id)] + reveal.at));
        this.wake();
      });
    } else if (shift && !this.follow) this.scroll.scroll_to_offset(offset + shift);
    this.wake();
  }

  tick() {
    if (this.closed) return;
    if (this.shown()) {
      if (this.retryAt && Date.now() >= this.retryAt) this.connect();
      this.composer?.tickUi(this.cx);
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
      if (row.kind === "tool" && this.expanded.has(row.id)) this.fetch(this.tools, this.receivedRows[index], "tool");
    }
    for (const id of this.replies.keys()) {
      const index = this.index.get(id);
      if (index === undefined || index < first || this.starts[index] >= limit) this.replies.delete(id);
    }
    for (const id of this.tools.keys()) if (!this.index.has(id)) this.tools.delete(id);
    if (this.toolScrolls?.sync(id => {
      const index = this.index.get(id);
      return this.expanded.has(id) && index !== undefined && index >= first && this.starts[index] < limit;
    })) this.wake();
    const t = theme();
    if (this.diagrams.sync(jobs, this.bodyWidth(), t, (ms, task) => this.cx.timer.after(ms, task), im => this.stageImage(im))) this.wake();
    if (this.livePages?.update(offset, this.height, (id, reply) => {
      const index = this.index.get(id);
      const row = this.rows[index];
      if (!row || index < first || this.starts[index] >= limit || this.replies.get(id)?.data !== reply) return null;
      return { top: this.starts[index] + (index === 0 ? GAP : 0), streaming: !!row.streaming || !row.saved };
    })) this.wake();
  }

  fetch(cache, row, op) {
    const key = row.kind === "tool" ? row.version : `${row.saved}:${row.streaming}:${row.text}`;
    const previous = cache.get(row.id);
    if (previous?.key === key || previous?.pending || (this.fetches ?? 0) >= MAX_IN_FLIGHT) return;
    const showLoadingAt = op === "tool" && !previous?.data ? Date.now() + 150 : 0;
    const slot = { key, data: previous?.data, pending: true, showLoadingAt };
    if (showLoadingAt) this.cx.timer.after(150, () => {
      if (this.expanded.has(row.id) && slot.pending && cache.get(row.id) === slot) this.wake();
    });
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

  image(bitmap, width, height, alt, t, tooltip = true) {
    const state = this.stageImage(bitmap);
    const box = div().w(width).h(height).flex_none();
    return state?.path ? box.when(tooltip, el => el.tooltip(alt || "Image")).child(image(state.path).w(width).h(height))
      : box.text_color(t.muted).child(state?.failed ? `[Image unavailable: ${alt || "image"}]` : `[Loading image: ${alt || "image"}]`);
  }

  copyButton(row, t) {
    const copied = this.copies.get(row.id);
    return Button.new(`rpc-copy-${row.id}`).size(ACTION_HEIGHT).flex_none()
      .rounded(TOOL_RADIUS).cursor_pointer().text_color(copied ? t.accent : t.muted)
      .hover(button => button.bg(t.hover).text_color(t.foreground))
      .focus(button => button.border_2().border_color(t.accent))
      .accessibility_label(copied ? "Copied" : `Copy ${row.kind === "user" ? "user message" : "Pi reply"}`)
      .tooltip(copied ? "Copied" : "Copy message")
      .on_click((_event, cx) => cx.spawn(async next => {
        try {
          const result = await this.client.request("copy", { id: row.id });
          if (typeof result?.text !== "string") throw new Error(result?.error ?? "Could not copy this message.");
          copyMessageText(next, result.text, () => {
            const token = {};
            this.copies.set(row.id, token);
            this.wake();
            next.timer.after(COPY_FEEDBACK_MS, () => {
              if (this.copies.get(row.id) !== token) return;
              this.copies.delete(row.id);
              this.wake();
            });
          });
        } catch (error) {
          this.copyError = error.message;
          this.wake();
          next.timer.after(COPY_FEEDBACK_MS, () => { this.copyError = null; this.wake(); });
        }
      }))
      .child(svg(`mods/stereo-view/icons/${copied ? "check" : "copy"}.svg`).size(ICON));
  }

  row(row, t, typography) {
    const { zoom, ui_font_family: fontFamily, ui_font_size: fontSize, font_family: monoFamily, font_size: codeSize } = typography;
    const smallSize = fontSize - 2;
    const width = this.bodyWidth();
    const ctx = { theme: t, scale: zoom, fontFamily, fontSize, codeSize, width, gap: GAP, partGap: PART_GAP, richPartGap: RICH_PART_GAP,
      replyImage: (bitmap, w, h, alt, tooltip) => this.image(bitmap, w, h, alt, t, tooltip),
      drawDiagram: (path, w, h, label) => div().w(w).h(h).flex_none().role("image").accessibility_label(label).child(image(path).size_full()) };
    const content = v_flex().id(`rpc-row-size-${row.id}`).w_full().flex_none().gap(PART_GAP)
      .on_size_change(size => this.measure(row, size.height / zoom));
    if (row.kind === "tool") {
      const open = this.expanded.has(row.id);
      const toolSlot = open ? this.tools.get(row.id) : undefined;
      const tool = toolSlot?.data;
      const showToolBody = !!tool || !!toolSlot && Date.now() >= toolSlot.showLoadingAt;
      const toolCtx = { ...ctx, width: Math.max(1, width - TOOL_INSET - CARD_INSET), monoFamily,
        toolSurface: t.surface, copyClient: this.client, wake: () => this.wake(),
        revealToolSection: () => {
          this.follow = false;
          this.pendingScroll = true;
          const i = this.index.get(row.id);
          const reveal = { id: row.id, at: this.scroll.offset().y - this.starts[i], before: this.measured[i] };
          this.toolReveal = reveal;
          this.cx.timer.after(500, () => {
            if (this.toolReveal === reveal) this.toolReveal = undefined;
          });
        },
        overflowScrolls: this.toolScrolls,
        paintOverflowFade: (color, start) => window.paint_path(RECT_SHAPE,
          Background.linear_gradient(start ? 270 : 90, color + "00", color)),
        imageFocus: this.toolImageFocus,
        openImage: (bitmap, key) => {
          if (!openToolImage(bitmap, this.assets.get(bitmap.id))) return;
          this.toolImageFocus.open(row.id, key);
          this.wake();
        },
      };
      const card = v_flex().w_full().when(open, el => el.bg(t.surface).rounded(TOOL_RADIUS));
      const header = h_flex().w_full().min_w(0).items_center();
      header.child(Button.new(`rpc-tool-${row.id}`).flex_1().min_w(0).h(TOOL_HEIGHT).justify_start().px(PART_GAP).rounded(TOOL_RADIUS)
        .cursor_pointer().hover(style => style.bg(t.hover))
        .focus(button => button.border_2().border_color(t.accent))
        .accessibility_label(`${open ? "Collapse" : "Expand"} ${row.name}`)
        .tooltip(`${open ? "Collapse" : "Expand"} ${row.name}`)
        .on_click(() => {
          this.follow = false;
          this.pendingScroll = true;
          if (open) this.expanded.delete(row.id);
          else {
            this.expanded.add(row.id);
            // A clicked disclosure can fetch now, independent of the next virtual-list sync.
            const source = this.receivedRows[this.index.get(row.id)];
            if (source && this.client && !this.client.closed) this.fetch(this.tools, source, "tool");
          }
          this.syncVisible();
          this.wake();
        }).child(h_flex().w_full().items_center().gap(PART_GAP)
          .child(svg(`mods/stereo-view/icons/${open ? "rpc-chevron-down" : "rpc-chevron-right"}.svg`).size(ICON).text_color(t.muted))
          .child(div().min_w(0).truncate().text_size(smallSize).text_color(t.muted).child(row.name))
          .when(!tool?.args, el => el.child(div().min_w(0).flex_1().truncate().text_size(smallSize).text_color(t.muted).child(row.hint)))
          .when(row.status !== "completed", el => el.child(div().flex_none().text_size(smallSize).text_color(row.status === "failed" ? t.danger ?? t.error : row.status === "running" ? t.working ?? t.accent : t.muted).child(toolStatus[row.status] ?? "")))));
      if (tool?.originalCopy === true) {
        const copy = paintToolCopy({ Button, svg }, row, toolCtx);
        if (copy) header.child(copy);
      }
      card.child(header);
      if (open && showToolBody) card.child(div().pl(TOOL_INSET).pr(CARD_INSET).pb(CARD_INSET).pt(PART_GAP)
        .child(renderToolBody({ AnsiRows: gpuiBase.AnsiRows, Scrollbar: gpuiBase.Scrollbar, Button, div, h_flex, v_flex, TextView, svg }, row, tool, toolCtx)));
      content.child(card);
    } else if (row.kind === "assistant") {
      const data = this.replies.get(row.id)?.data;
      const reply = typeof data?.markdown === "string" && (data.markdown === row.text || !row.streaming) ? data : { markdown: row.text };
      content.child(this.renderReply({ diagrams: this.diagrams }, { id: row.id, m: { replyStreaming: !!row.rich && (!!row.streaming || !row.saved) } }, reply, width, ctx, {
        pages: this.livePages && typeof data?.markdown === "string" && reply === data ? this.livePages : undefined,
        headerHeight: 0,
        textKey: row.finishedText ? "finished" : undefined,
        onSize: () => {},
      })).child(this.copyButton(row, t));
    } else {
      const text = TextView.html(`rpc-${row.id}`, plainHtml(row.text)).selectable(true).scrollable(false).font_family(fontFamily).text_size(fontSize);
      if (row.kind === "user") {
        content.items_end().child(div().max_w(width * BUBBLE_MAX_FRACTION).rounded(BUBBLE_RADIUS).bg(t.raised ?? t.surface)
          .px(CARD_INSET).py(CARD_INSET).child(text)).child(this.copyButton(row, t));
      } else {
        content.child(div().text_size(smallSize).text_color(t.muted).child(row.text));
      }
    }
    const index = this.index.get(row.id);
    return v_flex().w_full().h(this.sizes[index]).px(INSET).when(index === 0, el => el.pt(GAP))
      .items_center().overflow_hidden().child(content.max_w(MAX_TRANSCRIPT_WIDTH));
  }

  render() {
    const t = theme();
    const { zoom, ui_font_family, ui_font_size, font_family, font_size } = settings();
    const typography = { zoom, ui_font_family, ui_font_size, font_family, font_size };
    const smallSize = ui_font_size - 2;
    const app = v_flex().size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .font_family(ui_font_family).text_size(ui_font_size);
    const status = this.copyError ?? this.failure ?? (!this.ready ? "Connecting to Pi…" : this.notice ?? null);
    const header = status ? h_flex().h(BAR_HEIGHT).flex_none().items_center().gap(GAP).px(INSET)
      .child(div().flex_1().min_w(0).truncate().text_size(smallSize).text_color(t.muted).tooltip(status).child(status))
      .when(!!this.retryAt, row => row.child(Button.new("rpc-reconnect").px(PART_GAP).h(TOOL_HEIGHT)
        .cursor_pointer().hover(e => e.bg(t.hover)).on_click(() => this.connect()).child("Retry"))) : null;
    const area = div().id("rpc-history-area").relative().flex_1().min_h(0).w_full().on_size_change(size => {
      const zoom = settings().zoom || 1;
      const width = size.width / zoom, height = size.height / zoom;
      if (this.width === width && this.height === height) return;
      this.width = width;
      this.height = height;
      if (this.follow) this.scrollEnd();
      this.wake();
    });
    if (this.rows.length && this.height > 0) {
      const rows = this.rows;
      area.child(v_virtual_list(LIST, rows.length, this.sizes, index => rows[index].id,
        range => rows.slice(range.start, range.end).map(row => this.row(row, t, typography)),
        { content_key: `${this.generation}:${JSON.stringify([t, typography])}` }).w_full().h(this.height).track_scroll(this.scroll));
      // A native paint path has no hitbox. The latest row can scroll completely above this layer.
      area.child(window.paint_path(FADE_SHAPE, Background.linear_gradient(HISTORY_FADE_ANGLE,
        Background.stop(`${t.background.slice(0, 7)}00`, HISTORY_FADE_START), t.background))
        .absolute().bottom_0().left_0().w_full().h(Math.min(HISTORY_FADE_HEIGHT, this.height)));
      area.child(Scrollbar.vertical(LIST).absolute().inset_0());
      if (!this.follow) area.child(div().absolute().bottom_0().right((this.width - this.bodyWidth()) / 2)
        .child(Button.new("rpc-latest").h(ACTION_HEIGHT).px(CARD_INSET).rounded(TOOL_RADIUS).bg(t.raised ?? t.surface)
          .text_size(smallSize).accessibility_label("Jump to latest")
          .cursor_pointer().hover(e => e.bg(t.hover))
          .focus(button => button.border_2().border_color(t.accent)).tooltip("Jump to latest")
          .on_click((_event, cx) => { cx.stop_propagation(); this.follow = true; this.scrollEnd(); this.wake(); })
          .child("Jump to latest")));
    } else if (!this.rows.length) {
      const empty = this.failure ? (props()?.view === "gui-v2" ? "The connection closed. Retry to reattach to this Pi." : "Start a preview broker and reconnect to its socket.") : this.ready ? "No messages yet. Type below to start." : "Loading Pi history…";
      area.child(h_flex().size_full().items_center().justify_center().text_color(t.muted).child(empty));
    }
    const footer = (this.dialog.dialog ? this.dialog.render(t, MAX_TRANSCRIPT_WIDTH) : this.switching ? null : this.composer?.render()) ?? (this.composerMissing ? div().px(INSET).py(PART_GAP).text_size(smallSize)
      .text_color(t.muted).child("Install Paste Composer with the Stereo View installer to type here.") : null);
    return app.when(header !== null, el => el.child(header)).child(area).when(footer !== null, el => el.child(footer));
  }
}
