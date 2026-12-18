// The ask_user form of GUI v2 as an exclusive dock occupant (LPT-2297, walking skeleton; LPT-2298, the questions). Reference:
// pierdr `mockups/ask-user-styles/` variant F "Mix" (round 5), compact size.
//
// It draws what the AskFormController holds and sends the reader's actions to it; it knows nothing of sockets, drafts or
// operation ids. The dock host decides when it is shown and shrinks the terminals to a strip beside it.
//
// What is drawn (form contract v1, pierdr docs/ask-user/ask-form-v1.md): the two-line header (form name and the dismiss
// button; the trail with the question name and its menu first, the counter with its arrows last), the context's first three
// lines, the choices of a single or multiple question with a note button on each option and on the question, the "Write your
// own" row, the type toggle, Skip and Next, and the Review step with its notes, the skipped and unanswered marks, Cancel form
// and Submit answers. The sheet and maximized form reuse question and Review parts. Context Open/images (C) and the
// composer editor (E) attach to those same parts; until then the notes are written in the form's own editor.
//
// The question body is rpc-ask-form-question.js and the Review body rpc-ask-form-review.js; this file is the frame around them
// (header, trail, question menu, footer, status) and the keyboard.
import { div } from "gpui-kit";
import { Button, Scrollbar, ScrollHandle, h_flex, v_flex } from "gpui-base";
import { settings } from "herdr";
import { paintRole, roleControlHeight } from "./rpc-typography.js";
import { rpcRowSurface } from "./rpc-turn-colors.js";
import { APP_SCROLLBAR_GUTTER } from "./scrollbar-gutter.js";
import { focusRing } from "./rpc-focus-ring.js";
import { isAnswered, reviewStep, stepsOf } from "./rpc-ask-form-model.js";
import { PEEK_CONTEXT_GAP, choiceList, contextPeek, editorBox, modeRow, openerId, peekQuestionWidthProbe, promptRow, questionBody } from "./rpc-ask-form-question.js";
import { widthButton, widthLines, widthText } from "./rpc-ask-peek-width.js";
import { reviewBody } from "./rpc-ask-form-review.js";
import { queueParts } from "./rpc-ask-queue.js";
import { AskFormUi, FEED_GAP, FEED_KEEP, keyHeight } from "./rpc-ask-form-ui.js";
import { SHEET_KIND, renderPage, sheetWindow } from "./rpc-ask-page.js";
import { askImageKeys, imageStrip, previewTile, reviewImageKey } from "./rpc-ask-form-image-strip.js";

export const ASK_FORM_ID = "ask";
// Mockup styles.css (`.ask`, `.mix-head`, `.ask-body`, `.ask-foot`, `.choice`, `.context.peek`); px there, DIP here.
const RADIUS = 12;
const CONTROL = 28;
const CONTROL_PAD_Y = 6;
const SMALL_CONTROL = 24;
const ICON = 14;
const HEAD_PAD = { left: 12, right: 6, top: 4, bottom: 2 };
/** Mockup `@container (max-width: 430px)`: the header's left padding and the body's and footer's side padding become 8. */
const NARROW_WIDTH = 430;
const NARROW_SIDE = 8;
const narrow = ctx => Number.isFinite(ctx.width) && ctx.width <= NARROW_WIDTH;
const TRAIL_HEIGHT = 30;
const BODY_PAD = { x: 12, top: 8, bottom: 12 };
const FOOT_PAD = { left: 12, right: 8, top: 4, bottom: 8 };
/** Variant F's natural height caps, before fitting the form into the measured dock room. */
const FOREGROUND_HEIGHT = 650;
const FOREGROUND_INSET = 200;
const BACKGROUND_HEIGHT = 560;
const BACKGROUND_SHARE = 0.64;
/** A soft edge only where the body has more content to scroll to. */
const BODY_FADE = 8;
const STALE_OPACITY = 0.55;
/** The resize handle's strip along the form's top edge (mockup `.mix-handle`). */
const HANDLE_HEIGHT = 10;
const CLEAR = "#00000000";
/** Mockup `.jump-list`: inset 8 from the header's sides, at most 360 wide, rows of 28. */
const JUMP = { inset: 8, maxWidth: 360, pad: 4, row: 28, gap: 2 };
/** A label this long is likely cut by the trail, so it gets a tooltip with its full text (mockup `data-tip-cut`). */
const LONG_LABEL = 28;
/** Peek spacing, tab underline and review row gaps, in DIP. */
const PEEK = { side: 12, top: 8, bottom: 10, tabGap: 16, tabHeight: 32, underline: 2, footerGap: 10, reviewGap: 12 };

/**
 * The form's soft palette: variant F's own tokens (mockup `styles.css`, Paper and Ink). The accent of the App theme is a
 * saturated blue that would turn the chosen row into a strong band, so the form takes the mint tint and the green primary
 * button from the mockup. `selectionBorder` is `color-mix(in srgb, accent 18%, line)`.
 */
export const ASK_PALETTES = {
  light: { selection: "#eaf3f0", selectionBorder: "#bdc4c4", accent: "#284e46", solid: "#36594f", solidHover: "#284e46", solidText: "#ffffff",
    form: "#f5f5f6", gold: "#785516", danger: "#923e4a", icon: "#727278", line: "#dedee0", mint: "#d6ebe6", focus: "#546d9a" },
  dark: { selection: "#203632", selectionBorder: "#4c595f", accent: "#afdbcb", solid: "#b3daca", solidHover: "#c6e6d7", solidText: "#172720",
    form: "#1d1f23", gold: "#e5c884", danger: "#f0aab3", icon: "#a0a9b5", line: "#363d47", mint: "#173737", focus: "#9fb9e5" },
};

/** Paper or Ink palette by the lightness of the theme's page. */
export function askPalette(t) {
  const hex = /^#([0-9a-f]{6})/i.exec(t.background ?? "")?.[1];
  const channel = (at) => Number.parseInt(hex.slice(at, at + 2), 16);
  const lightness = hex ? (0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4)) / 255 : 1;
  return lightness < 0.5 ? ASK_PALETTES.dark : ASK_PALETTES.light;
}

/**
 * The ids of every control the form may draw for a flow. The view makes one focus handle per id when the flow arrives (a
 * handle may only be made outside a render), so Tab, the arrow keys and a native probe can see which control has focus.
 */
export function askFocusKeys(flow) {
  const options = Math.max(0, ...flow.questions.map(question => question.options.length));
  return ["rpc-ask-dismiss", "rpc-ask-previous", "rpc-ask-next", "rpc-ask-jump", "rpc-ask-type", "rpc-ask-note", "rpc-ask-skip",
    "rpc-ask-continue", "rpc-ask-cancel", "rpc-ask-submit", "rpc-ask-check", "rpc-ask-save", "rpc-ask-save-next", "rpc-ask-own-edit",
    "rpc-ask-comment-submit", "rpc-ask-comment-cancel", "rpc-ask-editor",
    // Slice C: the context window's Open button, and the image controls of the editor in view.
    "rpc-ask-context-open", "rpc-ask-context-reader", ...askImageKeys(), ...(flow.images ?? []).map(image => reviewImageKey(image.id)),
    // The options and the "Write your own" row after them; a note button for every option.
    ...Array.from({ length: options + 1 }, (_, index) => `rpc-ask-option-${index}`),
    ...Array.from({ length: options }, (_, index) => `rpc-ask-option-note-${index}`),
    ...flow.questions.map((_, index) => `rpc-ask-edit-${index}`),
    ...Array.from({ length: flow.questions.length + 1 }, (_, index) => `rpc-ask-jump-${index}`),
    ...Array.from({ length: flow.questions.length + 1 }, (_, index) => `rpc-ask-tab-${index}`), "rpc-ask-back"] ;
}


