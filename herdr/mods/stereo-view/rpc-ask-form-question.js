// The body of one question of the ask_user form (LPT-2298, slice Q), mockup variant F compact: the prompt with its note
// button, the note's preview, the context's first lines, the choice-mode row with the type toggle, the options (each with a
// note button and a one-line preview of its note), the "Write your own" row, and the in-form editor while a note or a custom
// answer is being written.
//
// The editor here is the form's own (a native Textarea made by the view and owned by the controller). Slice E moves answer
// text into the message composer; it replaces `editorBox` and nothing else, because the controller already keeps the text
// as one target of the form's draft.
import { div } from "gpui-kit";
import { Button, Textarea, h_flex, v_flex } from "gpui-base";
import { focusRing } from "./rpc-terminal-dock.js";
import { hasText, typeOf } from "./rpc-ask-form-model.js";

const SMALL_CONTROL = 24;
const PROMPT_ROW = 28; // the row of the prompt keeps the height of the note button
const PROMPT_TOP = 4;
const PEEK_LINES = 3;
const PEEK_INSET = { x: 8, y: 4 };
const NOTE_LINES = 2;
const CUSTOM_LINES = 3;
const CLEAR = "#00000000";

const EDITOR_CONTEXT = "StereoAskEditor";
const NEXT_CONTROL = "stereo_ask_editor_focus_next";
const PREVIOUS_CONTROL = "stereo_ask_editor_focus_previous";

// Match at the native Textarea's Input depth to override its indent bindings only in this field.
export const ASK_EDITOR_TAB_BINDINGS = [
  { keystroke: "tab", action: NEXT_CONTROL, context: `${EDITOR_CONTEXT} > Input` },
  { keystroke: "shift-tab", action: PREVIOUS_CONTROL, context: `${EDITOR_CONTEXT} > Input` },
];

/** The label of the type toggle (mockup `typeLabel`). */
export const typeLabel = (type, guard) => (type === "single" ? "Allow multiple" : guard === "type" ? "Confirm switch" : "Allow only one");

/** What a text button of the form was named when it opened an editor, so focus can go back to it. */
export function openerId(editor, question, qi) {
  if (!editor) return undefined;
  if (editor.kind === "comment") return `rpc-ask-comment-${editor.value}`;
  const prefix = qi >= 0 ? `rpc-ask-q${qi}` : "rpc-ask";
  if (editor.kind === "question") return `${prefix}-note`;
  if (editor.kind === "custom") return `${prefix}-option-${question?.options.length ?? 0}`;
  const index = question?.options.findIndex(option => option.value === editor.value) ?? -1;
  return index >= 0 ? `${prefix}-option-note-${index}` : undefined;
}

/** A note preview under a prompt or an option: "Note · text", at most two lines (mockup `.q-note`, `.opt-note`). */
function notePreview(ctx, note) {
  const { t, text } = ctx;
  return div().w_full().min_w(0).max_h(ctx.lineHeight * NOTE_LINES).overflow_hidden()
    .child(text().whitespace_normal().text_color(t.muted).child(`Note · ${note}`));
}

/**
 * One question of the compact form, in the parts the page layout (rpc-ask-page.js) reuses for every question: the prompt with
 * its note button and the note's preview, the context peek, the mode row and the options.
 * The parts act on the question on screen by default; a layout that shows several questions passes `opts` to scope each
 * control (`optionId`, `noteId`, `pick`, `keys`, `onNote`, `onOption`, `onOwn`, `onType`).
 */
export function questionBody(ctx, question) {
  const column = v_flex().w_full().min_w(0).child(promptRow(ctx, question));
  const peek = contextPeek(ctx, question);
  if (peek) column.child(peek);
  column.child(modeRow(ctx, question)).child(choiceList(ctx, question));
  return column;
}

/** The prompt with the question's note button, and under it a preview of the note (mockup `promptRow`). */
export function promptRow(ctx, question, opts = {}) {
  const { controller, form, t, text } = ctx;
  const note = form.answers[question.id]?.note ?? "";
  const onNote = opts.onNote ?? (() => controller.openEditor("question"));
  const noteButton = ctx.iconButton(opts.noteId ?? "rpc-ask-note", "ask-note", hasText(note) ? "Edit question note" : "Add question note",
    onNote, { dot: hasText(note), key: opts.keys?.() });
  const row = h_flex().w_full().min_w(0).min_h(PROMPT_ROW).items_start().gap(8).pt(PROMPT_TOP).mb(8)
    .child(text().flex_1().min_w(0).whitespace_normal().font_semibold().text_color(t.foreground).child(question.prompt))
    .child(noteButton);
  if (!hasText(note)) return row;
  // `.q-note` sits 4 px up into the row's margin and keeps 8 below.
  return v_flex().w_full().min_w(0).child(row).child(div().w_full().min_w(0).mt(-4).mb(8).child(notePreview(ctx, note)));
}

