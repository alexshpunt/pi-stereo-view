// The body of one question of the ask_user form (LPT-2298, slice Q), mockup variant F compact: the prompt with its note
// button, the note's preview, the context's first lines, the choice-mode row with the type toggle, the options (each with a
// note button and a one-line preview of its note), the "Write your own" row, and the in-form editor while a note or a custom
// answer is being written.
//
// The editor here is the form's own (a native Textarea made by the view and owned by the controller). Slice E moves answer
// text into the message composer; it replaces `editorBox` and nothing else, because the controller already keeps the text
// as one target of the form's draft.
import { paintRole } from "./rpc-typography.js";
import { div } from "gpui-kit";
import { settings } from "herdr";
import { Button, Scrollbar, Textarea, TextView, h_flex, v_flex } from "gpui-base";
import { focusRing } from "./rpc-focus-ring.js";
import { hasText, typeOf } from "./rpc-ask-form-model.js";
import { isMarkdownContext, looksLikeFile, peekLines } from "./rpc-ask-context.js";
import { renderMarkdown } from "./reply-renderer.js";
import { isShown, toggleContext } from "./rpc-ask-context-window.js";
import { contextMinimumHeight, contextViewport } from "./rpc-ask-context-viewport.js";
import { allocatePeekHeights } from "./rpc-ask-peek-allocation.js";
import { attachedText, imageStrip, previewTile, tileName, tileProblem } from "./rpc-ask-form-image-strip.js";
import { widthButton, widthIconButton, widthLines, widthText } from "./rpc-ask-peek-width.js";
import { APP_SCROLLBAR_GUTTER } from "./scrollbar-gutter.js";

const SMALL_CONTROL = 24;
const PROMPT_ROW = 28; // the row of the prompt keeps the height of the note button
const PROMPT_TOP = 4;
const PEEK_LINES = 3;
export const PEEK_CONTEXT_GAP = 14;
const PEEK_INSET = { x: 8, y: 4 };
const NOTE_LINES = 2;
const CUSTOM_LINES = 3;
const CLEAR = "#00000000";
const questionMeasurements = new WeakMap();

const EDITOR_CONTEXT = "StereoAskEditor";
const NEXT_CONTROL = "stereo_ask_editor_focus_next";
const PREVIOUS_CONTROL = "stereo_ask_editor_focus_previous";
const ADVANCE_EDITOR = "stereo_ask_editor_advance";

// Match at the native Textarea's Input depth to override its indent bindings only in this field.
export const ASK_EDITOR_TAB_BINDINGS = [
  { keystroke: "tab", action: NEXT_CONTROL, context: `${EDITOR_CONTEXT} > Input` },
  { keystroke: "shift-tab", action: PREVIOUS_CONTROL, context: `${EDITOR_CONTEXT} > Input` },
];

/** Bind the composer's send keys at the field depth, where its native newline binding would otherwise win. */
export const askEditorSendBindings = bindings => bindings.map(({ keystroke }) => ({
  keystroke, action: ADVANCE_EDITOR, context: `${EDITOR_CONTEXT} > Input`,
}));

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

/** How many images an editor of a question holds, as "N attached images" text for a preview ("" for none). */
function attached(ctx, question, kind, value) {
  const images = ctx.form.answers[question.id]?.images;
  const count = !images ? 0 : kind === "custom" ? images.custom.length : kind === "question" ? images.note.length : (images.options[value]?.length ?? 0);
  return attachedText(count);
}