export class AskFormOccupant {
  /**
   * @param {{ controller: import("./rpc-ask-form-model.js").AskFormController, order?: number, ui?: AskFormUi,
   *   context?: () => object }} options `context()` gives the dock's drawing context (theme, typography, icons, focus handles)
   *   for what is drawn outside the dock, in the sheet's window.
   */
  constructor({ controller, order = 10, ui = new AskFormUi(), context }) {
    this.controller = controller;
    this.id = ASK_FORM_ID;
    this.order = order;
    /** The form's size (dock, sheet, maximized), its remembered height and the press on its handle (rpc-ask-form-ui.js). */
    this.ui = ui;
    this.context = context;
    /** The window kit and the form's rectangle, from the dock's context of the last render. */
    this.windows = undefined;
    this.formBox = undefined;
    this.baseOfLastRender = undefined;
    /** The form's own height in DIP, from layout, and whether the pointer is on the handle. */
    this.formHeight = 0;
    this.handleHover = false;
    /** A question to bring into view on the next render of a page layout (the sheet and the maximized form). */
    this.reveal = undefined;
    this.pageScroll = ScrollHandle.new();
    this.outlineScroll = ScrollHandle.new();
    this.reviewScroll = ScrollHandle.new();
    /** The header's height as last measured (two lines and their padding until it is), where the question menu starts. */
    this.headerHeight = 66;
    /** The body's scroll state: an editor that opens at the end of a long body is scrolled into view. */
    this.bodyScroll = ScrollHandle.new();
    this.contextScroll = ScrollHandle.new();
    this.peekOptionsScroll = ScrollHandle.new();
    this.inlineContextQuestion = undefined;
    this.inlineContextOpen = true;
    this.bodyTopClipped = false;
    this.bodyBottomClipped = false;
    this.jumpScroll = ScrollHandle.new();
    this.crumbWidths = new Map();
  }

  /** "exclusive" in the dock (the terminals become a strip), "overlay" when maximized over the pane. */
  get priority() {
    const flow = this.controller.flow();
    return flow && this.ui.size(flow.flowId) === "max" ? "overlay" : "exclusive";
  }

  /** The form is in the dock or over the pane; in the sheet it lives in a window of the kit and the dock shows nothing. */
  visible() {
    const flow = this.controller.flow();
    return flow !== undefined && this.ui.size(flow.flowId) !== "sheet" && !(this.inPanel?.() && this.ui.size(flow.flowId) === "dock");
  }

  /** The room an exclusive form leaves above it: a form the reader dragged taller keeps only two rows of the feed. */
  paneKeep() { return this.ui.height === null ? undefined : FEED_KEEP + FEED_GAP; }

  size() {
    const flow = this.controller.flow();
    return flow ? this.ui.size(flow.flowId) : "dock";
  }

  /**
   * Change the form's size: "dock", "sheet" (opens the sheet window) or "max". The reader's choice of controls keeps the form
   * state, so switching never loses an answer. Returns true when the size changed.
   */
  setSize(size) {
    const flow = this.controller.flow();
    if (!flow) return false;
    const was = this.ui.size(flow.flowId);
    if (!this.ui.setSize(flow.flowId, size)) return false;
    if (was === "sheet") this.windows?.close(SHEET_KIND, { restore: false });
    this.reveal = size === "dock" ? undefined : this.controller.form()?.step;
    if (size === "sheet") this.openSheet();
    // Focus goes to the control that undoes the change, once the next frame has drawn it.
    const focusId = size === "dock" ? (was === "max" ? "rpc-ask-max" : "rpc-ask-sheet") : size === "max" ? "rpc-ask-restore" : undefined;
    if (focusId) this.controller.after(0, () => { try { this.baseOfLastRender?.focusHandle?.(focusId)?.focus(); } catch { /* the handle is gone */ } });
    this.controller.wake();
    return true;
  }

  /** Back to the compact form (Restore). */
  restore() { return this.setSize("dock"); }

  /** Called when the store changed: the sheet belongs to the flow that opened it, not to its successor. */
  sync() {
    const flowId = this.controller.flow()?.flowId;
    if (this.sheetFlowId !== flowId && this.windows?.isOpen(SHEET_KIND)) this.windows.close(SHEET_KIND, { restore: false });
    for (const id of this.ui.sizes.keys()) if (!this.controller.store.get(id)) this.ui.forget(id);
  }

  /** The sheet's window of the kit (defined on first use). */
  openSheet() {
    const { windows } = this;
    if (!windows) return;
    this.sheetFlowId = this.controller.flow()?.flowId;
    windows.define(SHEET_KIND, sheetWindow(this));
    windows.open(SHEET_KIND, { opener: this.baseOfLastRender?.focusHandle?.("rpc-ask-sheet") });
  }

  /** The sheet window's own close (Restore, Escape): put the flow that opened it back in the dock. */
  sheetClosed() {
    const id = this.sheetFlowId;
    this.sheetFlowId = undefined;
    if (id && this.ui.size(id) === "sheet" && this.ui.setSize(id, "dock")) this.controller.wake();
  }

  /** The controller's counts and ids, plus the id of the control that has keyboard focus (`focused`, null when none). */
  probe() {
    let focused = null;
    for (const [id, handle] of this.tracked ?? []) {
      try { if (handle.is_focused()) { focused = id; break; } } catch { /* a handle that cannot answer is not focused */ }
    }
    return { ...this.controller.probe(), focused, focusControls: [...(this.tracked?.keys() ?? [])] };
  }

