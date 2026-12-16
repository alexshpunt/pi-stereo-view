// The full context of an ask_user question in a floating window (LPT-2301, slice C; window kit v1, kind `context`).
//
// The form's context box previews the text; Open toggles this window. Markdown uses the native reply renderer's
// virtualized scrolling view; literal files use incrementally wrapped rows. Esc returns focus to the Open button.
//
// An overlay draws the question selected by its host view, not another tab or peek.
import { div } from "gpui-kit";
import { Button, Scrollbar, TextView, VirtualListScrollHandle, h_flex, v_flex, v_virtual_list } from "gpui-base";
import { theme } from "herdr";
import { paintRole } from "./rpc-typography.js";
import { ContextRows, isMarkdownContext, MAX_CONTEXT } from "./rpc-ask-context.js";
import { renderMarkdown } from "./reply-renderer.js";
import { APP_SCROLLBAR_GUTTER } from "./scrollbar-gutter.js";

export const CONTEXT_KIND = "context";
const PAD = 12;
const PROBE_CHARS = 40;
const STATUS_HEIGHT = 32;
const PAGE_ROWS = 10;
const FIRST_LAYOUT_STEP = 1024;
const LAYOUT_STEP = 4096;
const LAYOUT_PAINT_EVERY = 8;
const MIN_SIZE = [220, 200];
const PREF_SIZE = [560, 460];

// Each kit is owned by one mount, even when two views show the same session.
const contexts = new WeakMap();

function current(windows) {
  const shown = contexts.get(windows);
  const host = shown?.host;
  const flow = host?.flow();
  if (!flow || flow.flowId !== shown.flowId) return undefined;
  const question = flow.questions.find(item => item.id === shown.questionId);
  return question ? { host, flow, question } : undefined;
}

/** Define the kind once (the kit keeps the definition; a second call replaces it). */
export function defineContextWindow(windows, host) {
  const shown = { host, flowId: "", questionId: "", title: "Context" };
  contexts.set(windows, shown);
  windows.define(CONTEXT_KIND, {
    title: () => shown.title,
    titleRole: "dialog",
    titleDetail: () => current(windows)?.question.contextSource?.name,
    min: MIN_SIZE,
    pref: PREF_SIZE,
    init: initCopy,
    dispose: disposeCopy,
    build: copy => buildContext(copy, windows),
    onClose: () => { shown.host?.wake(); },
  });
}

/** Whether the context window of this question is open now. */
export function isShown(windows, flowId, questionId) {
  const shown = contexts.get(windows);
  return windows.isOpen(CONTEXT_KIND) && shown?.flowId === flowId && shown?.questionId === questionId;
}

/**
 * Open the window for a question, or close it when it already shows that question's context (the button that opens it closes it).
 * Another question's context replaces the content of an open window.
 */
export function toggleContext(windows, flow, question, { opener } = {}) {
  if (isShown(windows, flow.flowId, question.id)) { windows.close(CONTEXT_KIND); return false; }
  const shown = contexts.get(windows);
  shown.flowId = flow.flowId;
  shown.questionId = question.id;
  shown.title = `${question.label} · Context`;
  shown.host?.loader.ensure(flow, question);
  // Open a fresh dialog so the kit focuses its Close and hands focus back to this question, not the previous one.
  if (windows.isOpen(CONTEXT_KIND)) windows.close(CONTEXT_KIND, { restore: false });
  windows.open(CONTEXT_KIND, { opener });
  return true;
}

/** The flow ended or the question is gone: the window has nothing to show. */
export function closeContextIfGone(windows) {
  if (windows.isOpen(CONTEXT_KIND) && !current(windows)) windows.close(CONTEXT_KIND, { restore: false });
}

/** Made when the overlay copy is made (the kit's `init` hook): native handles may not be created while drawing. */
function initCopy(copy) {
  copy.askContext = { handle: VirtualListScrollHandle.new(), focus: copy.cx.focus_handle(), cellW: undefined, layout: undefined };
}