/** The line that says an editor holds images (mockup `.q-note` / `.opt-note`: the images are named, the pictures live in the editor). */
function attachedLine(ctx, words) {
  return words ? ctx.text().whitespace_normal().text_color(ctx.t.muted).child(words) : null;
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
  if (ctx.placement === "peek") {
    const column = v_flex().w_full().min_w(0).min_h(0).gap(PEEK_CONTEXT_GAP);
    const key = ctx.peekMeasureId(`${ctx.flow.flowId}\u0000${question.id}`);
    let measured = questionMeasurements.get(ctx.controller);
    if (!measured || measured.key !== key) {
      measured = { key };
      questionMeasurements.set(ctx.controller, measured);
    }
    const report = (part, size) => {
      const height = size.height / (settings().zoom || 1);
      if (measured[part] === height) return;
      measured[part] = height;
      ctx.controller.after(0, () => ctx.controller.wake());
      if (measured.rest !== undefined && measured.list !== undefined && measured.viewport !== undefined) {
        ctx.reportQuestionHeight?.(measured.rest - measured.viewport + measured.list);
      }
    };
    column.on_size_change(size => report("available", size));
    const context = contextPeek(ctx, question);
    const ready = measured.available !== undefined && measured.rest !== undefined && measured.viewport !== undefined
      && measured.list !== undefined && ctx.peekContextNatural !== undefined;
    const allocation = ready ? allocatePeekHeights({
      available: Math.max(0, measured.available - ctx.peekContextTopGap - (context ? PEEK_CONTEXT_GAP : 0)),
      contextNatural: ctx.peekContextNatural,
      contextMinimum: context ? contextMinimumHeight(ctx, question) + 20 : 0,
      fixed: Math.max(0, measured.rest - measured.viewport),
      optionsNatural: measured.list,
    }) : undefined;
    if (context) column.child(allocation ? context.min_h(0).h(allocation.context).flex_none() : context);
    const rest = v_flex().id(ctx.peekMeasureId("rpc-ask-question-rest")).w_full().min_w(0).min_h(0).flex_none()
      .child(paintRole(div().w_full().min_w(0).whitespace_normal().mb(8).flex_none(), ctx.typography.roles["composer.section"])
        .text_color(ctx.t.foreground).child(question.prompt));
    const list = div().id(ctx.peekMeasureId("rpc-ask-options-content")).w_full().min_w(0).on_size_change(size => report("list", size)).child(choiceList(ctx, question, { excludeOwn: true }));
    const viewportId = ctx.peekMeasureId("rpc-ask-options-scroll");
    const viewport = div().id(viewportId).w_full().min_w(0).min_h(0).flex_shrink(1).overflow_y_scroll()
      .track_scroll(ctx.peekOptionsScroll).on_size_change(size => report("viewport", size)).child(list);
    rest.child(v_flex().id("rpc-ask-options-frame").relative().w_full().min_w(0).min_h(0).flex_shrink(1)
      .when(Boolean(allocation), el => el.h(allocation.options).flex_none())
      .child(viewport.flex_1())
      .child(Scrollbar.vertical(viewportId).absolute().inset_0().viewport_from_layout().mode("hover")));
    const answer = ctx.form.answers[question.id];
    const writingOwn = ctx.form.editor?.kind === "custom" && ctx.form.editor.questionId === question.id;
    rest.child(div().w_full().mt(6).flex_none().child(peekOwnField(ctx, question, answer?.customText ?? "", writingOwn)));
    const note = answer?.note ?? "";
    rest.child(ctx.button("rpc-ask-note", hasText(note) ? "Edit note to the agent" : "+ Note to the agent",
      () => ctx.controller.openEditor("question"), { quiet: true }).flex_none());
    if (hasText(note)) rest.child(ctx.text().whitespace_normal().text_color(ctx.t.muted).child(note).flex_none());
    if (ctx.form.editor?.kind === "question" && ctx.form.editor.questionId === question.id) rest.child(editorBox(ctx, question).flex_none());
    rest.on_size_change(size => report("rest", size));
    column.child(rest);
    return column;
  }
  const column = v_flex().w_full().min_w(0).min_h(0).child(promptRow(ctx, question).flex_none());
  if (ctx.placement === "panel" && ctx.form.editor?.kind === "question" && ctx.form.editor.questionId === question.id) {
    column.child(editorBox(ctx, question));
  }
  const peek = contextPeek(ctx, question);
  if (peek) column.child(peek);
  column.child(modeRow(ctx, question).flex_none()).child(choiceList(ctx, question).flex_none());
  return column;
}

