// Image attachments of the ask_user form as plain data (LPT-2301, slice C): which images belong to which answer editor, how they
// are written in the draft and how they leave in `submit.response`. No drawing, no sockets (the transport is rpc-ask-image-transport.js).
//
// An image is kept by the extension (bridge v1, "Images": staged in memory, listed in the flow record as `flow.images`). The form
// holds only its id, in the editor it belongs to. The three editors of an answer are the custom answer, the question note and one
// note per option; the same names as the bridge's `customImages`, `noteImages` and `optionNoteImages`:
//
//   answer.images = { custom: [id], note: [id], options: { [optionValue]: [id] } }       (the form; ids in the order they were added)
//   draft:   answers.<questionId>.images = the same object, empty parts left out               (additive to draft v1; readers ignore it)
//   submit:  customImages / noteImages / optionNoteImages: [{ id, mimeType, staged: true }]   (the extension assembles the bytes)
//
// A target names an editor: { kind: "custom" | "question" | "option", questionId, value? } (`value` is the option's value), the
// same shape the form's text editors use.

export const IMAGE_LIMITS = {
  /** Images in one editor (the extension's own limit). */
  perEditor: 5,
  /** Decoded bytes of one image. */
  imageBytes: 8 * 1024 * 1024,
  /** Decoded bytes of all images of one answer. */
  answerBytes: 24 * 1024 * 1024,
  /** Base64 characters of one chunk of the `image` call: a multiple of 4 up to the bridge's 64 KiB. */
  chunk: 64 * 1024,
  /** Images the form keeps in all its editors. */
  perForm: 60,
};
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
/** Decoded size of an already checked base64 string, without allocating its bytes. */
export const decodedBytes = data => (data.length * 3) / 4 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);

export const blankImages = () => ({ custom: [], note: [], options: Object.create(null) });

/** Whether this is an editor that can hold images. */
export const isImageTarget = target => Boolean(target) && typeof target.questionId === "string" &&
  (target.kind === "custom" || target.kind === "question" || (target.kind === "option" && typeof target.value === "string"));

/** The list of ids of one editor (empty when there is none). */
export function idsOf(images, target) {
  if (!images || !isImageTarget(target)) return [];
  if (target.kind === "custom") return images.custom;
  if (target.kind === "question") return images.note;
  return images.options[target.value] ?? [];
}

/** Every image id of an answer, in editor order: custom answer, question note, then the options. */
export function allIds(images) {
  if (!images) return [];
  return [...images.custom, ...images.note, ...Object.values(images.options).flat()];
}

export const hasImages = images => allIds(images).length > 0;

const copyOf = images => (images ? { custom: [...images.custom], note: [...images.note], options: Object.assign(Object.create(null), images.options) } : blankImages());

/** Add an id to an editor. Returns the new `images` object, or null when it is not allowed (full, duplicate, not an editor). */
export function withImage(images, target, id) {
  if (!isImageTarget(target) || typeof id !== "string" || !id) return null;
  const next = copyOf(images);
  let list;
  if (target.kind === "custom") list = next.custom;
  else if (target.kind === "question") list = next.note;
  else list = next.options[target.value] = [...(next.options[target.value] ?? [])];
  if (list.length >= IMAGE_LIMITS.perEditor || allIds(next).includes(id)) return null;
  list.push(id);
  return next;
}

/** Remove an id from an editor. Returns the new object (null when nothing is left in any editor), or undefined when it was not there. */
export function withoutImage(images, target, id) {
  if (!images || !isImageTarget(target) || !idsOf(images, target).includes(id)) return undefined;
  const next = copyOf(images);
  if (target.kind === "custom") next.custom = next.custom.filter(item => item !== id);
  else if (target.kind === "question") next.note = next.note.filter(item => item !== id);
  else {
    const rest = next.options[target.value].filter(item => item !== id);
    if (rest.length) next.options[target.value] = rest; else delete next.options[target.value];
  }
  return hasImages(next) ? next : null;
}

