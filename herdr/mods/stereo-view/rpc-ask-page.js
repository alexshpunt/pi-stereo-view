// The ask_user form's page layout: the sheet (a window of the window kit) and the maximized form (over the whole pane).
// Variant F "Mix" of the accepted mockup (pierdr mockups/ask-user-styles, `pageLayout`, `mixContainers`, `compactReview`): every
// question is a section of one scrolling page, an outline row that scrolls sideways names them (the current one is marked),
// the footer says how many are answered and has Next, and Review is a sheet over the page (the sheet) or a content-sized panel
// with a cap (maximized). A size you already have is not offered: both show Restore only.
//
// It draws what the occupant holds; the parts of a question (prompt, context peek, options, review, footer) are the occupant's,
// shared with the compact form, so slices Q, C and B change them once. Ids of the page: `rpc-ask-outline`, `rpc-ask-outline-N`,
// `rpc-ask-page`, `rpc-ask-section-N`, `rpc-ask-qN-option-M`, `rpc-ask-finish`, `rpc-ask-restore`, `rpc-ask-back`.
import { paintRole, roleControlHeight } from "./rpc-typography.js";
import { div } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { rpcRowSurface } from "./rpc-turn-colors.js";
import { focusRing } from "./rpc-focus-ring.js";
import { isAnswered, reviewStep } from "./rpc-ask-form-model.js";
import { queueParts } from "./rpc-ask-queue.js";
import { editorBox } from "./rpc-ask-form-question.js";

export const SHEET_KIND = "sheet";
export const SHEET_MIN = [360, 300];
export const SHEET_PREF = [880, 700];
const CONTROL = 28;
const CONTROL_PAD_Y = 6;
const ICON = 14;
const TAB_HEIGHT = 28;
/** Mockup `.finish { max-height: 82% }`. */
const FINISH_SHARE = 0.82;
/** Mockup `.page-ctx`, `.choice-list` and the editor sit 24 px in (0 in a narrow column), under the question number. */
const INDENT = 24;
const NARROW_WIDTH = 430;
const SIDE = 12;
const NARROW_SIDE = 8;
/** The maximized form sits 8 px from the pane's top and bottom, and as far from its sides as the dock does. */
export const OVERLAY_INSET = { top: 8, bottom: 8, side: 12 };
export const OVERLAY_CHAT_MAX_WIDTH = 784;

