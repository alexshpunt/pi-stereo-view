// The ask_user form of GUI v2 as an exclusive dock occupant (LPT-2297, walking skeleton). Reference: pierdr
// `mockups/ask-user-styles/` variant F "Mix" (round 5), compact size, blocking ask with one question.
//
// It draws what the AskFormController holds and sends the reader's actions to it; it knows nothing of sockets, drafts or
// operation ids. The dock host decides when it is shown and shrinks the terminals to a strip beside it.
//
// What this slice draws (form contract v1, pierdr docs/ask-user/ask-form-v1.md): the two-line header (form name and the dismiss
// button; the trail with the question name first and the counter with its arrows last), the context's first three lines, the
// choice list for a single or multiple question, Next, and the Review step with Cancel form and Submit answers. Left to the
// slices that own them, and not drawn here so that no control is dead: Skip, notes, change of type and the question menu (Q);
// the handle, the sheet and Maximize (W); the context's Open and images (C); the pending pill and the queue (B); the answer
// editor in the composer (E).
import { div } from "gpui-kit";
import { Button, ScrollHandle, h_flex, v_flex } from "gpui-base";
import { settings } from "herdr";
import { rpcRowSurface } from "./rpc-turn-colors.js";
import { focusRing } from "./rpc-terminal-dock.js";
import { isAnswered, reviewStep } from "./rpc-ask-form-model.js";
import { queueParts } from "./rpc-ask-queue.js";
import { AskFormUi, FEED_GAP, FEED_KEEP, keyHeight } from "./rpc-ask-form-ui.js";
import { SHEET_KIND, renderPage, sheetWindow } from "./rpc-ask-page.js";

export const ASK_FORM_ID = "ask";
// Mockup styles.css (`.ask`, `.mix-head`, `.ask-body`, `.ask-foot`, `.choice`, `.context.peek`); px there, DIP here.
const RADIUS = 12;
const CONTROL = 28;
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
const PROMPT_ROW = 28; // the row of the prompt keeps the height of the note button that slice Q adds to it
const PROMPT_TOP = 4;
const PEEK_LINES = 3;
const PEEK_INSET = { x: 8, y: 4 };
const LINE_RATIO = 1.43;
/** The mockup's foreground form never grows past this (`max-height: min(calc(100dvh - 200px), 650px)`). */
const MAX_HEIGHT = 650;
const MIN_HEIGHT = 140;
const STALE_OPACITY = 0.55;
/** The resize handle's strip along the form's top edge (mockup `.mix-handle`). */
const HANDLE_HEIGHT = 10;
const CLEAR = "#00000000";

/**
 * The form's soft palette: variant F's own tokens (mockup `styles.css`, Paper and Ink). The accent of the App theme is a
 * saturated blue that would turn the chosen row into a strong band, so the form takes the mint tint and the green primary
 * button from the mockup. `selectionBorder` is `color-mix(in srgb, accent 18%, line)`.
 */
export const ASK_PALETTES = {
  light: { selection: "#eaf3f0", selectionBorder: "#bdc4c4", accent: "#284e46", solid: "#36594f", solidHover: "#284e46", solidText: "#ffffff",
    gold: "#785516", danger: "#923e4a", icon: "#727278", line: "#dedee0", focus: "#546d9a" },
  dark: { selection: "#203632", selectionBorder: "#4c595f", accent: "#afdbcb", solid: "#b3daca", solidHover: "#c6e6d7", solidText: "#172720",
    gold: "#e5c884", danger: "#f0aab3", icon: "#a0a9b5", line: "#363d47", focus: "#9fb9e5" },
};

/** Paper or Ink palette by the lightness of the theme's page. */
export function askPalette(t) {
  const hex = /^#([0-9a-f]{6})/i.exec(t.background ?? "")?.[1];
  const channel = (at) => Number.parseInt(hex.slice(at, at + 2), 16);
  const lightness = hex ? (0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4)) / 255 : 1;
  return lightness < 0.5 ? ASK_PALETTES.dark : ASK_PALETTES.light;
}