  render(mode, base) {
    this.windows = base.windows ?? this.windows;
    this.formBox = base.formBox ?? this.formBox;
    this.baseOfLastRender = base;
    // Maximized: the page layout over the whole pane (the view places it); the sheet draws in its window of the kit.
    if (mode === "overlay") return renderPage(this, base, "max");
    const { controller } = this;
    const flow = controller.flow();
    const form = controller.form();
    const { t, typography } = base;
    const palette = askPalette(t);
    // focusRing reads only `accent`: the form rings with the mockup's `--focus`, drawn for keyboard focus only.
    // Every control tracks the view's focus handle for its id (when the view has made it), so Tab order, arrow keys and the
    // probe's `focused` see it; `this.tracked` is what this render tracked.
    this.tracked = new Map();
    const track = (element, id) => {
      const handle = base.focusHandle?.(id);
      if (!handle) return element;
      this.tracked.set(id, handle);
      // Track first, then the tab stop: the order the terminal dock uses, and the one that makes the handle a tab stop.
      return element.track_focus(handle).tab_stop(true);
    };
    const focus = id => { base.focusHandle?.(id)?.focus(); };
    // A step change redraws the body, and the control that had focus (Next, a Review row) may be gone: keyboard focus then stays
    // on the header's Next question arrow, which every step has, so Tab keeps walking from inside the form.
    const stepTo = change => { change(); focus(base.placement === "peek" ? "rpc-ask-continue" : "rpc-ask-next"); };
    const bodyRole = typography.roles["composer.body"];
    const size = bodyRole.sizeDip;
    const compact = narrow(base);
    const ctx = { ...base, compact, palette, ring: { accent: palette.focus }, track, stepTo, focus, controller, flow, form, size,
      active: controller.canAct(form), formHeight: this.formHeight };
    ctx.text = (el = div()) => paintRole(el, bodyRole);
    ctx.lineHeight = bodyRole.lineHeightDip;
    const { text } = ctx;
    const stale = controller.stale;
    const active = ctx.active;
    const viewport = ctx.viewportHeight ?? Infinity;
    const limit = flow.background ? Math.min(BACKGROUND_HEIGHT, viewport * BACKGROUND_SHARE)
      : Math.min(FOREGROUND_HEIGHT, viewport - FOREGROUND_INSET);
    const cap = Math.max(0, Math.floor(Math.min(limit, ctx.height ?? Infinity)));
    // A height the reader dragged replaces the natural cap (mockup: `max-height: none`), within the pane and the dock's room.
    const sized = this.ui.heightFor(ctx.paneHeight, ctx.height);
    const onReview = form.step === reviewStep(flow);
    const question = onReview ? undefined : flow.questions[form.step];

    ctx.contextScroll = this.contextScroll;
    ctx.peekOptionsScroll = this.peekOptionsScroll;
    if (ctx.placement === "peek") {
      const key = question ? `${flow.flowId}\u0000${question.id}` : undefined;
      if (this.inlineContextQuestion !== key) {
        this.inlineContextQuestion = key;
        this.inlineContextOpen = true;
        this.contextScroll.scroll_to_item(0);
        this.peekOptionsScroll.scroll_to_item(0);
        if (question) controller.contexts?.ensure(flow, question);
      }
    }
    ctx.inlineContextOpen = this.inlineContextOpen;
    ctx.toggleInlineContext = item => {
      this.inlineContextOpen = !this.inlineContextOpen;
      this.contextScroll.scroll_to_item(0);
      if (this.inlineContextOpen) controller.contexts?.ensure(flow, item);
      controller.wake();
    };
    const keys = this.keyHandler(question, ctx);
    ctx.keys = keys;
    this.setupButtons(ctx);
    if (base.placement === "peek") return this.renderPeek(ctx, question, onReview);
    // Line 1: the form name and the dismiss button. Line 2: where you are (question first, counter and arrows last).
    const title = paintRole(div().flex_1().min_w(0).truncate(), ctx.typography.roles["composer.section"]).text_color(t.foreground).child(flow.title ?? "Questions")
      .when((flow.title ?? "").length > LONG_LABEL * 2, el => el.tooltip(flow.title));
    // The pending pill, queue list and background form's put-aside action (LPT-2300).
    const queue = queueParts({ controller, ctx, text, flow, narrow: compact, iconButton: ctx.iconButton });
    const answered = flow.questions.filter(item => isAnswered(form, item)).length;
    const steps = stepsOf(flow, form);
    // The counter counts the questions that are still in the walk; on Review it says how many are answered.
    const counter = onReview ? `${answered} of ${flow.questions.length} answered` : `${steps.indexOf(form.step) + 1} of ${steps.length - 1}`;
    const trail = h_flex().w_full().min_w(0).min_h(TRAIL_HEIGHT).items_center().gap(compact ? 2 : 6).pr(compact ? 0 : HEAD_PAD.right + 2)
      .child(this.crumb(question ? question.label : "Review", form, ctx, onReview))
      .child(h_flex().flex_none().items_center()
        .child(ctx.iconButton("rpc-ask-previous", "ask-up", "Previous question", () => controller.back(), { width: SMALL_CONTROL }))
        .child(paintRole(text().flex_none().whitespace_nowrap().px(compact ? 0 : 2), ctx.typography.roles["composer.meta"]).text_color(t.muted).child(counter))
        .child(ctx.iconButton("rpc-ask-next", "ask-down", "Next question", () => controller.next(), { width: SMALL_CONTROL })));
    const titlePill = queue.pill("title");
    const trailPill = queue.pill("trail");
    const lineOne = h_flex().w_full().min_w(0).items_center().gap(6).child(title);
    if (titlePill) lineOne.child(titlePill);
    if (base.placement !== "peek") {
      lineOne.child(ctx.iconButton("rpc-ask-sheet", "ask-sheet", "Open as a sheet", () => this.setSize("sheet"), { always: true }));
      if (base.placement !== "panel") lineOne.child(ctx.iconButton("rpc-ask-max", "ask-max", "Maximize", () => this.setSize("max"), { always: true }));
      if (base.placement === "panel") lineOne.child(ctx.iconButton("rpc-ask-fold", "ask-close", "Show History", () => base.foldPanel(), { always: true }));
      else lineOne.child(queue.dismiss());
    }
    if (trailPill) trail.child(trailPill);
    const header = v_flex().id("rpc-ask-header").w_full().flex_none().min_w(0)
      .on_size_change(measured => { this.headerHeight = measured.height / (settings().zoom || 1); })
      .pl(narrow(ctx) ? NARROW_SIDE : HEAD_PAD.left).pr(HEAD_PAD.right).pt(HEAD_PAD.top).pb(HEAD_PAD.bottom)
      .child(lineOne).child(trail);

    const body = (onReview ? reviewBody(ctx) : questionBody(ctx, question)).id("rpc-ask-step-content");
    if (form.editor) {
      // The note preview above the editor can grow as the reader types. Reveal the editor again after any such resize.
      const editor = form.editor;
      body.on_size_change(() => {
        if (form.editor !== editor) return;
        this.revealEditor();
        base.wake();
      });
    }
    const side = narrow(ctx) ? NARROW_SIDE : BODY_PAD.x;
    const scroll = v_flex().id("rpc-ask-body").w_full().min_w(0).min_h(0).flex_1()
      .pl(side).pr(side + APP_SCROLLBAR_GUTTER).pt(BODY_PAD.top).overflow_y_scroll().track_scroll(this.bodyScroll)
      .child(ctx.placement === "peek" && ctx.inlineContextOpen ? body.flex_1().min_h(0) : body.flex_none());
    // Keep the editor a direct child: ScrollHandle.scroll_to_item only reveals direct children of the scroller.
    if (form.editor && (ctx.placement !== "panel" || form.editor.kind === "comment")) {
      const editor = editorBox(ctx, question);
      if (editor) scroll.child(editor.flex_none());
    }

    // Keep trailing space in the scroll extent, and clip the viewport separately from the fixed footer.
    scroll.child(div().id("rpc-ask-body-end-space").h(BODY_PAD.bottom).flex_none());
    const surface = rpcRowSurface(t);
    const viewportBody = v_flex().id("rpc-ask-body-clip").relative().flex_1().min_h(0).w_full().overflow_hidden().child(scroll);
    if (this.bodyTopClipped && ctx.paintTopScrollFade) viewportBody.child(ctx.paintTopScrollFade(surface).id("rpc-ask-body-fade-top"));
    if (this.bodyBottomClipped && ctx.paintOverflowFade) viewportBody.child(ctx.paintOverflowFade(surface, false, "y")
      .id("rpc-ask-body-fade-bottom").absolute().bottom_0().left_0().w_full().h(BODY_FADE));
    if (this.bodyTopClipped || this.bodyBottomClipped) viewportBody.child(Scrollbar.vertical("rpc-ask-body")
      .absolute().inset_0().viewport_from_layout().mode("hover"));

    // The question menu floats over the body, just under the header. Paint it last, above the body. The menu's click
    // handlers stop propagation separately: a painted overlay does not occlude hitboxes behind it in GPUI.
    const menu = form.jump ? this.jumpMenu(ctx) : undefined;

    const root = v_flex().id("rpc-ask-form").relative().w_full().min_w(0).rounded(RADIUS).overflow_hidden().bg(surface)
      .accessibility_label(`${flow.title ?? "Questions"}, question form`)
      .when(stale, el => el.opacity(STALE_OPACITY))
      .when(base.placement === "panel" || base.placement === "peek", el => el.h_full().flex_1().min_h(0))
      .when(base.placement !== "panel" && base.placement !== "peek" && sized === undefined, el => el.max_h(cap)).when(base.placement !== "panel" && base.placement !== "peek" && sized !== undefined, el => el.h(sized).flex_none())
      .child(header).child(queue.list() ?? div()).child(viewportBody).child(this.footer(form, onReview, ctx, text, active))
      .when(base.placement !== "panel" && base.placement !== "peek", el => el.child(this.handle(ctx, sized)))
      .when(Boolean(menu), el => el.child(menu));
    return this.trackForm(root, ctx);
  }