function disposeCopy(copy) {
  copy.askContext.layout = undefined;
  copy.askContext.handle.release();
  copy.askContext.focus.release();
}

/** The window's content (the kit draws the frame, the title bar and the grips around it). Runs in the overlay copy. */
export function buildContext(copy, windows) {
  const t = theme();
  const live = current(windows);
  if (!live) return div().size_full().p(PAD).text_color(t.muted).child("This context is no longer available.");
  const { host, flow, question } = live;
  const entry = host.loader.entry(flow, question);
  if (isMarkdownContext(question)) {
    const markdown = markdownContext(copy, host, flow, question, entry, t);
    if (markdown) return markdown;
  }
  const { roles, revision, zoom } = host.typography();
  const code = roles["code.block"];
  const rowH = Math.ceil(code.lineHeightDip);
  const mine = copy.askContext;
  if (mine.fontRevision !== revision) {
    if (mine.rowH) mine.handle.scroll_to_offset(mine.handle.offset().y * rowH / mine.rowH);
    Object.assign(mine, { fontRevision: revision, rowH, cellW: undefined });
  }
  const rect = windows.rectOf(CONTEXT_KIND);
  const width = (rect ? rect.w / windows.designScale() : PREF_SIZE[0]) - 2 * PAD - APP_SCROLLBAR_GUTTER;
  const cellW = mine.cellW ?? code.sizeDip * 0.6;
  const cols = Math.max(8, Math.floor(width / cellW));
  const layout = rowsFor(copy, entry, cols);
  const rows = layout.rows;
  const tail = !layout.done && layout.row ? layout.row : undefined;
  const count = rows.length + (tail ? 1 : 0);
  const list = v_virtual_list("kc-rows", count, rowH, index => String(index), range => {
    const out = [];
    for (let index = range.start; index < range.end; index++) {
      out.push(paintRole(div().h(rowH).w_full().flex_none().overflow_hidden().px(PAD), code).whitespace_nowrap().text_color(t.foreground).child(rows[index] ?? tail ?? ""));
    }
    return out;
  }, { content_key: JSON.stringify([flow.flowId, question.id, layout.offset, layout.done, cols, revision, t.foreground]) }).track_scroll(mine.handle).size_full();
  // The width of one character, measured once: the layout above needs it to know how many fit.
  const probe = paintRole(div().id(`kc-probe/${revision}`).absolute().top(-200).left(0).flex_none(), code)
    .whitespace_nowrap().on_size_change(size => {
      if (mine.fontRevision !== revision) return;
      const cell = size.width / zoom / PROBE_CHARS;
      if (cell > 1 && (!mine.cellW || Math.abs(mine.cellW - cell) > 0.01)) { mine.cellW = cell; copy.invalidate(); }
    }).child("0".repeat(PROBE_CHARS));
  const scroll = (event, cx) => {
    const keys = { up: -1, down: 1, pageup: -PAGE_ROWS, pagedown: PAGE_ROWS };
    const stroke = String(event.keystroke ?? event.key ?? "").toLowerCase();
    if (stroke === "end") mine.handle.scroll_to_bottom();
    else if (stroke === "home") mine.handle.scroll_to_offset(0);
    else if (Object.hasOwn(keys, stroke)) mine.handle.scroll_to_offset(Math.max(0, mine.handle.offset().y + keys[stroke] * rowH));
    else return;
    cx.stop_propagation();
    copy.invalidate();
  };
  const region = v_flex().id("kc-region").relative().w_full().flex_1().min_h(0).overflow_hidden().pt(PAD / 2)
    .track_focus(mine.focus).tab_stop(true).accessibility_label("Question context")
    .focus_visible(el => el.border_1().border_color(t.accent))
    .on_mouse_down("left", () => mine.focus.focus())
    .on_key_down(scroll).child(probe)
    .child(div().id("kc-list-content").w_full().flex_1().min_h(0).pr(APP_SCROLLBAR_GUTTER).child(list))
    .child(Scrollbar.vertical("kc-rows").absolute().inset_0());
  const body = v_flex().size_full().min_h(0).child(region);
  const note = statusLine(entry, host, layout);
  if (note) body.child(statusRow(note, t, roles["composer.meta"], host, flow, question, copy));
  return body;
}

