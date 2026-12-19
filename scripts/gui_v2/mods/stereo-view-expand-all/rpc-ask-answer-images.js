// The image interface of the answer editor (LPT-2302, slice E) over the form's images (LPT-2301, slice C: `FormImages`,
// rpc-ask-form-images.js). The answer bridge (rpc-ask-answer.js) asks four things; this adapter answers them from `FormImages`, so the
// composer's Ctrl+V and its image chips and the form's own image strip are one set of images in the form's draft:
//
//   allowed(target)                 may this editor hold images (a review note cannot)
//   list(flow, form, target)        the chips to draw: [{ id, mime, bytes, name? }], ready images only
//   attach(target)                  paste the clipboard image into the editor: { ok, message? }
//   remove(target, id)              take one off
//
// Targets here are the editor's (`custom`, `question-note`, `option-note`, with `optionValue`); FormImages names its own
// (`custom`, `question`, `option`, with `value`). Nothing here reads or logs image bytes.

/** The editor's target in FormImages' words, or null for an editor that holds no images. */
export function imageTargetOf(target) {
  if (!target || typeof target.questionId !== "string") return null;
  if (target.kind === "custom") return { kind: "custom", questionId: target.questionId };
  if (target.kind === "question-note") return { kind: "question", questionId: target.questionId };
  if (target.kind === "option-note" && typeof target.optionValue === "string") return { kind: "option", questionId: target.questionId, value: target.optionValue };
  return null;
}

/** @param {() => import("./rpc-ask-form-images.js").FormImages | undefined} formImages the controller's images (may not exist yet) */
export function answerImagesOf(formImages) {
  const tiles = (flow, target) => {
    const images = formImages();
    const mapped = imageTargetOf(target);
    const question = mapped && flow?.questions.find(item => item.id === mapped.questionId);
    return images && question ? images.tiles(question, mapped) : [];
  };
  return {
    allowed: target => Boolean(formImages()?.available) && imageTargetOf(target) !== null,
    // Only the native renderer sees the staged preview paths; the editor's draft snapshots carry references.
    tiles,
    list(flow, _form, target) {
      return tiles(flow, target)
        .filter(tile => typeof tile.mimeType === "string" && Number.isInteger(tile.bytes))
        .map((tile, index) => ({ id: tile.id, mime: tile.mimeType, bytes: tile.bytes, name: tile.name ?? `image ${index + 1}` }));
    },
    async attach(target) {
      const mapped = imageTargetOf(target);
      const images = formImages();
      if (!mapped || !images) return { ok: false, message: "Images are not available for this answer." };
      const result = await images.paste(mapped);
      return result.ok ? { ok: true } : { ok: false, message: result.message };
    },
    async remove(target, id) {
      const mapped = imageTargetOf(target);
      const images = formImages();
      return { ok: Boolean(mapped && images?.remove(mapped, id)) };
    },
  };
}