  /** The status words and warning state shared by the real footer and the width probe. */
  statusInfo(form, ctx) {
    const { controller } = this;
    if (form.phase === "unconfirmed") return { message: "Could not confirm whether Pi received your answer. Your answers are kept.", warn: true };
    if (controller.stale) return { message: "Disconnected from Pi. Your answers are kept; reconnecting…", warn: true };
    if (form.notice) return { message: form.notice, warn: Boolean(form.guard) || controller.readOnly };
    if (ctx.placement === "peek" && controller.readOnly) {
      const claimed = controller.store.owners.get(form.flowId)?.claimed;
      return { message: claimed ? "This form is open in another view." : "Opening form…", warn: claimed === true };
    }
    if (form.phase === "sending") return { message: "Sending your answer…", warn: false };
    if (form.phase === "checking") return { message: "Checking whether Pi received your answer…", warn: true };
    if (controller.queue.notice) return { message: controller.queue.notice, warn: true };
    return { message: "", warn: false };
  }

  /** Hidden content-sized tree reporting the peek form's unbounded natural form-box width (LPT-3043). */
  peekWidthProbe(ctx, question, onReview) {
    const { flow, form } = ctx;
    const multi = flow.questions.length > 1;
    const bodyRole = ctx.typography.roles["composer.body"];
    const sectionRole = ctx.typography.roles["composer.section"];
    const metaRole = ctx.typography.roles["composer.meta"];
    const probe = v_flex().id(`rpc-ask-peek-width-probe-${this.peekWidthSequence ?? 1}`).flex_none().items_start().px(PEEK.side).pt(PEEK.top).pb(PEEK.bottom)
      .on_size_change(size => {
        const width = size.width / (settings().zoom || 1);
        if (!Number.isFinite(width) || width <= 0) return;
        if (this.peekNaturalWidth !== undefined && Math.abs(this.peekNaturalWidth - width) < 0.01) return;
        this.peekNaturalWidth = width;
        ctx.wake?.();
      });
    if (multi) {
      const tabs = h_flex().flex_none().items_center().gap(PEEK.tabGap);
      [...flow.questions, null].forEach((item, index) => {
        const current = form.step === index;
        const tab = h_flex().flex_none().items_center().gap(4);
        if (item) tab.child(widthText(metaRole, isAnswered(form, item) ? "✓" : String(index + 1)));
        tab.child(widthText(current ? sectionRole : bodyRole, item?.label ?? "Review"));
        tabs.child(tab);
      });
      probe.child(tabs);
    }
    if (onReview) {
      const list = v_flex().flex_none().items_start().gap(PEEK.reviewGap);
      flow.questions.forEach(item => {
        const answer = form.answers[item.id];
        const chosen = (answer?.values ?? []).map(value => item.options.find(option => option.value === value)?.label ?? value);
        if (answer?.customSelected && answer.customText?.trim()) chosen.push(answer.customText.trim());
        list.child(v_flex().flex_none().items_start()
          .child(widthLines(bodyRole, item.label))
          .child(widthLines(sectionRole, chosen.join(", ") || "—")));
      });
      probe.child(list);
    } else probe.child(peekQuestionWidthProbe(ctx, question));
    const foot = v_flex().flex_none().items_start().pt(PEEK.footerGap);
    const { message } = this.statusInfo(form, ctx);
    if (message) {
      const row = h_flex().flex_none().items_center().gap(4).pb(4).child(widthLines(bodyRole, message));
      if (form.phase === "unconfirmed") row.child(widthButton(ctx, "Check again"));
      foot.child(row);
    }
    const actions = h_flex().flex_none().items_center().gap(4)
      .child(widthButton(ctx, form.guard === "dismiss" ? "Confirm cancel" : "Cancel", { quiet: true }));
    if (!multi) actions.child(widthText(metaRole, `1–${flow.questions[0]?.options?.length ?? 0} choose · Enter sends`));
    actions.child(div().flex_none());
    if ((multi || onReview) && form.step > 0) actions.child(widthButton(ctx, "Back", { quiet: true }));
    if (multi && !onReview) actions.child(widthButton(ctx, "Skip", { quiet: true }));
    const label = onReview || !multi ? "Send" : form.step === flow.questions.length - 1 ? "Review" : "Next";
    actions.child(widthButton(ctx, label, { primary: true }));
    foot.child(actions);
    probe.child(foot);
    return h_flex().id("rpc-ask-peek-width-measure").absolute().left_0().top_0().w(100000).opacity(0).flex_none().child(probe);
  }