/** `color-mix(line 70%, transparent)`: the mockup's `--soft-line`, for a six-digit hex. */
const soft = color => (/^#[0-9a-f]{6}$/i.test(color) ? `${color}b3` : color);
const narrow = width => Number.isFinite(width) && width <= NARROW_WIDTH;

/** A painted maximized form is above the dock, so presses on it must never activate the controls it covers. */
function keepPagePresses(frame) {
  const stop = (_event, cx) => cx.stop_propagation();
  // Child controls see the event first. Do not claim the unpainted area below the smaller Review panel.
  return frame.on_mouse_down("left", stop).on_mouse_up("left", stop)
    .on_mouse_down("right", stop).on_mouse_up("right", stop)
    .on_mouse_down("middle", stop).on_mouse_up("middle", stop);
}

/**
 * The maximized form, or the content of the sheet, as one element. `surface` is "max" or "sheet"; `size` is the room it has:
 * `{ width, height }` in DIP. The sheet has no header of its own (the window's title bar carries the title and Restore).
 */
export function renderPage(occupant, base, surface, size = {}) {
  const width = size.width ?? (base.placement === "chat" ? Math.min(OVERLAY_CHAT_MAX_WIDTH, base.width - 2 * OVERLAY_INSET.side) : base.width - 2 * OVERLAY_INSET.side);
  const height = size.height ?? (Number.isFinite(base.overlayHeight) ? base.overlayHeight : undefined);
  const pc = occupant.pageContext(base, {
    escape: () => surface === "sheet" ? occupant.windows?.close(SHEET_KIND) : occupant.restore(),
    width,
    keepTracked: surface === "sheet",
  });
  occupant.pageEditor = undefined;
  const { ctx, flow, form, onReview } = pc;
  const { t } = ctx;
  const stale = occupant.controller.stale;
  // Maximized Review is content-sized with a cap, as the mockup's E; the sheet's Review is a sheet over its page.
  if (surface === "max" && onReview) return compactReview(occupant, pc, height, stale);
  const frame = v_flex().id("rpc-ask-form").relative().min_w(0).min_h(0).overflow_hidden().text_color(t.foreground)
    .accessibility_label(`${flow.title ?? "Questions"}, question form${surface === "sheet" ? ", sheet" : ", maximized"}`)
    .when(stale, el => el.opacity(0.55));
  if (surface === "max") {
    frame.w_full().flex_1().rounded(12).bg(rpcRowSurface(t)).border_1().border_color(soft(ctx.palette.line)).shadow_lg();
    frame.child(pageHeader(occupant, pc));
  } else frame.size_full();
  const queueList = pageQueue(occupant, pc).list();
  if (queueList) frame.child(queueList);
  frame.child(outline(occupant, pc)).child(sections(occupant, pc));
  const answered = flow.questions.filter(question => isAnswered(form, question)).length;
  frame.child(occupant.footer(form, false, ctx, pc.text, pc.active, { lead: `${answered} of ${flow.questions.length} answered` }));
  if (onReview) frame.child(finishSheet(occupant, pc, Number.isFinite(height) ? height * FINISH_SHARE : undefined));
  occupant.reveal = undefined;
  // The maximized page is the form's rectangle for the windows that open beside it (the answer window); the sheet is a window itself.
  return surface === "max" ? occupant.trackForm(keepPagePresses(frame), ctx) : frame;
}

/** A 28 px icon button of the page layout's header. */
function headerButton(pc, id, name, label, onClick) {
  const { ctx } = pc;
  const { t } = ctx;
  return focusRing(ctx.track(Button.new(id).size(roleControlHeight(ctx.typography.roles["composer.body"], CONTROL, CONTROL_PAD_Y)).flex_none().p(0).rounded(6).items_center().justify_center().cursor_pointer().tab_stop(true)
    .hover(style => style.bg(t.hover)), id), ctx.ring)
    .on_key_down(ctx.keys())
    .accessibility_label(label).tooltip(label)
    .on_click(() => onClick())
    .child(ctx.icon(name, ctx.palette.icon).size(ICON));
}

/** The page has a single title row (also the sheet's window title bar), so the queue pill stays in that row. */
function pageQueue(occupant, pc) {
  return queueParts({
    controller: occupant.controller, ctx: pc.ctx, text: pc.text, flow: pc.flow, narrow: false,
    iconButton: (id, name, label, action) => headerButton(pc, id, name, label, () => { if (pc.active) action(); }),
  });
}

/** The pending pill, Restore (the only size control), and Cancel or Put questions aside. */
export function pageControls(occupant, pc) {
  const queue = pageQueue(occupant, pc);
  return [
    queue.pill("title"),
    headerButton(pc, "rpc-ask-restore", "ask-restore", "Restore", () => (occupant.size() === "sheet" ? occupant.windows?.close(SHEET_KIND) : occupant.restore())),
    queue.dismiss(),
  ];
}

/** The maximized page's header: the form's name (muted, as the mockup's `.ask-head h2`) and the controls. */
function pageHeader(occupant, pc) {
  const { ctx, flow, text } = pc;
  const { t } = ctx;
  const row = h_flex().id("rpc-ask-header").w_full().flex_none().min_w(0).items_center().gap(4).min_h(36).pt(4).pr(6).pl(narrow(ctx.width) ? NARROW_SIDE : SIDE)
    .child(text().flex_1().min_w(0).truncate().text_color(t.muted).child(flow.title ?? "Questions"));
  for (const control of pageControls(occupant, pc)) row.child(control);
  return row;
}

/** One row of tabs, the questions and Review, that scrolls sideways and keeps the current one in view. */
function outline(occupant, pc) {
  const { ctx, flow, form, text } = pc;
  const { t, palette } = ctx;
  const row = h_flex().id("rpc-ask-outline").w_full().flex_none().min_w(0).items_center().gap(4)
    .pl(narrow(ctx.width) ? 4 : 8).pr(narrow(ctx.width) ? 4 : 8).pt(4).pb(4)
    .overflow_x_scroll().track_scroll(occupant.outlineScroll).border_b_1().border_color(soft(palette.line));
  const items = [...flow.questions.map((question, index) => ({ label: question.label, index, question })), { label: "Review", index: reviewStep(flow) }];
  for (const item of items) {
    const current = form.step === item.index;
    const done = item.question && isAnswered(form, item.question);
    const skipped = item.question && form.skipped.includes(item.question.id);
    const id = `rpc-ask-outline-${item.index}`;
    const tab = focusRing(ctx.track(Button.new(id).h(roleControlHeight(ctx.typography.roles["composer.body"], TAB_HEIGHT, CONTROL_PAD_Y)).flex_none().px(8).rounded(6).items_center().gap(4).cursor_pointer().tab_stop(true)
      .bg(current ? palette.selection : "#00000000").hover(style => style.bg(current ? palette.selection : t.hover)), id), ctx.ring)
      .on_key_down(ctx.keys())
      .accessibility_label(item.question ? `${item.label}, ${skipped ? "skipped" : done ? "answered" : "unanswered"}${current ? ", current" : ""}` : `Review${current ? ", current" : ""}`)
      .on_click(() => ctx.stepTo(() => occupant.controller.go(item.index)));
    if (item.question) tab.child(text().flex_none().text_color(current ? palette.accent : t.muted).child(String(item.index + 1)));
    tab.child(text().flex_none().whitespace_nowrap().text_color(current ? palette.accent : t.foreground).child(item.label));
    if (done) tab.child(ctx.icon("check", palette.accent).size(ICON));
    row.child(tab);
  }
  if (occupant.reveal !== undefined) occupant.outlineScroll.scroll_to_item(Math.min(occupant.reveal, items.length - 1));
  return row;
}

/** Every question as a section of one page; the current question's number is marked. */
function sections(occupant, pc) {
  const { ctx, flow, form, text, onReview } = pc;
  const { palette } = ctx;
  const indent = narrow(ctx.width) ? 0 : INDENT;
  const side = narrow(ctx.width) ? NARROW_SIDE : SIDE;
  const page = v_flex().id("rpc-ask-page").w_full().min_w(0).min_h(0).flex_1().px(side).overflow_y_scroll().track_scroll(occupant.pageScroll)
    .accessibility_label("Questions").when(onReview, el => el.opacity(0.45));
  flow.questions.forEach((question, qi) => {
    const current = form.step === qi;
    const section = v_flex().id(`rpc-ask-section-${qi}`).w_full().min_w(0).pt(12).pb(8).when(qi > 0, el => el.border_t_1().border_color(soft(palette.line)))
      .accessibility_label(question.label);
    const skipped = form.skipped.includes(question.id);
    // Guard on the live step after go(): skipped questions stay visible, but their buttons must never mutate another question.
    const select = () => {
      if (onReview || skipped) return false;
      if (occupant.controller.form()?.step !== qi) occupant.controller.go(qi);
      return occupant.controller.form()?.step === qi;
    };
    const act = action => () => { if (select()) action(); };
    const editor = (kind, arg) => act(() => occupant.controller.openEditor(kind, arg));
    const sectionContext = { ...ctx, selectQuestion: select, active: ctx.active && !onReview && !skipped };
    sectionContext.keys = occupant.keyHandler(question, sectionContext);
    occupant.setupButtons(sectionContext);
    const prefix = `rpc-ask-q${qi}`;
    section.child(occupant.pagePrompt(question, qi, current, sectionContext, text, {
      noteId: `${prefix}-note`, onNote: editor("question"), keys: sectionContext.keys,
    }));
    const peek = occupant.peek(question, ctx, text, { flush: true });
    // Keep the indent inside the column's width. A full-width child with a left margin clips at the right edge.
    if (peek) section.child(v_flex().w_full().min_w(0).pl(indent).mb(8).child(peek));
    section.child(v_flex().w_full().min_w(0).pl(indent).child(occupant.modeRow(question, sectionContext, text, {
      typeId: `${prefix}-type`, onType: act(() => occupant.controller.toggleType()), keys: sectionContext.keys,
    })));
    section.child(v_flex().w_full().min_w(0).pl(indent).child(occupant.choices(question, form, sectionContext, text, {
      optionId: oi => `${prefix}-option-${oi}`,
      noteId: oi => `${prefix}-option-note-${oi}`,
      ownEditId: `${prefix}-own-edit`,
      pick: oi => act(() => occupant.controller.pick(oi))(),
      onOwn: editor("custom"),
      onOption: oi => editor("option", oi)(),
    })));
    if (skipped) section.child(text().pl(indent).text_color(ctx.t.muted).child("Skipped"));
    page.child(section);
    const editorElement = !onReview && form.editor?.questionId === question.id ? editorBox(ctx, question) : null;
    if (editorElement) {
      // The editor is a direct child of the scroller so revealing it does not depend on the section height.
      const index = qi + 1;
      occupant.pageEditor = { scroll: occupant.pageScroll, index };
      section.on_size_change(() => { if (occupant.controller.form()?.editor === form.editor) { occupant.revealEditor(); ctx.wake(); } });
      page.child(v_flex().w_full().min_w(0).pl(indent).pb(8).child(editorElement));
    }
  });
  if (occupant.reveal !== undefined && occupant.reveal < flow.questions.length) occupant.pageScroll.scroll_to_item(occupant.reveal);
  return page;
}

/** The sheet's Review, over the page: its head with the way back, the review of every question, Cancel form and Submit answers. */
function appendReviewEditor(occupant, pc, body, index) {
  if (pc.form.editor?.kind !== "comment") return;
  const editor = editorBox(pc.ctx);
  if (!editor) return;
  body.track_scroll(occupant.reviewScroll).child(editor);
  occupant.pageEditor = { scroll: occupant.reviewScroll, index };
}

function finishSheet(occupant, pc, maxHeight) {
  const { ctx, flow, form, text, active } = pc;
  const { t, palette } = ctx;
  const answered = flow.questions.filter(question => isAnswered(form, question)).length;
  const head = h_flex().id("rpc-ask-finish-head").w_full().flex_none().items_center().gap(6).min_h(36).pt(4).pl(4).pr(12)
    .child(headerButton(pc, "rpc-ask-back", "ask-back", "Back to questions", () => ctx.stepTo(() => occupant.controller.back())))
    .child(h_flex().flex_1().min_w(0).items_baseline().gap(6)
      .child(paintRole(div().flex_1().min_w(0).truncate(), ctx.typography.roles["composer.section"]).text_color(t.foreground).child("Review answers"))
      .child(paintRole(text().flex_none(), ctx.typography.roles["composer.meta"]).text_color(t.muted).child(`${answered} of ${flow.questions.length} answered`)));
  const body = v_flex().id("rpc-ask-finish-body").w_full().min_w(0).min_h(0).flex_1().px(12).pt(6).pb(8).overflow_y_scroll()
    .child(occupant.review(flow, form, ctx, text));
  appendReviewEditor(occupant, pc, body, 1);
  return v_flex().id("rpc-ask-finish").absolute().left_0().right_0().bottom_0().when(Number.isFinite(maxHeight), el => el.max_h(maxHeight))
    .bg(t.background).border_t_1().border_color(palette.line).rounded(12).shadow_lg().overflow_hidden()
    .accessibility_label("Review answers")
    .child(head).child(body).child(occupant.footer(form, true, ctx, text, active));
}

/** Maximized Review: a panel as tall as its content up to the pane, with the way back to the questions in its header. */
function compactReview(occupant, pc, height, stale) {
  const { ctx, flow, form, text, active } = pc;
  const { t, palette } = ctx;
  const answered = flow.questions.filter(question => isAnswered(form, question)).length;
  const head = h_flex().id("rpc-ask-header").w_full().flex_none().min_w(0).items_center().gap(4).min_h(36).pt(4).pl(6).pr(6)
    .child(headerButton(pc, "rpc-ask-back", "ask-back", "Back to questions", () => ctx.stepTo(() => occupant.controller.back())))
    .child(text().flex_1().min_w(0).truncate().text_color(t.foreground).child("Review answers"));
  for (const control of pageControls(occupant, pc)) head.child(control);
  const body = v_flex().id("rpc-ask-page").w_full().min_w(0).min_h(0).px(narrow(ctx.width) ? NARROW_SIDE : SIDE).pt(8).pb(12).overflow_y_scroll()
    .child(paintRole(text(), ctx.typography.roles["composer.meta"]).text_color(t.muted).mb(6).child(`${answered} of ${flow.questions.length} answered`))
    .child(occupant.review(flow, form, ctx, text));
  appendReviewEditor(occupant, pc, body, 2);
  const panel = v_flex().id("rpc-ask-form").w_full().flex_none().min_w(0).min_h(0).when(Number.isFinite(height), el => el.max_h(height))
    .rounded(12).overflow_hidden().bg(rpcRowSurface(t)).border_1().border_color(soft(palette.line)).shadow_lg().text_color(t.foreground)
    .accessibility_label(`${flow.title ?? "Questions"}, question form, maximized review`)
    .when(stale, el => el.opacity(0.55))
    .child(head);
  const queueList = pageQueue(occupant, pc).list();
  if (queueList) panel.child(queueList);
  panel.child(body).child(occupant.footer(form, true, ctx, text, active));
  return occupant.trackForm(keepPagePresses(panel), ctx);
}

/** The sheet's definition for the window kit: title bar with the form's name, Restore and the dismiss button; the page in its body. */
export function sheetWindow(occupant) {
  return {
    title: () => occupant.controller.flow()?.title ?? "Questions",
    min: SHEET_MIN,
    pref: SHEET_PREF,
    background: theme => rpcRowSurface(theme),
    // Restore and the form's dismiss replace the kit's close button: the sheet has no size to offer but Restore.
    controls: () => {
      const base = occupant.context?.() ?? occupant.baseOfLastRender;
      if (!base || !occupant.controller.flow()) return [];
      const rect = occupant.windows?.rectOf(SHEET_KIND);
      return pageControls(occupant, occupant.pageContext(base, { escape: () => occupant.windows?.close(SHEET_KIND), width: rect?.w }));
    },
    build: () => {
      const base = occupant.context?.() ?? occupant.baseOfLastRender;
      if (!base || !occupant.controller.flow()) return div().size_full();
      const rect = occupant.windows?.rectOf(SHEET_KIND);
      return renderPage(occupant, base, "sheet", { width: rect?.w, height: rect ? rect.h - 36 : undefined });
    },
    onClose: () => occupant.sheetClosed(),
  };
}