/** The prompt with the question's note button, and under it a preview of the note (mockup `promptRow`). */
export function promptRow(ctx, question, opts = {}) {
  const { controller, form, t } = ctx;
  const note = form.answers[question.id]?.note ?? "";
  const onNote = opts.onNote ?? (() => controller.openEditor("question"));
  const noteButton = ctx.iconButton(opts.noteId ?? "rpc-ask-note", "ask-note", hasText(note) ? "Edit question note" : "Add question note",
    onNote, { dot: hasText(note), key: opts.keys?.() });
  const row = h_flex().w_full().min_w(0).min_h(PROMPT_ROW).items_start().gap(8).pt(PROMPT_TOP).mb(8)
    .child(paintRole(div().flex_1().min_w(0).whitespace_normal(), ctx.typography.roles["composer.section"]).text_color(t.foreground).child(question.prompt))
    .child(noteButton);
  const pictures = attachedLine(ctx, attached(ctx, question, "question"));
  if (!hasText(note) && !pictures) return row;
  // `.q-note` sits 4 px up into the row's margin and keeps 8 below.
  return v_flex().w_full().min_w(0).child(row).child(div().w_full().min_w(0).mt(-4).mb(8)
    .when(hasText(note), el => el.child(notePreview(ctx, note))).when(Boolean(pictures), el => el.child(pictures)));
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
  const own = answer?.customText ?? "";
  const ownPictures = attached(ctx, question, "custom");
  const hasOwn = hasText(own) || Boolean(ownPictures);
  const writingOwn = form.editor?.kind === "custom" && form.editor.questionId === question.id;
  const ownSelected = hasOwn && (writingOwn || Boolean(answer?.customSelected));
  // Preview the draft as the only pick in single-choice mode. Keep the saved pick until commit so deleting the draft can restore it.
  const selected = new Set(!multi && ownSelected ? [] : answer?.values ?? []);
  const optionId = opts.optionId ?? (index => `rpc-ask-option-${index}`);
  const noteId = opts.noteId ?? (index => `rpc-ask-option-note-${index}`);
  const pick = opts.pick ?? (index => controller.pick(index));
  const keys = opts.keys ?? ctx.keys;
  const list = v_flex().w_full().min_w(0).gap(ctx.placement === "peek" ? 6 : 2);
  question.options.forEach((option, index) => {
    const on = selected.has(option.value);
    const optionNote = answer?.optionNotes[option.value] ?? "";
    const label = v_flex().flex_1().min_w(0).child(text().id(`${optionId(index)}-label`).whitespace_normal().text_color(t.foreground).child(option.label));
    // One line under the label, as the mockup's: "Recommended · one per tray" (the mark and the option's own description).
    if (option.recommended) label.child(text().id(`${optionId(index)}-description`).whitespace_normal().text_color(palette.gold).child(option.description ? `Recommended · ${option.description}` : "Recommended"));
    else if (option.description) label.child(text().id(`${optionId(index)}-description`).whitespace_normal().text_color(t.muted).child(option.description));
    const writing = writingLine(ctx, question, "option", option.value);
    if (writing) label.child(text().whitespace_normal().text_color(t.muted).child(writing));
    else if (hasText(optionNote)) label.child(notePreview(ctx, optionNote));
    const optionPictures = attachedLine(ctx, attached(ctx, question, "option", option.value));
    if (optionPictures) label.child(optionPictures);
    list.child(choiceRow(ctx, { index, on, multi, label, id: optionId(index), name: option.label, pick, keys,
      action: ctx.iconButton(noteId(index), "ask-note", `${hasText(optionNote) ? "Edit" : "Add"} note for ${option.label}`,
        () => (opts.onOption ?? (() => controller.openEditor("option", index)))(index), { dot: hasText(optionNote), key: keys(index) }) }));
    if ((ctx.placement === "panel" || ctx.placement === "peek") && form.editor?.kind === "option" && form.editor.questionId === question.id && form.editor.value === option.value) {
      list.child(editorBox(ctx, question));
    }
  });
  const ownIndex = question.options.length;
  if (ctx.placement === "peek") {
    if (!opts.excludeOwn) list.child(peekOwnField(ctx, question, own, writingOwn));
    return list;
  }
  const ownName = hasOwn ? "Your own answer" : "Write your own";
  const ownLabel = v_flex().flex_1().min_w(0).child(text().whitespace_normal().text_color(t.foreground).child(ownName));
  if (writingOwn) {
    const where = writingLine(ctx, question, "custom");
    if (where || !ctx.answers?.available()) ownLabel.child(text().whitespace_normal().text_color(t.muted).child(where ?? "Writing below…"));
  } else if (hasText(own)) {
    ownLabel.child(div().w_full().min_w(0).max_h(ctx.lineHeight * CUSTOM_LINES).overflow_hidden()
      .child(text().whitespace_normal().text_color(t.muted).child(own)));
  }
  if (ownPictures && !writingOwn) ownLabel.child(attachedLine(ctx, ownPictures));
  list.child(choiceRow(ctx, { index: ownIndex, on: ownSelected, multi, label: ownLabel,
    id: optionId(ownIndex), name: ownName, pick, keys,
    action: hasOwn && !writingOwn ? ctx.iconButton(opts.ownEditId ?? "rpc-ask-own-edit", "ask-note", "Edit your own answer", opts.onOwn ?? (() => controller.openEditor("custom")), { key: keys(ownIndex) }) : undefined }));
  if (ctx.placement === "panel" && writingOwn) list.child(editorBox(ctx, question));
  return list;
}