/** The editor an id is in, or undefined. */
export function targetOfId(images, questionId, id) {
  if (!images) return undefined;
  if (images.custom.includes(id)) return { kind: "custom", questionId };
  if (images.note.includes(id)) return { kind: "question", questionId };
  const value = Object.keys(images.options).find(key => images.options[key].includes(id));
  return value === undefined ? undefined : { kind: "option", questionId, value };
}

// Draft ---------------------------------------------------------------------------------------------------------------------------

/** The part of the draft for one answer's images: empty lists are left out; undefined when there are none. */
export function draftImages(images) {
  if (!hasImages(images)) return undefined;
  const out = {};
  if (images.custom.length) out.custom = [...images.custom];
  if (images.note.length) out.note = [...images.note];
  const options = Object.fromEntries(Object.entries(images.options).filter(([, list]) => list.length).map(([value, list]) => [value, [...list]]));
  if (Object.keys(options).length) out.options = options;
  return out;
}

const validId = id => typeof id === "string" && id.length > 0 && id.length <= 64 && /^[A-Za-z0-9._-]+$/.test(id);
const cleanList = list => (Array.isArray(list) ? [...new Set(list.filter(validId))].slice(0, IMAGE_LIMITS.perEditor) : []);

/** Images of one answer from a draft value, for a question. Unknown option values and malformed ids are dropped. */
export function readImages(question, raw) {
  if (!raw || typeof raw !== "object") return null;
  const known = new Set(question.options.map(option => option.value));
  const images = blankImages();
  images.custom = cleanList(raw.custom);
  images.note = cleanList(raw.note);
  if (raw.options && typeof raw.options === "object") {
    for (const [value, list] of Object.entries(raw.options)) {
      const kept = known.has(value) ? cleanList(list) : [];
      if (kept.length) images.options[value] = kept;
    }
  }
  // An id may live in one editor only.
  const seen = new Set();
  const once = list => list.filter(id => !seen.has(id) && seen.add(id));
  images.custom = once(images.custom);
  images.note = once(images.note);
  for (const value of Object.keys(images.options)) {
    images.options[value] = once(images.options[value]);
    if (!images.options[value].length) delete images.options[value];
  }
  return hasImages(images) ? images : null;
}

// Response ----------------------------------------------------------------------------------------------------------------------

/**
 * The image fields of one answer in `submit.response`, from the staged list of the flow (`staged`: id -> info). An id the extension
 * does not hold (not staged, or lost) is listed in `missing` and left out: the form refuses to submit until it is removed.
 */
export function responseImages(images, staged) {
  const missing = [];
  const refs = ids => ids.flatMap(id => {
    const info = staged.get(id);
    if (!info) { missing.push(id); return []; }
    return [{ id, mimeType: info.mimeType, staged: true }];
  });
  const fields = {};
  const custom = refs(images?.custom ?? []);
  const note = refs(images?.note ?? []);
  if (custom.length) fields.customImages = custom;
  if (note.length) fields.noteImages = note;
  const options = Object.fromEntries(Object.entries(images?.options ?? {}).flatMap(([value, ids]) => {
    const list = refs(ids);
    return list.length ? [[value, list]] : [];
  }));
  if (Object.keys(options).length) fields.optionNoteImages = options;
  return { fields, missing };
}

/** Decoded size of an answer's images, from the staged list; the bridge refuses an answer over `answerBytes`. */
export function answerBytes(images, staged) {
  return allIds(images).reduce((sum, id) => sum + (staged.get(id)?.bytes ?? 0), 0);
}

/** The staged list of a flow as a map by id. */
export const stagedMap = flow => new Map((flow?.images ?? []).map(info => [info.id, info]));

/** A short size for a tile or a tooltip: "340 KB", "1.2 MB". */
export function sizeLabel(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