  /** The peek has its own chrome: the App supplies the title and the form supplies only its work. */
  renderPeek(ctx, question, onReview) {
    const { flow, form, controller, t, text, palette } = ctx;
    const multi = flow.questions.length > 1;
    const step = form.step;
    const widthFit = Number.isFinite(ctx.peekWidthCap) && ctx.peekWidthCap > 0;
    if (widthFit) {
      const widthKey = `${flow.flowId}\u0000${step}\u0000${question?.id ?? ""}\u0000${onReview ? 1 : 0}`;
      if (this.peekWidthKey !== widthKey) {
        this.peekWidthKey = widthKey;
        this.peekWidthSequence = (this.peekWidthSequence ?? 0) + 1;
        this.peekNaturalWidth = undefined;
      }
    }
    const naturalWidth = widthFit ? this.peekNaturalWidth : undefined;
    const targetWidth = naturalWidth === undefined ? undefined : Math.min(naturalWidth, ctx.peekWidthCap);
    if (widthFit && targetWidth !== undefined) ctx.width = targetWidth;
    const contextTopGap = multi && !onReview && question?.context?.trim() ? PEEK_CONTEXT_GAP : 0;
    const key = widthFit ? `${flow.flowId}\u0000${step}\u0000${targetWidth ?? "measuring"}` : `${flow.flowId}\u0000${step}`;
    if (this.peekMeasureKey !== key) {
      this.peekMeasureKey = key;
      this.peekMeasureVersion = (this.peekMeasureVersion ?? 0) + 1;
      this.peekMeasurements = { footer: undefined, body: undefined, context: question?.context?.trim() ? undefined : 0 };
    }
    // Native size observers only report changes for the same element identity.
    // A new identity on every step visit guarantees fresh measurements, even for equal-sized elements.
    ctx.peekMeasureId = id => `${id}-${flow.flowId}-${step}-${this.peekMeasureVersion}`;
    const measurements = this.peekMeasurements;
    const report = () => {
      if (this.peekMeasurements !== measurements || this.controller.form()?.flowId !== flow.flowId || this.controller.form()?.step !== step) return;
      if ([measurements.footer, measurements.body, measurements.context].some(value => value === undefined)) return;
      if (widthFit && naturalWidth === undefined) return;
      const height = PEEK.top + PEEK.bottom + (multi ? PEEK.tabHeight + 1 : 0) + measurements.footer + measurements.body + measurements.context + contextTopGap;
      ctx.fitHeight?.(height, widthFit ? naturalWidth : undefined);
    };
    ctx.peekContextNatural = measurements.context === undefined ? undefined : Math.max(0, measurements.context - (question?.context?.trim() ? PEEK_CONTEXT_GAP : 0));
    ctx.peekContextTopGap = contextTopGap;
    ctx.peekOptionHover = this.peekOptionHover;
    ctx.setPeekOptionHover = index => { if (this.peekOptionHover !== index) { this.peekOptionHover = index; controller.wake(); } };
    ctx.reportQuestionHeight = height => { measurements.body = height; report(); };
    // Context's natural content plus the viewport's vertical padding and the gap before the question.
    ctx.reportContextHeight = content => { measurements.context = content + 20 + PEEK_CONTEXT_GAP; report(); };
    ctx.peekAdvance = () => {
      if (!controller.canAct()) return;
      if (!multi && !onReview) controller.go(reviewStep(flow));
      if (onReview || !multi) controller.review("submit");
      else ctx.stepTo(() => controller.next());
    };
    const sizedWidth = widthFit && targetWidth !== undefined;
    const root = v_flex().id("rpc-ask-form").h_full().flex_1().min_w(0).min_h(0)
      .px(PEEK.side).pt(PEEK.top).pb(PEEK.bottom)
      .when(sizedWidth, el => el.w(targetWidth))
      .when(!sizedWidth, el => el.w_full())
      .accessibility_label(`${flow.title ?? "Questions"}, question form`)
      .when(controller.stale, el => el.opacity(STALE_OPACITY));
    if (multi) {
      const tabs = h_flex().id("rpc-ask-tabs").w_full().min_w(0).flex_none().items_center().gap(PEEK.tabGap)
        .border_b_1().border_color(palette.line);
      [...flow.questions, null].forEach((item, index) => {
        const current = form.step === index;
        const enabled = ctx.active && stepsOf(flow, form).includes(index);
        const id = `rpc-ask-tab-${index}`;
        const label = item?.label ?? "Review";
        let tab = ctx.track(Button.new(id).h(PEEK.tabHeight).min_w(0).px(0).rounded(0).items_center().gap(4)
          .border_b_2().border_color(current ? palette.accent : CLEAR), id);
        if (enabled) tab = tab.cursor_pointer().hover(style => style.bg(t.hover));
        tab = focusRing(tab, ctx.ring).on_key_down(ctx.keys()).accessibility_label(`${label}${current ? ", current" : ""}`)
          .on_click(() => { if (enabled) { controller.go(index); ctx.focus(id); } });
        if (item) tab.child(paintRole(text(), ctx.typography.roles["composer.meta"]).text_color(t.muted)
          .child(isAnswered(form, item) ? "✓" : String(index + 1)));
        tabs.child(tab.child(text().truncate().text_color(current ? t.foreground : t.muted)
          .when(current, el => paintRole(el, ctx.typography.roles["composer.section"])).child(label)));
      });
      root.child(tabs);
    }
    let body;
    if (onReview) {
      const list = v_flex().id(ctx.peekMeasureId("rpc-ask-review-list")).w_full().min_w(0).gap(PEEK.reviewGap)
        .on_size_change(size => { measurements.body = size.height / (settings().zoom || 1) + PEEK.top; report(); });
      flow.questions.forEach(item => {
        const answer = form.answers[item.id];
        const chosen = (answer?.values ?? []).map(value => item.options.find(option => option.value === value)?.label ?? value);
        if (answer?.customSelected && answer.customText?.trim()) chosen.push(answer.customText.trim());
        list.child(v_flex().w_full().min_w(0).child(text().whitespace_normal().text_color(t.foreground).child(item.label))
          .child(paintRole(text().whitespace_normal(), ctx.typography.roles["composer.section"]).text_color(palette.accent)
            .child(chosen.join(", ") || "—")));
      });
      body = v_flex().id("rpc-ask-review").relative().w_full().flex_shrink(1).min_h(0).pt(PEEK.top)
        .child(div().id("rpc-ask-review-scroll").w_full().min_h(0).flex_1().overflow_y_scroll().track_scroll(this.reviewScroll).child(list))
        .child(Scrollbar.vertical("rpc-ask-review-scroll").absolute().inset_0().viewport_from_layout().mode("hover"));
    } else body = questionBody(ctx, question).id(ctx.peekMeasureId("rpc-ask-step-content")).flex_1().min_h(0).pt(contextTopGap);
    root.child(body);
    const status = this.status(form, ctx, text);
    const footer = v_flex().id(ctx.peekMeasureId("rpc-ask-footer")).w_full().flex_none().pt(PEEK.footerGap)
      .on_size_change(size => { measurements.footer = size.height / (settings().zoom || 1); report(); });
    if (status) footer.child(h_flex().w_full().min_w(0).gap(4).pb(4).child(status)
      .when(form.phase === "unconfirmed", row => row.child(ctx.button("rpc-ask-check", "Check again", () => controller.retryConfirmation(), { enabled: true }))));
    const actions = h_flex().w_full().min_w(0).items_center().gap(4)
      .child(ctx.button("rpc-ask-cancel", form.guard === "dismiss" ? "Confirm cancel" : "Cancel", () => controller.dismiss("Cancel", { cancel: true }), { quiet: true }));
    if (!multi) actions.child(paintRole(text(), ctx.typography.roles["composer.meta"]).text_color(t.dim ?? t.muted).child(`1–${flow.questions[0].options.length} choose · Enter sends`));
    actions.child(div().flex_1());
    if ((multi || onReview) && form.step > 0) actions.child(ctx.button("rpc-ask-back", "Back", () => ctx.stepTo(() => controller.back()), { quiet: true }));
    if (multi && !onReview) actions.child(ctx.button("rpc-ask-skip", "Skip", () => ctx.stepTo(() => controller.skip()), { quiet: true }));
    const label = onReview || !multi ? "Send" : form.step === flow.questions.length - 1 ? "Review" : "Next";
    actions.child(ctx.button("rpc-ask-continue", label, ctx.peekAdvance, { primary: true }));
    root.child(footer.child(actions));
    if (widthFit) root.child(this.peekWidthProbe(ctx, question, onReview));
    report();
    return root;
  }

  /** Sample the last completed layout, including scrollbar drags that move no form control. */
  syncBodyScroll() {
    if (!this.controller.flow() || this.size() !== "dock") return;
    const height = this.bodyScroll.viewport_size().height;
    if (height <= 0) return;
    const offset = this.bodyScroll.offset().y;
    const top = offset > 1;
    const bottom = this.bodyScroll.content_size().height - height - offset > 1;
    if (this.bodyTopClipped === top && this.bodyBottomClipped === bottom) return;
    this.bodyTopClipped = top;
    this.bodyBottomClipped = bottom;
    this.controller.wake();
  }

  /**
   * The form's rectangle for the windows that open beside it and the form's own height for the handle, and the drag: while the
   * handle is pressed the whole window reports the pointer (the press began on a 10 px strip, the pointer leaves it at once).
   */
  trackForm(root, ctx) {
    const zoom = settings().zoom || 1;
    const move = event => {
      this.formBox?.observe(event);
      if (!this.ui.drag) return;
      if (event.pressed_button !== "left") { this.endDrag(); return; }
      this.ui.moveDrag(event.position.y / zoom, ctx.paneHeight);
      this.controller.wake();
    };
    const el = root.on_size_change(size => {
      this.formBox?.resized(size);
      const height = size.height / zoom;
      if (Math.abs(height - this.formHeight) > 0.5) this.formHeight = height;
    }).on_window_mouse_move(move).on_window_mouse_up("left", () => this.endDrag());
    return el;
  }