function peekOwnField(ctx, question, own, writing) {
  const { controller, form, palette, t } = ctx;
  const box = v_flex().id("rpc-ask-own-field").w_full().min_w(0).mt(6).rounded(8).border_1()
    .border_color(writing ? palette.accent : palette.line).bg(t.background).px(10).py(7);
  if (writing && controller.textarea && controller.textareaFlow === form.flowId) {
    box.key_context(EDITOR_CONTEXT)
      .on_action(NEXT_CONTROL, () => { globalThis.window.focus_next(); controller.wake(); })
      .on_action(PREVIOUS_CONTROL, () => { globalThis.window.focus_prev(); controller.wake(); })
      .on_action(ADVANCE_EDITOR, () => saveEditor(ctx, { advance: true }))
      .on_key_down((event, click) => {
        if (String(event.keystroke ?? event.key ?? "") !== "escape") return;
        click?.stop_propagation?.();
        saveEditor(ctx);
      })
      .child(Textarea.new(controller.textarea).id("rpc-ask-editor").w_full().min_w(0));
    const images = controller.images;
    const imageTarget = !controller.answerInComposer && images?.available ? controller.imageTarget(form) : undefined;
    if (imageTarget) {
      box.child(editorImages(ctx, question, imageTarget));
      box.child(ctx.iconButton("rpc-ask-attach", "ask-attach", "Attach the clipboard image", () => { void images.paste(imageTarget); }, { width: SMALL_CONTROL }));
    }
  } else {
    const id = `rpc-ask-option-${question.options.length}`;
    box.child(focusRing(ctx.track(Button.new(id).w_full().min_w(0).p(0).justify_start().tab_stop(true)
      .hover(style => style.bg(CLEAR)), id), ctx.ring)
      .accessibility_label("Write your own answer")
      .cursor_pointer().on_key_down(ctx.keys())
      .on_click(() => {
        controller.openEditor("custom");
        controller.after(0, () => controller.textarea?.focus());
      })
      .child(ctx.text().whitespace_normal().text_color(own ? t.foreground : t.muted).child(own || "Write your own answer…")));
    const pictures = attachedLine(ctx, attached(ctx, question, "custom"));
    if (pictures) box.child(pictures);
  }
  return box;
}

/** Natural-width probe of the inline context (LPT-3043); matches contextPeek's inline box and contextViewport. */
function contextWidthProbe(ctx, question) {
  const { t, controller } = ctx;
  const entry = controller.contexts?.entry(ctx.flow, question) ?? { text: question.context ?? "" };
  const markdown = isMarkdownContext(question);
  const mono = question.contextSource?.kind === "file" || looksLikeFile(entry.text);
  let content;
  if (markdown) {
    content = renderMarkdown(TextView, "rpc-ask-peek-width-context", entry.text, {
      theme: t, type: ctx.typography, markdownCategory: "chat", inlineCode: true, markdownParent: t.background,
    }, false).w_auto().flex_none();
  } else {
    content = widthLines(ctx.typography.roles[mono ? "code.block" : "composer.body"], entry.text);
  }
  return v_flex().flex_none().items_start().px(12).py(10).rounded(8)
    .child(h_flex().flex_none().items_start().pr(APP_SCROLLBAR_GUTTER).child(content));
}

/** Natural-width probe of one editor's image chips, matching editorImages/imageChip. */
function editorImagesWidthProbe(ctx, question, target) {
  const { controller, form } = ctx;
  const tiles = controller.images?.tiles(question, target) ?? [];
  const notice = form.imageNotice;
  if (!tiles.length && !notice) return null;
  const body = ctx.typography.roles["composer.body"];
  const column = v_flex().flex_none().items_start().gap(2);
  if (tiles.length) {
    const strip = h_flex().flex_none().items_center().gap(4);
    tiles.forEach((tile, slot) => {
      const name = tileName(tile, slot + 1);
      const shown = tileProblem(tile) ? `${name} · ${tile.state === "failed" ? "failed" : "missing"}` : name;
      const chip = h_flex().flex_none().items_center().gap(4).rounded(6).border_1().pl(4)
        .child(div().flex_none().w(56))
        .child(widthText(body, shown));
      if (tile.state === "failed") chip.child(widthButton(ctx, "Retry", { quiet: true }));
      chip.child(widthIconButton(ctx, SMALL_CONTROL));
      strip.child(chip);
    });
    column.child(strip);
  }
  if (notice) column.child(widthLines(body, notice));
  return column;
}