/** "Choose one" or "Choose any", with the type toggle at the other end (mockup `choice-mode-row`). */
export function modeRow(ctx, question, opts = {}) {
  const { controller, form, t, text } = ctx;
  const type = typeOf(form, question);
  const toggle = ctx.button(opts.typeId ?? "rpc-ask-type", typeLabel(type, form.guard), opts.onType ?? (() => controller.toggleType()),
    { quiet: true, height: SMALL_CONTROL, key: opts.keys?.() });
  return h_flex().w_full().min_h(SMALL_CONTROL).items_center().mb(2).px(4)
    .child(text().text_color(t.muted).child(type === "multi" ? "Choose any" : "Choose one"))
    .child(div().flex_1()).child(toggle);
}

/** The options of a question and the "Write your own" row after them. */
export function choiceList(ctx, question, opts = {}) {
  const { controller, form, t, text, palette } = ctx;
  const multi = typeOf(form, question) === "multi";
  const answer = form.answers[question.id];
  const selected = new Set(answer?.values ?? []);
  const optionId = opts.optionId ?? (index => `rpc-ask-option-${index}`);
  const noteId = opts.noteId ?? (index => `rpc-ask-option-note-${index}`);
  const pick = opts.pick ?? (index => controller.pick(index));
  const keys = opts.keys ?? ctx.keys;
  const list = v_flex().w_full().min_w(0).gap(2);
  question.options.forEach((option, index) => {
    const on = selected.has(option.value);
    const optionNote = answer?.optionNotes[option.value] ?? "";
    const label = v_flex().flex_1().min_w(0).child(text().whitespace_normal().text_color(t.foreground).child(option.label));
    // One line under the label, as the mockup's: "Recommended · one per tray" (the mark and the option's own description).
    if (option.recommended) label.child(text().whitespace_normal().text_color(palette.gold).child(option.description ? `Recommended · ${option.description}` : "Recommended"));
    else if (option.description) label.child(text().whitespace_normal().text_color(t.muted).child(option.description));
    if (hasText(optionNote)) label.child(notePreview(ctx, optionNote));
    list.child(choiceRow(ctx, { index, on, multi, label, id: optionId(index), name: option.label, pick, keys,
      action: ctx.iconButton(noteId(index), "ask-note", `${hasText(optionNote) ? "Edit" : "Add"} note for ${option.label}`,
        () => (opts.onOption ?? (() => controller.openEditor("option", index)))(index), { dot: hasText(optionNote), key: keys(index) }) }));
  });
  // "Write your own": the row after the options. With text it is the custom answer and its edit button.
  const own = answer?.customText ?? "";
  const hasOwn = hasText(own);
  const ownIndex = question.options.length;
  const writingOwn = form.editor?.kind === "custom" && form.editor.questionId === question.id;
  const ownName = hasOwn && !writingOwn ? "Your own answer" : "Write your own";
  const ownLabel = v_flex().flex_1().min_w(0).child(text().whitespace_normal().text_color(t.foreground).child(ownName));
  // The mockup points to the message box; until slice E, the answer is edited below the options.
  if (writingOwn) {
    ownLabel.child(text().whitespace_normal().text_color(t.muted).child("Writing below…"));
  } else if (hasOwn) {
    ownLabel.child(div().w_full().min_w(0).max_h(ctx.lineHeight * CUSTOM_LINES).overflow_hidden()
      .child(text().whitespace_normal().text_color(t.muted).child(own)));
  }
  return list.child(choiceRow(ctx, { index: ownIndex, on: Boolean(answer?.customSelected) && hasOwn, multi, label: ownLabel,
    id: optionId(ownIndex), name: ownName, pick, keys,
    action: hasOwn && !writingOwn ? ctx.iconButton(opts.ownEditId ?? "rpc-ask-own-edit", "ask-note", "Edit your own answer", opts.onOwn ?? (() => controller.openEditor("custom")), { key: keys(ownIndex) }) : undefined }));
}

/** One row of the choice list (mockup `.choice-wrap`): the mark and the label as a button, the note button beside it. */
function choiceRow(ctx, { index, on, multi, label, id, name, action, pick, keys }) {
  const { palette, t } = ctx;
  const mark = h_flex().size(13).flex_none().mt(3).rounded(multi ? 4 : 999).border_1()
    .border_color(on ? palette.accent : palette.icon).items_center().justify_center()
    .child(on ? (multi ? ctx.icon("check", palette.accent).size(11) : div().size(7).rounded_full().bg(palette.accent)) : div().size(7));
  const button = focusRing(ctx.track(Button.new(id).flex_1().min_w(0).p(0).justify_start().rounded(8).border_1().border_color(CLEAR)
    .cursor_pointer().tab_stop(true).hover(style => style.bg(CLEAR)), id), ctx.ring)
    .on_key_down(keys(index))
    .accessibility_label(`${name}${on ? ", selected" : ""}`)
    .on_click(() => pick(index))
    .child(h_flex().w_full().min_w(0).items_start().gap(8).px(6).py(5).child(mark).child(label));
  return h_flex().id(`${id}-row`).w_full().min_w(0).items_start().gap(2).rounded(8).border_1()
    .border_color(on ? palette.selectionBorder : CLEAR).bg(on ? palette.selection : CLEAR)
    .hover(style => style.bg(on ? palette.selection : t.hover))
    .child(button).when(Boolean(action), el => el.child(action));
}