  endDrag() {
    if (this.ui.endDrag()) this.controller.wake();
  }

  /**
   * The resize handle on the form's top edge (mockup `.mix-handle`): a 10 px strip across the form, inset 24 px, with a small bar.
   * Drag it, or focus it and press Up, Down, PageUp, PageDown (taller or shorter), Home, End, Enter (natural height).
   */
  handle(ctx, sized) {
    const { palette } = ctx;
    const dragging = this.ui.drag !== undefined;
    const hot = this.handleHover || dragging;
    const focused = this.tracked?.get("rpc-ask-handle")?.is_focused?.() ?? false;
    const bar = div().mt(3).h(3).rounded(2).bg(focused ? palette.accent : hot ? palette.icon : palette.line).w(hot || focused ? 44 : 32);
    const strip = h_flex().id("rpc-ask-handle").absolute().top(0).left(24).right(24).h(HANDLE_HEIGHT).items_start().justify_center()
      .cursor_ns_resize().role("splitter").accessibility_label("Resize questions").tooltip("Drag to resize")
      .on_hover(hovered => { if (this.handleHover !== hovered) { this.handleHover = hovered; this.controller.wake(); } })
      .on_mouse_down("left", (event, cx) => {
        cx.stop_propagation();
        const zoom = settings().zoom || 1;
        this.ui.beginDrag(event.position.y / zoom, sized ?? this.formHeight);
        this.controller.wake();
      })
      .on_key_down((event, cx) => {
        const key = String(event.keystroke ?? event.key ?? "");
        const next = keyHeight(key, sized ?? this.formHeight, ctx.paneHeight);
        if (next === undefined) { ctx.keys()(event, cx); return; }
        cx.stop_propagation?.();
        this.ui.setHeight(next, ctx.paneHeight);
        this.controller.wake();
      });
    return ctx.track(strip.child(bar), "rpc-ask-handle");
  }

  /** The answer editor lives outside the form but uses the same native image chips. */
  renderAnswerImages(base, tiles, remove) {
    const form = this.controller.form();
    if (!form) return null;
    const { t, typography } = base;
    const palette = askPalette(t);
    const bodyRole = typography.roles["composer.body"];
    // These controls belong to the composer or its overlay, not the dock's keyboard walk.
    const ctx = { ...base, form, palette, ring: { accent: palette.focus }, active: this.controller.canAct(form),
      track: el => el, keys: () => () => {}, text: (el = div()) => paintRole(el, bodyRole) };
    this.setupButtons(ctx);
    return imageStrip(ctx, tiles, {
      onPreview: (tile, title) => previewTile(ctx, tile, title),
      onRemove: tile => remove(tile.id),
      onRetry: tile => this.controller.images?.retry(tile.id),
    });
  }

  setupButtons(ctx) {
    const { active, keys, palette, t, text, track } = ctx;
    /** An icon button: a tab stop with a tooltip, and a small dot when `dot` says there is something behind it. */
    ctx.iconButton = (id, name, label, onClick, { width = CONTROL, dot = false, color = palette.icon, always = false, key = keys() } = {}) => {
      const button = focusRing(
        track(Button.new(id).size(roleControlHeight(ctx.typography.roles["composer.body"], width, CONTROL_PAD_Y)).flex_none().p(0).rounded(6).items_center().justify_center().cursor_pointer().tab_stop(true)
          .relative().hover(style => style.bg(t.hover)), id), ctx.ring)
        .on_key_down(key)
        .accessibility_label(label)
        .tooltip(label)
        .on_click(() => { if (active || always) onClick(); })
        .child(ctx.icon(name, color).size(ICON));
      // Mockup `.note-dot`: a 5 px dot in the accent at the corner of the button.
      return dot ? button.child(div().absolute().top(4).right(4).size(5).rounded_full().bg(palette.accent)) : button;
    };
    /** A text button of the footer and the editor. `primary` is F's green, `danger` the cancel color, `quiet` the muted one. */
    ctx.button = (id, label, onClick, { primary = false, danger = false, quiet = false, enabled = active, height = CONTROL, hold = false, key = keys() } = {}) => {
      const role = ctx.typography.roles[primary || hold ? "composer.section" : "composer.body"];
      let el = track(Button.new(id).h(roleControlHeight(role, height, CONTROL_PAD_Y)).flex_none().px(quiet ? 6 : 8).rounded(6).items_center().justify_center().tab_stop(true), id);
      if (enabled) el = el.cursor_pointer().hover(style => style.bg(primary ? palette.solidHover : t.hover));
      el = focusRing(el, ctx.ring).on_key_down(key).accessibility_label(enabled ? label : `${label}, unavailable`)
        .on_click(() => { if (enabled) onClick(); });
      // The primary action is F's green: dark green with white text in Paper, mint with dark text in Ink.
      if (primary) el = el.bg(enabled ? palette.solid : t.hover);
      const color = primary ? (enabled ? palette.solidText : t.dim ?? t.muted) : danger ? palette.danger : quiet ? t.muted : t.foreground;
      return el.child(text().whitespace_nowrap().text_color(color).when(primary || hold, node => paintRole(node, ctx.typography.roles["composer.section"])).child(label));
    };
  }

  /** Reveal the in-form editor after the host has laid it out. */
  revealEditor() {
    const target = this.size() === "dock" ? { scroll: this.bodyScroll, index: 1 } : this.pageEditor;
    target?.scroll.scroll_to_item(target.index);
  }

  /** The question name with a chevron: it opens the menu of every question and Review (mockup `.crumb-jump`). */
  crumb(label, form, ctx, onReview) {
    const { t, palette, controller, text, flow } = ctx;
    const compact = narrow(ctx);
    if (this.crumbFlow !== flow.flowId) {
      this.crumbFlow = flow.flowId;
      this.crumbWidths.clear();
    }
    const step = form.step;
    let widths = this.crumbWidths.get(step);
    if (!widths) this.crumbWidths.set(step, widths = {});
    // Measure both the text slot and one unclipped copy of the label. Character counts miss narrow and wide glyphs.
    const cut = () => widths.natural > widths.allocated;
    const measure = field => ({ width }) => {
      const wasCut = cut();
      widths[field] = width;
      if (cut() !== wasCut && flow.flowId === this.crumbFlow && step === form.step) ctx.wake();
    };
    const caption = text().min_w(0).text_color(t.foreground).child(label);
    if (onReview) caption.flex_none().whitespace_nowrap();
    else caption.truncate().id(`rpc-ask-crumb-text-${step}`).on_size_change(measure("allocated"));
    const button = ctx.track(Button.new("rpc-ask-jump").h(roleControlHeight(ctx.typography.roles["composer.body"], SMALL_CONTROL, CONTROL_PAD_Y)).min_w(0).pl(6).pr(compact ? 2 : 4).ml(-6).rounded(6).items_center().gap(2)
      .cursor_pointer().tab_stop(true).hover(style => style.bg(t.hover)).when(form.jump, el => el.bg(t.hover)), "rpc-ask-jump");
    const slot = h_flex().flex_1().min_w(0).items_center().relative()
      .child(focusRing(button, ctx.ring).on_key_down(form.jump ? this.jumpKeys(ctx, step) : ctx.keys())
        .accessibility_label(`${label}, go to another question`)
        .when(!onReview && cut(), el => el.tooltip(label))
        .on_click(() => {
          if (form.jump) return this.closeJump(form);
          if (!ctx.active) return;
          controller.toggleJump();
          ctx.focus(`rpc-ask-jump-${step}`);
        })
        .child(caption)
        .child(ctx.icon("ask-down", palette.icon).size(compact ? 12 : ICON).flex_none()));
    // Use the Activity view's off-layout text measuring pattern: GPUI lays out the full text without painting it.
    if (!onReview) slot.child(h_flex().absolute().left_0().top_0().w(8192).opacity(0)
      .child(text().id(`rpc-ask-crumb-measure-${step}`).flex_none().whitespace_nowrap().on_size_change(measure("natural")).child(label)));
    return slot;
  }

