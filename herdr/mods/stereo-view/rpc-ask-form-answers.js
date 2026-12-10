// What the reader has chosen in one ask_user form, as plain data (LPT-2298, slice Q), and the three shapes it converts to:
// the draft (the opaque value of the bridge's `draft` call), the `submit.response` of bridge v1 and the cancel comment.
// No drawing, no sockets: the controller (rpc-ask-form-model.js) mutates a form and calls these.
//
// The form (one per open flow):
//   step      index of the question on screen, or `questions.length` for Review
//   answers   per question id, created when the reader first touches it:
//               { values: [optionValue], customText, customSelected, note, optionNotes: { optionValue: text },
//                 images: null | { custom: [id], note: [id], options: { optionValue: [id] } } }   (ids of staged images, rpc-ask-images.js)
//   types     question id -> "single" | "multi", only where the reader changed the type the agent asked for
//   skipped   ids of explicitly skipped questions, in the order they were skipped (never answers; not "unanswered")
//   comments  { submit, cancel }: the two independent Review notes
//
// Draft v1 (frozen by slice S as { v, step, answers: { id: { values } } }) is extended additively here:
//   answers.<id>: values, customText, customSelected (true only), note, optionNotes, images (slice C: ids only, never bytes)
//   next to answers: types, skipped, comments { submit, cancel }
// A reader ignores what it does not know; empty fields are left out, so an untouched form is still `{ v, step, answers: {} }`.
//
// Everything typed here may be private: nothing in this file logs.

import { allIds, draftImages, readImages, responseImages, stagedMap } from "./rpc-ask-images.js";

export const DRAFT_VERSION = 1;
/** UTF-16 code units of one text (custom answer, note, comment): the extension's own limit (REMOTE_ASK_LIMITS.textLength). */
export const TEXT_LIMIT = 64 * 1024;

// Question ids and option values are strings from the request, independent of JavaScript's object keys.
export const blankAnswer = () => ({ values: [], customText: "", customSelected: false, note: "", optionNotes: Object.create(null), images: null });
export const blankComments = () => ({ submit: "", cancel: "" });

/** A text with something in it (the extension drops whitespace-only texts the same way). */
export const hasText = text => typeof text === "string" && text.trim().length > 0;
const clampText = text => (text.length > TEXT_LIMIT ? text.slice(0, TEXT_LIMIT) : text);

/** The step index of the review, after the last question. */
export const reviewStep = flow => flow.questions.length;

export const isSkipped = (form, question) => form.skipped.includes(question.id);

/** The type the form presents: the reader's change when there is one, else the one the agent asked for. */
export const typeOf = (form, question) => form.types[question.id] ?? question.type;

/** The custom answer holds something: text, or at least one image (the extension accepts an image-only custom answer). */
export const hasOwn = answer => Boolean(answer) && (hasText(answer.customText) || (answer.images?.custom.length ?? 0) > 0);

/** Has a committed answer: a chosen option, or a custom answer that is selected and holds text or an image. */
export function isAnswered(form, question) {
  const answer = form.answers[question.id];
  if (!answer || isSkipped(form, question)) return false;
  return answer.values.length > 0 || (answer.customSelected && hasOwn(answer));
}

/** Count of committed answers, the number that decides whether switching to one answer loses something. */
export const committedCount = (form, question) => {
  const answer = form.answers[question.id];
  return answer ? answer.values.length + (answer.customSelected && hasOwn(answer) ? 1 : 0) : 0;
};

export const optionNoteOf = (form, question, option) => form.answers[question.id]?.optionNotes[option.value] ?? "";

/** Anything the reader wrote or chose for this question besides a plain pick (notes, a custom text). */
export function hasNotes(answer) {
  return Boolean(answer) && (hasText(answer.note) || Object.values(answer.optionNotes).some(hasText) || allIds(answer.images).length > 0);
}

/** Typed work needs confirmation before cancellation; choices and images alone do not. */
export function hasTypedText(form) {
  return hasText(form.comments.submit) || hasText(form.comments.cancel)
    || Object.values(form.answers).some(answer => hasText(answer.customText) || hasText(answer.note)
      || Object.values(answer.optionNotes).some(hasText));
}

/** The reader has put something into the form that a cancellation would lose. */
export function isDirty(form) {
  return form.skipped.length > 0 || hasText(form.comments.submit) || hasText(form.comments.cancel)
    || Object.values(form.answers).some(answer => answer.values.length > 0 || hasOwn(answer) || hasNotes(answer));
}

/** Where Previous, Next and the question menu go: every question that is not skipped, then Review. */
export function stepsOf(flow, form) {
  const steps = [];
  flow.questions.forEach((question, index) => { if (!isSkipped(form, question)) steps.push(index); });
  steps.push(reviewStep(flow));
  return steps;
}

/** The next step after `from` (a question index) among the steps; Review when none is left. */
export function stepAfter(flow, form, from) {
  return stepsOf(flow, form).find(index => index > from) ?? reviewStep(flow);
}

// Draft ----------------------------------------------------------------------------------------------