/** The context's first lines, always visible (mockup `contextPeek`); opening it in full is slice C's. */
export function contextPeek(ctx, question) {
  const { t, text } = ctx;
  const lines = (question.context ?? "").split("\n").filter(item => item.trim()).slice(0, PEEK_LINES);
  if (!lines.length) return null;
  const head = h_flex().w_full().min_h(28).items_center().px(8).py(3)
    .child(text().font_semibold().text_color(t.foreground).child("Context"));
  // The divider under the header is inset by the box padding (F draws it inside the header's padding), not edge to edge.
  const divider = div().h(1).flex_none().mx(8).bg(ctx.palette.line);
  const content = div().w_full().min_w(0).max_h(ctx.lineHeight * PEEK_LINES).overflow_hidden()
    .child(text().whitespace_normal().text_color(t.muted).child(lines.join("\n")));
  // The mockup's `.peek` wrapper (padding 4px 8px) insets the bordered box, so the context text starts 17 px right of the prompt.
  const box = v_flex().id("rpc-ask-context").w_full().min_w(0).rounded(8).border_1().border_color(ctx.palette.line).overflow_hidden()
    .bg(t.background).accessibility_label("Question context")
    .child(head).child(divider).child(v_flex().w_full().min_w(0).px(8).pt(6).pb(8).child(content));
  return v_flex().w_full().min_w(0).mb(8).px(PEEK_INSET.x).py(PEEK_INSET.y).child(box);
}

const EDITOR_LABELS = { custom: "Your own answer", question: "Question note" };

/** The editor's name for what is being written (mockup `editorLabel`). */
export function editorLabel(form, question) {
  const { editor } = form;
  if (editor.kind === "comment") return editor.value === "submit" ? "Note with answers" : "Note if cancelled";
  if (editor.kind === "option") return `Note · ${question?.options.find(option => option.value === editor.value)?.label ?? ""}`;
  return EDITOR_LABELS[editor.kind];
}

function saveEditor(ctx, options = {}) {
  const { controller, form, flow } = ctx;
  const { editor } = form;
  const qi = flow.questions.findIndex(question => question.id === editor.questionId);
  controller.saveEditor(options);
  if (options.advance && ctx.page) ctx.focus(ctx.advanceFocus?.());
  else ctx.focus(options.advance ? "rpc-ask-next" : openerId(editor, flow.questions[qi], ctx.page ? qi : undefined));
}

/** The in-form editor (mockup `.editor`): its name, text and Save actions. Esc saves and closes. */
export function editorBox(ctx, question) {
  const { controller, form, t, palette, text, flow } = ctx;
  const { editor } = form;
  const target = question ?? flow.questions.find(item => item.id === editor.questionId);
  const field = div().id("rpc-ask-editor-field").w_full().min_w(0).rounded(6).border_1().border_color(palette.line).bg(t.background).px(8).py(4)
    .key_context(EDITOR_CONTEXT)
    .on_action(NEXT_CONTROL, () => {
      globalThis.window.focus_next();
      controller.wake();
    })
    .on_action(PREVIOUS_CONTROL, () => {
      globalThis.window.focus_prev();
      controller.wake();
    })
    .on_key_down((event, click) => {
      if (String(event.keystroke ?? event.key ?? "") !== "escape") return;
      click?.stop_propagation?.();
      saveEditor(ctx);
    });
  if (controller.textarea && controller.textareaFlow === form.flowId) {
    field.child(Textarea.new(controller.textarea).id("rpc-ask-editor").w_full().min_w(0));
  }
  return v_flex().id("rpc-ask-editor-box").w_full().min_w(0).mt(10).p(8).gap(6).rounded(8).border_1().border_color(palette.line).bg(t.background)
    .child(h_flex().w_full().min_h(SMALL_CONTROL).items_center()
      .child(text().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(editorLabel(form, target))))
    .child(field).child(editorActions(ctx));
}

function editorActions(ctx) {
  const actions = h_flex().w_full().min_w(0).items_center().gap(4).child(div().flex_1());
  const kind = ctx.form.editor.kind;
  if (kind === "custom") {
    return actions.child(ctx.button("rpc-ask-save", "Save draft", () => saveEditor(ctx)))
      .child(ctx.button("rpc-ask-save-next", "Save & continue", () => saveEditor(ctx, { advance: true }), { primary: true }));
  }
  return actions.child(ctx.button("rpc-ask-save", kind === "comment" ? "Save note" : "Save", () => saveEditor(ctx), { primary: true }));
}