  /**
   * The menu of every question that is not skipped, then Review, with the current one marked and the answered ones checked.
   * It stays inside the form and scrolls when the form is short (mockup `fit()`).
   */
  jumpMenu(ctx) {
    const { flow, form, controller, palette, t, text } = ctx;
    const steps = stepsOf(flow, form);
    const top = this.headerHeight + JUMP.gap;
    // What is left of the form under the header, with a little air at the bottom edge; the list scrolls inside it.
    const room = (this.formHeight || FOREGROUND_HEIGHT) - top - JUMP.gap * 4;
    const list = v_flex().id("rpc-ask-jump-list").absolute().top(top).left(JUMP.inset).right(JUMP.inset).max_w(JUMP.maxWidth)
      .max_h(Math.max(84, room)).overflow_y_scroll().track_scroll(this.jumpScroll)
      .p(JUMP.pad).rounded(8).border_1().border_color(palette.line).bg(t.background)
      .on_size_change(() => {
        if (!form.jump) return;
        // The freshly opened menu has now laid out its rows. Reveal the focused one even when it starts below the fold.
        const position = steps.findIndex(index => this.tracked.get(`rpc-ask-jump-${index}`)?.is_focused());
        if (position < 0) return;
        this.jumpScroll.scroll_to_item(position);
        ctx.wake();
      })
      .shadow_md().accessibility_label("Questions and review")
      .on_click((_event, click) => click.stop_propagation());
    steps.forEach(index => {
      const review = index === reviewStep(flow);
      const question = flow.questions[index];
      const current = form.step === index;
      const done = !review && isAnswered(form, question);
      const label = review ? "Review" : question.label;
      const id = `rpc-ask-jump-${index}`;
      list.child(focusRing(ctx.track(Button.new(id).w_full().min_h(JUMP.row).px(8).py(2).rounded(6).justify_start().cursor_pointer().tab_stop(true)
        .bg(current ? palette.selection : CLEAR).hover(style => style.bg(current ? palette.selection : t.hover)), id), ctx.ring)
        .on_key_down(this.jumpKeys(ctx, index))
        .accessibility_label(`${label}${done ? ", answered" : ""}${current ? ", current" : ""}`)
        .on_click((_event, click) => {
          click.stop_propagation();
          if (!ctx.active) return;
          controller.jumpTo(index);
          ctx.focus("rpc-ask-jump");
        })
        .child(h_flex().w_full().min_w(0).items_center().gap(8)
          .child(text().flex_none().w(14).text_color(t.muted).child(review ? "" : String(index + 1)))
          .child(text().flex_1().min_w(0).truncate().text_color(current ? palette.accent : t.foreground).child(label))
          .child(done ? ctx.icon("check", palette.accent).size(ICON).flex_none() : div().size(ICON).flex_none())));
    });
    return list;
  }

  closeJump(form) {
    if (!form?.jump) return false;
    this.controller.escape();
    this.tracked?.get("rpc-ask-jump")?.focus();
    return true;
  }

  /** Stereo's root binds Tab as an action, before raw key handlers. Only intercept when the open menu owns focus. */
  tabFromJumpMenu() {
    const form = this.controller.form();
    if (!form?.jump || !this.tracked) return false;
    for (const [id, handle] of this.tracked) {
      if ((id === "rpc-ask-jump" || id.startsWith("rpc-ask-jump-")) && handle.is_focused()) return this.closeJump(form);
    }
    return false;
  }

  /** F's question menu keys. Enter and Space activate the row's native button. */
  jumpKeys(ctx, index) {
    return (event, click) => {
      const stroke = String(event.keystroke ?? event.key ?? "");
      if (["escape", "ctrl-c", "tab", "shift-tab"].includes(stroke)) {
        click.stop_propagation();
        this.closeJump(ctx.form);
        return;
      }
      if (!["up", "down", "home", "end"].includes(stroke)) return;
      click.stop_propagation();
      const steps = stepsOf(ctx.flow, ctx.form);
      const at = steps.indexOf(index);
      const to = stroke === "home" ? 0 : stroke === "end" ? steps.length - 1
        : (at + (stroke === "down" ? 1 : steps.length - 1)) % steps.length;
      ctx.focus(`rpc-ask-jump-${steps[to]}`);
      this.jumpScroll.scroll_to_item(to);
      ctx.wake();
    };
  }

  /**
   * Keyboard for every control of the form (the mockup's `formKey`): Escape closes what is open (the question menu, the
   * editor) and otherwise cancels (asks again when something is chosen), Up and Down move focus through the options, Left and
   * Right go to the previous or next question, 1-9 pick that option (on Review, 1 submits and 2 cancels, each with its second
   * press), N adds a note to the focused option (Shift+N to the question, on Review to the focused action), D skips, T changes
   * the type, Ctrl+C cancels like Escape. Enter and Space on a focused control press it.
   * Returns a factory: `keys(optionIndex)` is the handler of one control.
   */
  keyHandler(question, ctx) {
    const { controller } = ctx;
    const count = (question?.options.length ?? 0) + 1;
    return (optionIndex, reviewAction) => (event, click) => {
      const stroke = String(event.keystroke ?? event.key ?? "");
      const handled = () => { click?.stop_propagation?.(); };
      if (stroke === "escape" || stroke === "ctrl-c") {
        handled();
        // Escape saves the innermost editor before it restores a page or dismisses the dock form.
        if (controller.form()?.editor) { this.closeEditor(ctx); return; }
        if (ctx.escape) { ctx.escape(); return; }
        if (ctx.active) controller.escape();
        return;
      }
      if (!ctx.active) return;
      if (ctx.placement === "peek" && stroke === "enter" && optionIndex !== undefined) {
        handled();
        ctx.peekAdvance?.();
        return;
      }
      // Plain Enter remains the focused control's activation; modified composer send keys advance the form.
      if (stroke.includes("-") && ctx.sendKeys?.includes(stroke)) {
        handled();
        if (ctx.selectQuestion && !ctx.selectQuestion()) return;
        if (question) ctx.stepTo(() => controller.next());
        else if (controller.canSubmit(controller.form())) controller.review("submit");
        return;
      }
      if (stroke === "left") { handled(); ctx.stepTo(() => controller.back()); return; }
      if (stroke === "right") { handled(); ctx.stepTo(() => controller.next()); return; }
      if ((stroke === "up" || stroke === "down") && optionIndex !== undefined && !ctx.page) {
        handled();
        const to = (optionIndex + (stroke === "down" ? 1 : count - 1)) % count;
        ctx.focus(`rpc-ask-option-${to}`);
        return;
      }
      if (/^[1-9]$/.test(stroke)) {
        handled();
        if (ctx.selectQuestion && !ctx.selectQuestion()) return;
        const n = Number(stroke);
        if (question) { if (n <= count) controller.pick(n - 1); }
        else if (n === 1) controller.review("submit");
        else if (n === 2) controller.review("cancel");
        return;
      }
      if (stroke === "n" || stroke === "shift-n") {
        if (question && stroke === "n" && !(optionIndex < question.options.length)) return;
        handled();
        if (ctx.selectQuestion && !ctx.selectQuestion()) return;
        if (!question) controller.openEditor("comment", reviewAction ?? "submit");
        else if (stroke === "shift-n") controller.openEditor("question");
        else if (optionIndex !== undefined && optionIndex < question.options.length) controller.openEditor("option", optionIndex);
        return;
      }
      if (question && (stroke === "d" || stroke === "t")) {
        handled();
        if (ctx.selectQuestion && !ctx.selectQuestion()) return;
        if (stroke === "d") ctx.stepTo(() => controller.skip());
        else controller.toggleType();
      }
    };
  }