const line = size => Math.round(size * LINE_RATIO);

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
  }

  /** "exclusive" in the dock (the terminals become a strip), "overlay" when maximized over the pane. */
  get priority() {
    const flow = this.controller.flow();
    return flow && this.ui.size(flow.flowId) === "max" ? "overlay" : "exclusive";
  }

  /** The form is in the dock or over the pane; in the sheet it lives in a window of the kit and the dock shows nothing. */
  visible() {
    const flow = this.controller.flow();
    return flow !== undefined && this.ui.size(flow.flowId) !== "sheet";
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
    // A step change redraws the body, and the control that had focus (Next, a Review row) may be gone: keyboard focus then stays
    // on the header's Next question arrow, which every step has, so Tab keeps walking from inside the form.
    const stepTo = change => { change(); base.focusHandle?.("rpc-ask-next")?.focus(); };
    const ctx = { ...base, palette, ring: { accent: palette.focus }, track, stepTo };
    const size = typography.uiSize;
    const text = (el = div()) => el.text_size(size).line_height(`${line(size)}px`);
    const stale = controller.stale;
    const active = controller.canAct(form);
    const cap = Number.isFinite(ctx.height) ? Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.floor(ctx.height))) : MAX_HEIGHT;
    // A height the reader dragged replaces the natural cap (mockup: `max-height: none`), within the pane and the dock's room.
    const sized = this.ui.heightFor(ctx.paneHeight, ctx.height);
    const onReview = form.step === reviewStep(flow);
    const question = onReview ? undefined : flow.questions[form.step];

    const keys = this.keyHandler(question, ctx, active);
    ctx.keys = keys;
    // `always`: a window-size control works while the form cannot act (disconnected, sending): it only changes the view.
    const iconButton = (id, name, label, onClick, width = CONTROL, always = false) => focusRing(
      track(Button.new(id).size(width).flex_none().p(0).rounded(6).items_center().justify_center().cursor_pointer().tab_stop(true)
        .hover(style => style.bg(t.hover)), id), ctx.ring)
      .on_key_down(keys())
      .accessibility_label(label)
      .tooltip(label)
      .on_click(() => { if (active || always) onClick(); })
      .child(ctx.icon(name, palette.icon).size(ICON));

    // Line 1: the form name and the dismiss button. Line 2: where you are (question first, counter and arrows last).
    const title = text().flex_1().min_w(0).truncate().text_color(t.foreground).child(flow.title ?? "Questions");
    // The pending pill, the queue list and, for queued forms, "Put questions aside" (LPT-2300).
    const queue = queueParts({ controller, ctx, text, flow, narrow: narrow(ctx), iconButton });
    const answered = flow.questions.filter(item => isAnswered(form, item)).length;
    const counter = onReview ? `${answered} of ${flow.questions.length} answered` : `${form.step + 1} of ${flow.questions.length}`;
    const trail = h_flex().w_full().min_w(0).min_h(TRAIL_HEIGHT).items_center().gap(6).pr(HEAD_PAD.right + 2)
      .child(text().flex_1().min_w(0).truncate().text_color(t.foreground).child(question ? question.label : "Review"))
      .child(h_flex().flex_none().items_center()
        .child(iconButton("rpc-ask-previous", "ask-up", "Previous question", () => controller.back(), SMALL_CONTROL))
        .child(text().flex_none().whitespace_nowrap().px(2).text_color(t.muted).child(counter))
        .child(iconButton("rpc-ask-next", "ask-down", "Next question", () => controller.next(), SMALL_CONTROL)));
    const titlePill = queue.pill("title");
    const trailPill = queue.pill("trail");
    const lineOne = h_flex().w_full().min_w(0).items_center().gap(6).child(title);
    if (titlePill) lineOne.child(titlePill);
    lineOne.child(iconButton("rpc-ask-sheet", "ask-sheet", "Open as a sheet", () => this.setSize("sheet"), CONTROL, true))
      .child(iconButton("rpc-ask-max", "ask-max", "Maximize", () => this.setSize("max"), CONTROL, true))
      .child(queue.dismiss());
    if (trailPill) trail.child(trailPill);
    const header = v_flex().id("rpc-ask-header").w_full().flex_none().min_w(0)
      .pl(narrow(ctx) ? NARROW_SIDE : HEAD_PAD.left).pr(HEAD_PAD.right).pt(HEAD_PAD.top).pb(HEAD_PAD.bottom)
      .child(lineOne).child(trail);

    const body = onReview ? this.review(flow, form, ctx, text) : this.question(question, form, ctx, text);
    const scroll = div().id("rpc-ask-body").w_full().min_w(0).min_h(0).flex_1().overflow_y_scroll()
      .child(v_flex().w_full().min_w(0).pl(narrow(ctx) ? NARROW_SIDE : BODY_PAD.x).pr(narrow(ctx) ? NARROW_SIDE : BODY_PAD.x).pt(BODY_PAD.top).pb(BODY_PAD.bottom).child(body));

    const root = v_flex().id("rpc-ask-form").relative().w_full().min_w(0).rounded(RADIUS).overflow_hidden().bg(rpcRowSurface(t))
      .accessibility_label(`${flow.title ?? "Questions"}, question form`)
      .when(stale, el => el.opacity(STALE_OPACITY))
      .when(sized === undefined, el => el.max_h(cap)).when(sized !== undefined, el => el.h(sized).flex_none())
      .child(header).child(queue.list() ?? div()).child(scroll).child(this.footer(form, onReview, ctx, text, active))
      .child(this.handle(ctx, sized));
    return this.trackForm(root, ctx);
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

  /**
   * Keyboard for every control of the form (the mockup's `formKey`): Escape cancels (asks again when something is chosen),
   * Up and Down move focus through the options, Left and Right go to the previous or next question, 1-9 pick that option
   * (on Review, 1 submits and 2 cancels, each with its second press). Enter and Space on a focused control press it.
   * Returns a factory: `keys(optionIndex)` is the handler of one control.
   */
  keyHandler(question, ctx, active) {
    const { controller } = this;
    const count = question?.options.length ?? 0;
    return optionIndex => (event, click) => {
      const stroke = String(event.keystroke ?? event.key ?? "");
      const handled = () => { click?.stop_propagation?.(); };
      // Restoring a page is a view operation, even when the form cannot act (disconnected or sending).
      if (stroke === "escape" && ctx.escape) { handled(); ctx.escape(); return; }
      if (!active) return;
      if (stroke === "escape") { handled(); controller.dismiss(); return; }
      if (stroke === "left") { handled(); ctx.stepTo(() => controller.back()); return; }
      if (stroke === "right") { handled(); ctx.stepTo(() => controller.next()); return; }
      if ((stroke === "up" || stroke === "down") && optionIndex !== undefined && !ctx.page) {
        handled();
        const to = (optionIndex + (stroke === "down" ? 1 : count - 1)) % count;
        ctx.focusHandle?.(`rpc-ask-option-${to}`)?.focus();
        return;
      }
      if (/^[1-9]$/.test(stroke)) {
        handled();
        const n = Number(stroke);
        if (question) { if (n <= count) controller.pick(n - 1); }
        else if (n === 1) controller.review("submit");
        else if (n === 2) controller.review("cancel");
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
    const size = typography.uiSize;
    const text = (el = div()) => el.text_size(size).line_height(`${line(size)}px`);
    const flow = controller.flow();
    const form = controller.form();
    const active = controller.canAct(form);
    const onReview = form.step === reviewStep(flow);
    const question = onReview ? undefined : flow.questions[form.step];
    ctx.keys = this.keyHandler(question, ctx, active);
    return { ctx, text, flow, form, active, onReview, question };
  }

  /** One question of the compact form: prompt, context peek, the choice mode and the options. The parts are shared with the page layout (rpc-ask-page.js). */
  question(question, form, ctx, text) {
    const column = v_flex().w_full().min_w(0).child(this.prompt(question, ctx, text));
    const peek = this.peek(question, ctx, text);
    if (peek) column.child(peek);
    return column.child(this.modeRow(question, ctx, text)).child(this.choices(question, form, ctx, text));
  }

  /** The prompt, in the row that keeps the height of the note button slice Q adds to it. */
  prompt(question, ctx, text) {
    return h_flex().w_full().min_w(0).min_h(PROMPT_ROW).items_start().pt(PROMPT_TOP).mb(8)
      .child(text().flex_1().min_w(0).whitespace_normal().font_semibold().text_color(ctx.t.foreground).child(question.prompt));
  }

  /** The prompt in a section of the page layout: the question's number (marked while it is the current question) and the prompt. */
  pagePrompt(question, index, current, ctx, text) {
    const { t, palette } = ctx;
    return h_flex().w_full().min_w(0).items_start().gap(8).mb(8)
      .child(text().flex_none().min_w(16).pt(PROMPT_TOP).text_color(current ? palette.accent : t.muted).when(current, el => el.font_semibold()).child(String(index + 1)))
      .child(text().flex_1().min_w(0).pt(PROMPT_TOP).whitespace_normal().font_semibold().text_color(t.foreground).child(question.prompt));
  }

  /** "Choose one" or "Choose any". */
  modeRow(question, ctx, text) {
    return h_flex().w_full().min_h(SMALL_CONTROL).items_center().mb(2).px(4)
      .child(text().text_color(ctx.t.muted).child(question.type === "multi" ? "Choose any" : "Choose one"));
  }

  /**
   * The options of a question. `optionId(index)` names each control and `pick(index)` presses it: the compact form shows one
   * question and uses the defaults; the page layout shows every question and scopes both to the question.
   */
  choices(question, form, ctx, text, { optionId = index => `rpc-ask-option-${index}`, pick = index => this.controller.pick(index), keys = ctx.keys } = {}) {
    const { t } = ctx;
    const multi = question.type === "multi";
    const selected = new Set(form.answers[question.id]?.values ?? []);
    const list = v_flex().w_full().min_w(0).gap(2);
    question.options.forEach((option, index) => {
      const on = selected.has(option.value);
      // A ring and, when chosen, a filled inner dot (a check mark for "any") in the form's green; centered by a flex box.
      const palette = ctx.palette;
      const mark = h_flex().size(13).flex_none().mt(3).rounded(multi ? 4 : 999).border_1()
        .border_color(on ? palette.accent : palette.icon).items_center().justify_center()
        .child(on ? (multi ? ctx.icon("check", palette.accent).size(11) : div().size(7).rounded_full().bg(palette.accent)) : div().size(7));
      const label = v_flex().flex_1().min_w(0).child(text().whitespace_normal().text_color(t.foreground).child(option.label));
      // One line under the label, as the mockup's: "Recommended · one per tray" (the mark and the option's own description).
      if (option.recommended) label.child(text().whitespace_normal().text_color(palette.gold).child(option.description ? `Recommended · ${option.description}` : "Recommended"));
      else if (option.description) label.child(text().whitespace_normal().text_color(t.muted).child(option.description));
      const id = optionId(index);
      list.child(focusRing(ctx.track(Button.new(id).w_full().p(0).justify_start().rounded(8).border_1()
        .border_color(on ? palette.selectionBorder : CLEAR).bg(on ? palette.selection : CLEAR).cursor_pointer().tab_stop(true)
        .hover(style => style.bg(on ? palette.selection : t.hover)), id), ctx.ring)
        .on_key_down(keys(index))
        .accessibility_label(`${option.label}${on ? ", selected" : ""}`)
        .on_click(() => pick(index))
        .child(h_flex().w_full().min_w(0).items_start().gap(8).px(6).py(5).child(mark).child(label)));
    });
    return list;
  }

  /** The context's first lines, always visible (mockup `contextPeek`); opening it in full is slice C's. */
  peek(question, ctx, text, { flush = false } = {}) {
    const { t } = ctx;
    const lines = (question.context ?? "").split("\n").filter(item => item.trim()).slice(0, PEEK_LINES);
    if (!lines.length) return null;
    const lineHeight = line(ctx.typography.uiSize);
    const head = h_flex().w_full().min_h(28).items_center().px(8).py(3)
      .child(text().font_semibold().text_color(t.foreground).child("Context"));
    // The divider under the header is inset by the box padding (F draws it inside the header's padding), not edge to edge.
    const divider = div().h(1).flex_none().mx(8).bg(ctx.palette.line);
    const content = div().w_full().min_w(0).max_h(lineHeight * PEEK_LINES).overflow_hidden()
      .child(text().whitespace_normal().text_color(t.muted).child(lines.join("\n")));
    // The mockup's `.peek` wrapper (padding 4px 8px) insets the bordered box, so the context text starts 17 px right of the prompt.
    const box = v_flex().id("rpc-ask-context").w_full().min_w(0).rounded(8).border_1().border_color(ctx.palette.line).overflow_hidden()
      .bg(t.background).accessibility_label("Question context")
      .child(head).child(divider).child(v_flex().w_full().min_w(0).px(8).pt(6).pb(8).child(content));
    return v_flex().w_full().min_w(0).mb(flush ? 0 : 8).px(PEEK_INSET.x).py(PEEK_INSET.y).child(box);
  }

  review(flow, form, ctx, text) {
    const { controller } = this;
    const { t } = ctx;
    const list = v_flex().w_full().min_w(0).gap(8);
    flow.questions.forEach((question, index) => {
      const values = form.answers[question.id]?.values ?? [];
      const chosen = values.map(value => question.options.find(option => option.value === value)?.label ?? value);
      const state = values.length ? "Answered" : "Unanswered";
      const editId = `rpc-ask-edit-${index}`;
      const heading = focusRing(ctx.track(Button.new(editId).p(0).px(4).min_h(SMALL_CONTROL).rounded(6).justify_start()
        .cursor_pointer().tab_stop(true).hover(style => style.bg(t.hover)), editId), ctx.ring)
        .on_key_down(ctx.keys())
        .accessibility_label(`${question.label}, ${state}, edit`)
        .on_click(() => ctx.stepTo(() => controller.go(index)))
        .child(h_flex().items_center().gap(4)
          .child(text().font_semibold().text_color(t.foreground).child(question.label))
          .child(text().text_color(t.muted).child(`· ${state}`)));
      const item = v_flex().w_full().min_w(0).border_l_2().border_color(ctx.palette.line).pl(8).child(heading)
        .child(text().whitespace_normal().text_color(t.muted).child(question.prompt));
      for (const label of chosen) item.child(text().whitespace_normal().text_color(t.foreground).child(`↳ ${label}`));
      if (!chosen.length) item.child(text().text_color(t.muted).child("↳ Unanswered"));
      list.child(item);
    });
    return list;
  }

  /** `lead` is a line at the start of the question footer (the page layouts: "2 of 3 answered"). */
  footer(form, onReview, ctx, text, active, { lead } = {}) {
    const { controller } = this;
    const { t } = ctx;
    const button = (id, label, onClick, { primary = false, danger = false, enabled = active } = {}) => {
      const { palette } = ctx;
      let el = ctx.track(Button.new(id).h(CONTROL).flex_none().px(8).rounded(6).items_center().justify_center().tab_stop(true), id);
      if (enabled) el = el.cursor_pointer().hover(style => style.bg(primary ? palette.solidHover : t.hover));
      el = focusRing(el, ctx.ring).on_key_down(ctx.keys()).accessibility_label(enabled ? label : `${label}, unavailable`)
        .on_click(() => { if (enabled) onClick(); });
      // The primary action is F's green: dark green with white text in Paper, mint with dark text in Ink.
      if (primary) el = el.bg(enabled ? palette.solid : t.hover);
      const color = primary ? (enabled ? palette.solidText : t.dim ?? t.muted) : danger ? palette.danger : t.muted;
      return el.child(text().whitespace_nowrap().text_color(color).when(primary, node => node.font_semibold()).child(label));
    };
    const actions = h_flex().w_full().min_w(0).items_center().gap(4);
    if (onReview) {
      const cancel = form.guard === "review:cancel" ? "Confirm cancel" : "Cancel form";
      const submit = form.guard === "review:submit" ? "Confirm submit" : "Submit answers";
      actions.child(button("rpc-ask-cancel", cancel, () => controller.review("cancel"), { danger: true }))
        .child(div().flex_1())
        .child(button("rpc-ask-submit", submit, () => controller.review("submit"), { primary: true, enabled: controller.canSubmit(form) }));
    } else {
      if (lead) actions.child(text().flex_none().px(4).text_color(t.muted).child(lead));
      actions.child(div().flex_1()).child(button("rpc-ask-continue", "Next", () => ctx.stepTo(() => controller.next()), { primary: true }));
    }
    const status = this.status(form, ctx, text);
    const foot = v_flex().id("rpc-ask-footer").w_full().flex_none().min_w(0)
      .pl(narrow(ctx) ? NARROW_SIDE : FOOT_PAD.left).pr(FOOT_PAD.right).pt(FOOT_PAD.top).pb(FOOT_PAD.bottom);
    if (status) foot.child(h_flex().w_full().min_w(0).pb(4).child(status));
    return foot.child(actions);
  }

  /** One honest line: not connected, sending, waiting to learn what happened, or the last refusal or confirmation prompt. */
  status(form, ctx, text) {
    const { t } = ctx;
    const { controller } = this;
    let message = "";
    let warn = false;
    if (controller.stale) { message = "Disconnected from Pi. Your answers are kept; reconnecting…"; warn = true; }
    else if (form.phase === "sending") message = "Sending your answer…";
    else if (form.phase === "checking") { message = "Checking whether Pi received your answer…"; warn = true; }
    else if (form.notice) { message = form.notice; warn = Boolean(form.guard); }
    else if (controller.queue.notice) { message = controller.queue.notice; warn = true; }
    if (!message) return null;
    return text().id("rpc-ask-status").flex_1().min_w(0).whitespace_normal().text_color(warn ? ctx.palette.gold : t.muted)
      .accessibility_label(message).child(message);
  }
}