// Native scrollable TextView virtualizes Markdown blocks and keeps selection across them.
function markdownContext(copy, host, flow, question, entry, t) {
  const type = host.typography();
  const view = renderMarkdown(TextView, `kc-markdown-${flow.flowId}-${question.id}`, entry.text, {
    theme: t, type, markdownCategory: "chat", inlineCode: true, markdownParent: t.background,
  }, false);
  // Older Apps lack the selectable TextView scroll bridge. Keep their existing
  // virtual rows until the focus-ring override, shipped with that bridge, exists.
  if (!("scrollable" in view) || !("focus_ring_color" in view)) return undefined;
  view.scrollable(true).focus_ring_color(t.accent).size_full().min_w(0).px(PAD).pr(PAD + APP_SCROLLBAR_GUTTER);
  // The focus ring belongs outside the existing text inset, not over glyphs.
  const body = v_flex().size_full().min_h(0)
    .child(div().w_full().flex_1().min_h(0).pt(PAD / 2).child(view));
  const note = statusLine(entry, host, { done: true });
  if (note) body.child(statusRow(note, t, type.roles["composer.meta"], host, flow, question, copy));
  return body;
}

/** Give each layout step its own event turn. Reflow starts only when the question or width changes. */
function rowsFor(copy, entry, cols) {
  const mine = copy.askContext;
  if (mine.layout?.entry !== entry || mine.layout.cols !== cols) {
    if (mine.layout?.entry !== entry) mine.handle.scroll_to_offset(0);
    const layout = new ContextRows(cols);
    layout.step(entry.text, FIRST_LAYOUT_STEP, entry.state === "done");
    mine.layout = { entry, cols, layout, scheduled: false, slices: 0 };
  }
  const state = mine.layout;
  const { layout } = state;
  const more = () => !layout.done && (layout.offset < entry.text.length || entry.state === "done");
  const next = () => {
    if (!more() || state.scheduled) return;
    state.scheduled = true;
    copy.cx.timer.after(0, () => {
      if (mine.layout !== state) return;
      state.scheduled = false;
      layout.step(entry.text, LAYOUT_STEP, entry.state === "done");
      if (!more() || ++state.slices % LAYOUT_PAINT_EVERY === 0) copy.invalidate();
      next();
    });
  };
  next();
  return layout;
}

/** What to tell below the text: still loading, the part that was not read, or a context longer than the window keeps. */
function statusLine(entry, host, layout) {
  if (entry.state === "error") return { text: `The rest of the context could not be read: ${entry.error}`, retry: true };
  if (entry.state === "loading" || entry.state === "idle") {
    return entry.text.length < entry.total ? { text: `Loading the rest… ${entry.text.length.toLocaleString("en-US")} of ${Math.min(entry.total, MAX_CONTEXT).toLocaleString("en-US")} characters` } : null;
  }
  if (!layout.done) return { text: "Laying out the context…" };
  if (host.loader.isTruncated(entry)) return { text: `Showing the first ${MAX_CONTEXT.toLocaleString("en-US")} of ${entry.total.toLocaleString("en-US")} characters` };
  return null;
}

function statusRow(note, t, role, host, flow, question, copy) {
  const row = h_flex().id("kc-status").flex_none().h(STATUS_HEIGHT).w_full().items_center().gap(8).px(PAD).border_t_1().border_color(t.border)
    .when(true, el => paintRole(el, role)).text_color(t.muted)
    .child(div().flex_1().min_w(0).truncate().child(note.text));
  if (note.retry) {
    row.child(Button.new("kc-retry").h(24).px(8).rounded(6).cursor_pointer().tab_stop(true).hover(el => el.bg(t.hover))
      .accessibility_label("Retry reading the context").on_click(() => { host.loader.retry(flow, question); copy.invalidate(); })
      .child(div().text_color(t.foreground).child("Retry")));
  }
  return row;
}