  /**
   * The drawing context of a page layout (the sheet and the maximized form): the dock's context plus the palette, the focus
   * ring, tracked controls, the text helper and the keys. `escape` is what Escape does there. The compact form builds the same
   * pieces inline in render().
   */
  pageContext(base, { escape, width, keepTracked = false } = {}) {
    const { controller } = this;
    const { t, typography } = base;
    const palette = askPalette(t);
    // The kit builds the sheet title controls first, then its body. Both belong to the same keyboard order and focus probe.
    if (!keepTracked || !this.tracked) this.tracked = new Map();
    const track = (element, id) => {
      const handle = base.focusHandle?.(id);
      if (!handle) return element;
      this.tracked.set(id, handle);
      return element.track_focus(handle).tab_stop(true);
    };
    const stepTo = change => {
      const previous = controller.form()?.step;
      change();
      const step = controller.form()?.step;
      this.reveal = step;
      if (step === undefined || step === previous) return;
      // Next and the outline disappear in maximized Review; Back and the review rows disappear on the way out.
      // Keep focus in the form so Tab and Escape do not fall through to Pi after a redraw.
      const review = reviewStep(flow);
      const pane = this.size();
      if (pane === "max" && (step === review || previous === review)) {
        // Focus the shared header control while it is still mounted. The App can drop a focus request on the incoming Back
        // or outline if the next tree has not laid out yet (a zero-delay task is not a layout boundary).
        base.focusHandle?.("rpc-ask-restore")?.focus();
        return;
      }
      const anchor = step === review ? "rpc-ask-back" : `rpc-ask-outline-${step}`;
      controller.after(0, () => {
        const current = controller.form();
        if (current?.flowId !== flow.flowId || current.step !== step || this.size() !== pane) return;
        // On an ordinary question change keep the control that already has focus, if it is still in the page.
        if (step !== review && previous !== review && [...this.tracked.values()].some(handle => handle.is_focused())) return;
        base.focusHandle?.(anchor)?.focus();
      });
    };
    const ctx = { ...base, width: width ?? base.width, palette, ring: { accent: palette.focus }, track, stepTo, page: true, escape };
    const bodyRole = typography.roles["composer.body"];
    const size = bodyRole.sizeDip;
    const text = (el = div()) => paintRole(el, bodyRole);
    const flow = controller.flow();
    const form = controller.form();
    const active = controller.canAct(form);
    const onReview = form.step === reviewStep(flow);
    const question = onReview ? undefined : flow.questions[form.step];
    Object.assign(ctx, {
      controller, flow, form, active, size, text, lineHeight: bodyRole.lineHeightDip, focus: id => { if (id) base.focusHandle?.(id)?.focus(); },
      advanceFocus: () => (controller.form()?.step === reviewStep(flow) && this.size() === "max" ? "rpc-ask-restore" : "rpc-ask-continue"),
    });
    ctx.keys = this.keyHandler(question, ctx);
    this.setupButtons(ctx);
    return { ctx, text, flow, form, active, onReview, question };
  }

  closeEditor(ctx) {
    const { controller, flow } = ctx;
    const { editor } = controller.form();
    const qi = flow.questions.findIndex(question => question.id === editor.questionId);
    controller.saveEditor();
    ctx.focus(openerId(editor, flow.questions[qi], ctx.page ? qi : undefined));
  }

  /** The page uses the same prompt and question note, with a numbered gutter. */
  pagePrompt(question, index, current, ctx, text, opts) {
    return h_flex().w_full().min_w(0).items_start().gap(8)
      .child(text().flex_none().min_w(16).pt(4).text_color(current ? ctx.palette.accent : ctx.t.muted)
        .when(current, el => paintRole(el, ctx.typography.roles["composer.section"])).child(String(index + 1)))
      .child(v_flex().flex_1().min_w(0).child(promptRow(ctx, question, opts)));
  }

  review(_flow, _form, ctx) { return reviewBody(ctx); }

  // The parts of a question, in the shape the page layout of slice W reuses (rpc-ask-page.js); the drawing is rpc-ask-form-question.js.
  question(question, _form, ctx) { return questionBody(ctx, question); }
  prompt(question, ctx, _text, opts) { return promptRow(ctx, question, opts); }
  modeRow(question, ctx, _text, opts) { return modeRow(ctx, question, opts); }
  peek(question, ctx) { return contextPeek(ctx, question); }
  choices(question, _form, ctx, _text, opts) { return choiceList(ctx, question, opts); }

  footer(form, onReview, ctx, text, _active, { lead } = {}) {
    const { controller, t } = ctx;
    const actions = h_flex().w_full().min_w(0).items_center().gap(4);
    // While a note or custom answer is open, its in-panel Save is the primary action.
    if (onReview) {
      const cancel = form.guard === "review:cancel" ? "Confirm cancel" : "Cancel form";
      actions.child(ctx.button("rpc-ask-cancel", cancel, () => controller.review("cancel"), { danger: true }))
        .child(div().flex_1())
        .child(ctx.button("rpc-ask-submit", "Submit answers", () => controller.review("submit"), { primary: !form.editor, enabled: controller.canSubmit(form) }));
    } else {
      if (ctx.placement === "panel" || ctx.placement === "peek") actions.child(ctx.button("rpc-ask-cancel", "Cancel", () => controller.dismiss("Cancel", { cancel: true }), { danger: true }));
      if (lead) actions.child(paintRole(text().flex_none().px(4), ctx.typography.roles["composer.meta"]).text_color(t.muted).child(lead));
      actions.child(div().flex_1())
        .when(!ctx.page, el => el.child(ctx.button("rpc-ask-skip", "Skip", () => ctx.stepTo(() => controller.skip()))))
        .child(ctx.button("rpc-ask-continue", "Next", () => ctx.stepTo(() => controller.next()), { primary: !form.editor }));
    }
    const status = this.status(form, ctx, text);
    const foot = v_flex().id("rpc-ask-footer").w_full().flex_none().min_w(0)
      .pl(narrow(ctx) ? NARROW_SIDE : FOOT_PAD.left).pr(FOOT_PAD.right).pt(FOOT_PAD.top).pb(FOOT_PAD.bottom);
    if (status) foot.child(h_flex().w_full().min_w(0).gap(4).pb(4).child(status)
      .when(form.phase === "unconfirmed", row => row.child(ctx.button("rpc-ask-check", "Check again", () => controller.retryConfirmation(), { enabled: true }))));
    return foot.child(actions);
  }

  /** One honest line: not connected, sending, waiting to learn what happened, or the last refusal or confirmation prompt. */
  status(form, ctx, text) {
    const { t } = ctx;
    const { message, warn } = this.statusInfo(form, ctx);
    if (!message) return null;
    return text().id("rpc-ask-status").flex_1().min_w(0).whitespace_normal().text_color(warn ? ctx.palette.gold : t.muted)
      .accessibility_label(message).child(message);
  }
}