/** The draft the form owns inside the flow's opaque draft value; fields that are empty are left out. */
export function draftOf(form) {
  const answers = Object.create(null);
  for (const [id, answer] of Object.entries(form.answers)) {
    const entry = {};
    if (answer.values.length) entry.values = [...answer.values];
    if (answer.customText) entry.customText = answer.customText;
    if (answer.customSelected) entry.customSelected = true;
    if (answer.note) entry.note = answer.note;
    const notes = Object.fromEntries(Object.entries(answer.optionNotes).filter(([, text]) => text));
    if (Object.keys(notes).length) entry.optionNotes = notes;
    const images = draftImages(answer.images);
    if (images) entry.images = images;
    if (Object.keys(entry).length) answers[id] = entry;
  }
  const draft = { v: DRAFT_VERSION, step: form.step, answers };
  if (Object.keys(form.types).length) draft.types = { ...form.types };
  if (form.skipped.length) draft.skipped = [...form.skipped];
  const comments = {};
  for (const action of ["submit", "cancel"]) if (form.comments[action]) comments[action] = form.comments[action];
  if (Object.keys(comments).length) draft.comments = comments;
  return draft;
}

const text = value => (typeof value === "string" ? clampText(value) : "");

/**
 * A draft that this flow can show again, or null: unknown questions and options are dropped, a single question keeps one
 * value, a skipped question keeps no answer, and a step that is not on screen becomes the next one that is.
 */
export function readDraft(flow, draft) {
  if (!draft || typeof draft !== "object" || draft.v !== DRAFT_VERSION) return null;
  const known = new Map(flow.questions.map(question => [question.id, question]));
  const types = Object.create(null);
  if (draft.types && typeof draft.types === "object") {
    for (const [id, type] of Object.entries(draft.types)) {
      const question = known.get(id);
      if (question && (type === "single" || type === "multi") && type !== question.type) types[id] = type;
    }
  }
  const skipped = Array.isArray(draft.skipped)
    ? [...new Set(draft.skipped.filter(id => typeof id === "string" && known.has(id)))] : [];
  const form = { step: 0, answers: Object.create(null), types, skipped, comments: blankComments() };
  for (const question of flow.questions) {
    const source = Object.hasOwn(draft.answers ?? {}, question.id) ? draft.answers[question.id] : undefined;
    if (!source || typeof source !== "object" || skipped.includes(question.id)) continue;
    const options = new Set(question.options.map(option => option.value));
    const values = Array.isArray(source.values) ? [...new Set(source.values.filter(value => typeof value === "string" && options.has(value)))] : [];
    const answer = blankAnswer();
    answer.values = typeOf(form, question) === "multi" ? values : values.slice(0, 1);
    answer.customText = text(source.customText);
    answer.images = readImages(question, source.images);
    answer.customSelected = source.customSelected === true && hasOwn(answer);
    // One answer: a chosen option and a selected custom text cannot both stand; the option wins.
    if (typeOf(form, question) === "single" && answer.values.length) answer.customSelected = false;
    answer.note = text(source.note);
    if (source.optionNotes && typeof source.optionNotes === "object") {
      for (const [value, note] of Object.entries(source.optionNotes)) if (options.has(value) && typeof note === "string" && note) answer.optionNotes[value] = clampText(note);
    }
    if (answer.values.length || answer.customText || answer.note || Object.keys(answer.optionNotes).length || answer.images) form.answers[question.id] = answer;
  }
  if (draft.comments && typeof draft.comments === "object") {
    form.comments = { submit: text(draft.comments.submit), cancel: text(draft.comments.cancel) };
  }
  const step = Number.isSafeInteger(draft.step) && draft.step >= 0 && draft.step <= reviewStep(flow) ? draft.step : 0;
  const steps = stepsOf(flow, form);
  form.step = steps.includes(step) ? step : (steps.find(index => index > step) ?? reviewStep(flow));
  return form;
}

// Response -------------------------------------------------------------------------------------------

/** The image fields of an answer's response: `customImages` only while the custom answer is the chosen one. */
function imageFields(flow, answer) {
  const { fields } = responseImages(answer.images, stagedMap(flow));
  if (!answer.customSelected) delete fields.customImages;
  return fields;
}

/**
 * The `submit.response` of bridge v1 for what is chosen now (pi-agent-ask `RemoteAskResponse`). Only questions with
 * something in them appear in `answers`; a question that is neither answered nor skipped is simply absent (unanswered).
 * `skipped` lists the explicitly skipped ids in question order (the extension restores that order itself). `types` names
 * the questions whose type the reader changed. `comment` is the submit note only: the cancel note belongs to cancel.
 */
export function responseOf(flow, form) {
  const answers = Object.create(null);
  const skipped = [];
  const types = Object.create(null);
  for (const question of flow.questions) {
    if (isSkipped(form, question)) { skipped.push(question.id); continue; }
    if (form.types[question.id] && form.types[question.id] !== question.type) types[question.id] = form.types[question.id];
    const answer = form.answers[question.id];
    if (!answer) continue;
    const entry = {};
    if (answer.values.length) entry.values = [...answer.values];
    if (answer.customSelected && hasText(answer.customText)) entry.customText = answer.customText;
    if (hasText(answer.note)) entry.note = answer.note;
    const notes = Object.fromEntries(Object.entries(answer.optionNotes).filter(([, note]) => hasText(note)));
    if (Object.keys(notes).length) entry.optionNotes = notes;
    Object.assign(entry, imageFields(flow, answer));
    if (Object.keys(entry).length) answers[question.id] = entry;
  }
  const response = { kind: "answer", answers };
  if (skipped.length) response.skipped = skipped;
  if (Object.keys(types).length) response.types = types;
  if (hasText(form.comments.submit)) response.comment = form.comments.submit;
  return response;
}

/** The comment that goes with a cancellation: the cancel note, never the submit note. */
export const cancelCommentOf = form => (hasText(form.comments.cancel) ? form.comments.cancel : undefined);