/** Natural-width probe of the in-form editor box (peek placement). */
function editorWidthProbe(ctx, question) {
  const { form, controller } = ctx;
  const { editor } = form;
  const target = question ?? ctx.flow.questions.find(item => item.id === editor.questionId);
  const box = v_flex().flex_none().items_start().p(8).gap(6).rounded(8).border_1();
  box.child(widthText(ctx.typography.roles["composer.section"], editorLabel(form, target)));
  box.child(div().flex_none().rounded(6).border_1().px(8).py(4));
  const imageTarget = !controller.answerInComposer && controller.images?.available ? controller.imageTarget(form) : undefined;
  if (imageTarget) {
    const images = editorImagesWidthProbe(ctx, target, imageTarget);
    if (images) box.child(images);
  }
  const actions = h_flex().flex_none().items_center().gap(4);
  if (imageTarget) actions.child(widthIconButton(ctx, SMALL_CONTROL));
  actions.child(div().flex_none());
  if (editor.kind === "custom") {
    actions.child(widthButton(ctx, "Save draft"));
    actions.child(widthButton(ctx, "Save & continue", { primary: true }));
  } else {
    actions.child(widthButton(ctx, editor.kind === "comment" ? "Save note" : "Save", { primary: true }));
  }
  box.child(actions);
  return box;
}

/** Natural-width probe of peekOwnField. */
function ownFieldWidthProbe(ctx, question, own, writing) {
  const { controller, form, palette, t } = ctx;
  const box = v_flex().flex_none().items_start().mt(6).rounded(8).border_1().border_color(writing ? palette.accent : palette.line)
    .bg(t.background).px(10).py(7);
  if (writing && controller.textarea && controller.textareaFlow === form.flowId) {
    const images = controller.images;
    const imageTarget = !controller.answerInComposer && images?.available ? controller.imageTarget(form) : undefined;
    if (imageTarget) {
      const strip = editorImagesWidthProbe(ctx, question, imageTarget);
      if (strip) box.child(strip);
      box.child(widthIconButton(ctx, SMALL_CONTROL));
    }
  } else {
    box.child(widthLines(ctx.typography.roles["composer.body"], own || "Write your own answer…"));
    const pictures = attached(ctx, question, "custom");
    if (pictures) box.child(widthText(ctx.typography.roles["composer.body"], pictures));
  }
  return box;
}

/** Natural-width probe of the peek question body (LPT-3043). No w_full or flex_1: content-sized. */
export function peekQuestionWidthProbe(ctx, question) {
  const { form } = ctx;
  const bodyRole = ctx.typography.roles["composer.body"];
  const sectionRole = ctx.typography.roles["composer.section"];
  const column = v_flex().flex_none().items_start().gap(PEEK_CONTEXT_GAP);
  if (peekLines(question.context ?? "", PEEK_LINES).length) column.child(contextWidthProbe(ctx, question));
  const rest = v_flex().flex_none().items_start();
  rest.child(widthLines(sectionRole, question.prompt).mb(8));
  const list = v_flex().flex_none().items_start().gap(6);
  const answer = form.answers[question.id];
  question.options.forEach(option => {
    const label = v_flex().flex_none().items_start();
    label.child(widthLines(bodyRole, option.label));
    if (option.recommended) label.child(widthLines(bodyRole, option.description ? `Recommended · ${option.description}` : "Recommended"));
    else if (option.description) label.child(widthLines(bodyRole, option.description));
    const writing = writingLine(ctx, question, "option", option.value);
    if (writing) label.child(widthLines(bodyRole, writing));
    else if (hasText(answer?.optionNotes?.[option.value])) label.child(widthLines(bodyRole, `Note · ${answer.optionNotes[option.value]}`));
    const optionPictures = attached(ctx, question, "option", option.value);
    if (optionPictures) label.child(widthLines(bodyRole, optionPictures));
    const inner = h_flex().flex_none().items_start().gap(8).px(10).py(9).border_1()
      .child(div().flex_none().w(13))
      .child(label);
    const row = h_flex().flex_none().items_start().gap(2).rounded(8).border_1()
      .child(inner)
      .child(div().flex_none().w(SMALL_CONTROL));
    list.child(row);
    if (form.editor?.kind === "option" && form.editor.questionId === question.id && form.editor.value === option.value) {
      list.child(editorWidthProbe(ctx, question));
    }
  });
  const own = answer?.customText ?? "";
  const writingOwn = form.editor?.kind === "custom" && form.editor.questionId === question.id;
  rest.child(list).child(ownFieldWidthProbe(ctx, question, own, writingOwn));
  const note = answer?.note ?? "";
  rest.child(widthButton(ctx, hasText(note) ? "Edit note to the agent" : "+ Note to the agent", { quiet: true }));
  if (hasText(note)) rest.child(widthLines(bodyRole, note));
  if (form.editor?.kind === "question" && form.editor.questionId === question.id) rest.child(editorWidthProbe(ctx, question));
  column.child(rest);
  return column;
}

/** One row of the choice list (mockup `.choice-wrap`): the mark and the label as a button, the note button beside it. */
function choiceRow(ctx, { index, on, multi, label, id, name, action, pick, keys }) {
  const { palette, t } = ctx;
  const mark = h_flex().id(`${id}-mark`).size(13).flex_none().when(ctx.placement !== "peek", el => el.mt(3)).rounded(multi ? 4 : 999).border_1()
    .border_color(on ? palette.accent : palette.icon).items_center().justify_center()
    .child(on ? (multi ? ctx.icon("check", palette.accent).size(11) : div().size(7).rounded_full().bg(palette.accent)) : div().size(7));
  const button = focusRing(ctx.track(Button.new(id).flex_1().min_w(0).p(0).justify_start().rounded(8).border_1().border_color(CLEAR)
    .cursor_pointer().tab_stop(true).hover(style => style.bg(CLEAR)), id), ctx.ring)
    .on_key_down(keys(index))
    .accessibility_label(`${name}${on ? ", selected" : ""}`)
    .on_click(() => pick(index))
    .child(h_flex().w_full().min_w(0).items_start().gap(8).px(ctx.placement === "peek" ? 10 : 6).py(ctx.placement === "peek" ? 9 : 5)
      .child(ctx.placement === "peek" ? h_flex().h(ctx.lineHeight).items_center().child(mark) : mark).child(label));
  return h_flex().id(`${id}-row`).w_full().min_w(0).items_start().gap(2).rounded(8).border_1()
    .border_color(on ? palette.selectionBorder : ctx.placement === "peek" ? palette.line : CLEAR).bg(on ? palette.selection : ctx.placement === "peek" ? t.background : CLEAR)
    .hover(style => style.bg(on ? palette.selection : t.hover))
    .when(ctx.placement === "peek", el => el.on_hover(hovered => ctx.setPeekOptionHover?.(hovered ? index : undefined)))
    .child(button).when(Boolean(action) && ctx.placement === "peek", el => el.child(div().w(SMALL_CONTROL).flex_none()
      .when(on || ctx.peekOptionHover === index, slot => slot.child(action))))
    .when(Boolean(action) && ctx.placement !== "peek", el => el.child(action));
}

/**
 * The context's first lines, always visible (mockup `contextPeek`, variant F's `.context.peek`): a header with the Open button and the
 * three lines under it. Open (and a click on the lines) toggles the context window of slice C (rpc-ask-context-window.js); the lines
 * are monospace for file context and for formatted text such as tables.
 */
export function contextPeek(ctx, question) {
  const { t, text, flow, windows } = ctx;
  const lines = peekLines(question.context ?? "", PEEK_LINES);
  if (!lines.length) return null;
  const qi = ctx.page ? flow.questions.indexOf(question) : -1;
  const id = (part) => qi < 0 ? `rpc-ask-context-${part}` : `rpc-ask-q${qi}-context-${part}`;
  const inline = ctx.placement === "peek";
  const open = inline ? true : Boolean(windows) && isShown(windows, flow.flowId, question.id);
  const toggle = () => {
    if (!ctx.active || !windows) return;
    if (inline) ctx.toggleInlineContext(question);
    else toggleContext(windows, flow, question, { opener: ctx.focusHandle?.(id("open")) });
    ctx.wake?.();
  };
  const source = question.contextSource;
  const head = h_flex().w_full().min_h(28).items_center().pl(8).pr(4).py(3).gap(6)
    .child(paintRole(div().flex_none(), ctx.typography.roles["composer.section"]).text_color(t.foreground).child("Context"));
  if (source) {
    head.child(paintRole(div().min_w(0).truncate(), ctx.typography.roles["code.inline"]).text_color(t.muted).child(source.name));
  }
  head.child(div().flex_1());
  if (windows && !inline) head.child(ctx.button(id("open"), open ? "Close" : "Open", toggle, { quiet: true, height: 22 }));
  // The divider under the header is inset by the box padding (F draws it inside the header's padding), not edge to edge.
  const divider = div().h(1).flex_none().mx(8).bg(ctx.palette.line);
  if (inline && open) {
    const reader = contextViewport(ctx, question, ctx.peekMeasureId(id("reader")), id("reader"));
    return v_flex().id("rpc-ask-context").w_full().min_w(0).min_h(contextMinimumHeight(ctx, question) + 20).flex_shrink(1)
      .rounded(8).overflow_hidden().bg(ctx.palette.form).px(12).py(10)
      .role("group").accessibility_label("Question context").child(reader);
  }
  const mono = source?.kind === "file" || looksLikeFile(question.context ?? "");
  const preview = isMarkdownContext(question)
    ? renderMarkdown(TextView, `${id("markdown")}-${question.id}`, question.context ?? "", {
      theme: t, type: ctx.typography, markdownCategory: "chat", inlineCode: true, markdownParent: t.background,
    }, false)
    : (mono ? paintRole(div(), ctx.typography.roles["code.block"]) : text().whitespace_normal())
      .text_color(t.muted).child(lines.join("\n"));
  const maxHeight = ctx.lineHeight * PEEK_LINES;
  const nativeClamp = isMarkdownContext(question) && "max_lines" in preview;
  const clampedPreview = nativeClamp ? preview.max_lines(PEEK_LINES) : preview;
  const content = div().relative().w_full().min_w(0).overflow_hidden()
    .when(!nativeClamp, el => el.max_h(maxHeight)).child(clampedPreview);
  if (!nativeClamp && isMarkdownContext(question) && ctx.paintOverflowFade) {
    content.child(ctx.paintOverflowFade(t.background, false, "y").absolute().top(maxHeight - 8).left_0().w_full().h(8));
  }
  // The lines are a click target too (mockup `.peek-body`): mouse only, the Open button is the keyboard's way in.
  const body = v_flex().id(id("body")).w_full().min_w(0).px(8).pt(6).pb(8).when(Boolean(windows) && ctx.active, el => el.cursor_pointer()
    .hover(style => style.bg(t.hover)).on_click(toggle)).child(content);
  // The mockup's `.peek` wrapper (padding 4px 8px) insets the bordered box, so the context text starts 17 px right of the prompt.
  const box = v_flex().id(qi < 0 ? "rpc-ask-context" : id("peek")).w_full().min_w(0).rounded(8).border_1().border_color(ctx.palette.line).overflow_hidden()
    .bg(t.background).role("group").accessibility_label("Question context")
    .child(head).child(divider).child(body);
  return v_flex().w_full().min_w(0).mb(8).px(PEEK_INSET.x).py(PEEK_INSET.y).child(box);
}

/**
 * While the message composer or the answer window holds the text of this option (its note, or the custom answer), the row says
 * so under its label, as the mockup's `optionLabel` does; null otherwise.
 */
function writingLine(ctx, question, kind, value) {
  const editor = ctx.form.editor;
  const where = ctx.answers?.available() ? ctx.answers.where() : null;
  if (!editor || !where || editor.kind !== kind || editor.questionId !== question.id) return null;
  if (kind === "option") {
    if (editor.value !== value) return null;
    // Keep the destination visible without adding a row to the narrow dock when the note moves into the window.
    return ctx.compact ? `Note in the ${where}…` : `Writing a note in the ${where}…`;
  }
  return `Writing in the ${where}…`;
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
  if (ctx.answers?.available() && ctx.placement !== "panel" && ctx.placement !== "peek") return null;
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
    .on_action(ADVANCE_EDITOR, () => saveEditor(ctx, { advance: true }))
    .on_key_down((event, click) => {
      if (String(event.keystroke ?? event.key ?? "") !== "escape") return;
      click?.stop_propagation?.();
      saveEditor(ctx);
    });
  if (controller.textarea && controller.textareaFlow === form.flowId && !ctx.answers?.windowOpen()) {
    field.child(Textarea.new(controller.textarea).id("rpc-ask-editor").w_full().min_w(0));
  }
  // Images of this editor (slice C): the composer draws its own chips while it owns the editor.
  const images = controller.images;
  const imageTarget = !controller.answerInComposer && images?.available ? controller.imageTarget(form) : undefined;
  if (ctx.placement === "panel" && editor.kind !== "comment") {
    const row = h_flex().w_full().min_w(0).items_start().gap(4).child(field.flex_1());
    if (ctx.answers?.available() && !ctx.answers.windowOpen()) {
      row.child(ctx.iconButton("rpc-ask-editor-expand", "ask-max", "Open answer in a window", () => ctx.answers.openInlineWindow(), { width: SMALL_CONTROL }));
    }
    if (imageTarget) row.child(ctx.iconButton("rpc-ask-attach", "ask-attach", "Attach the clipboard image", () => { void images.paste(imageTarget); }, { width: SMALL_CONTROL }));
    return v_flex().id("rpc-ask-editor-box").w_full().min_w(0).px(8).pb(6).gap(4).child(row)
      .when(ctx.answers?.windowOpen(), box => box.child(text().text_color(t.muted).child("Editing in the answer window…")))
      .when(Boolean(imageTarget), box => box.child(editorImages(ctx, target, imageTarget)))
      .when(Boolean(ctx.sendHint), box => box.child(text().text_color(t.muted).child(ctx.sendHint)))
      .when(!ctx.sendHint, box => box.child(ctx.button("rpc-ask-save-next", "Save & continue", () => saveEditor(ctx, { advance: true }), { primary: true })));
  }
  return v_flex().id("rpc-ask-editor-box").w_full().min_w(0).mt(10).p(8).gap(6).rounded(8).border_1().border_color(palette.line).bg(t.background)
    .child(h_flex().w_full().min_h(SMALL_CONTROL).items_center()
      .child(paintRole(div().flex_1().min_w(0).truncate(), ctx.typography.roles["composer.section"]).text_color(t.foreground).child(editorLabel(form, target)))
      .when(ctx.placement === "panel" && ctx.answers?.available() && !ctx.answers.windowOpen(), row => row.child(ctx.iconButton("rpc-ask-editor-expand", "ask-max", "Open answer in a window", () => ctx.answers.openInlineWindow(), { width: SMALL_CONTROL }))))
    .child(field).when(Boolean(imageTarget), box => box.child(editorImages(ctx, target, imageTarget))).child(editorActions(ctx, imageTarget));
}

function editorActions(ctx, imageTarget) {
  const actions = h_flex().w_full().min_w(0).items_center().gap(4);
  if (imageTarget) {
    actions.child(ctx.iconButton("rpc-ask-attach", "ask-attach", "Attach the clipboard image", () => { void ctx.controller.images.paste(imageTarget); }, { width: SMALL_CONTROL }));
  }
  actions.child(div().flex_1());
  const kind = ctx.form.editor.kind;
  if (kind === "custom") {
    return actions.child(ctx.button("rpc-ask-save", "Save draft", () => saveEditor(ctx)))
      .child(ctx.button("rpc-ask-save-next", "Save & continue", () => saveEditor(ctx, { advance: true }), { primary: true }));
  }
  return actions.child(ctx.button("rpc-ask-save", kind === "comment" ? "Save note" : "Save", () => saveEditor(ctx), { primary: true }));
}

/** The chips of one editor and, under them, the words of the last image refusal. */
function editorImages(ctx, question, target) {
  const { controller, form, palette, text } = ctx;
  const { images } = controller;
  const strip = imageStrip(ctx, images.tiles(question, target), {
    onPreview: (tile, title) => previewTile(ctx, tile, title),
    onRemove: tile => images.remove(target, tile.id),
    onRetry: tile => images.retry(tile.id),
  });
  const column = v_flex().w_full().min_w(0).gap(2);
  if (strip) column.child(strip);
  if (form.imageNotice) column.child(text().id("rpc-ask-image-notice").w_full().min_w(0).whitespace_normal().text_color(palette.gold).child(form.imageNotice));
  return column;
}
