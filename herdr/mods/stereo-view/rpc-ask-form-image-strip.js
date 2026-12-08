// The drawing of image attachments in the ask_user form (LPT-2301, slice C): the chips of an editor (mockup `.editor .chip`, a 56 x 38
// thumbnail, the image's name and size, a remove button) and the smaller chips of Review (`.chip`, 40 x 28). What a chip shows is
// the tile the reader gives (FormImages.tiles): uploading with its progress, failed with Retry, loading, ready, or missing.
//
// Editor controls use fixed slots. Review keys use the staged image ids, so two attached images never share a focus handle.
import { div, image } from "gpui-kit";
import { Button, h_flex } from "gpui-base";
import { focusRing } from "./rpc-terminal-dock.js";
import { sizeLabel, IMAGE_LIMITS } from "./rpc-ask-images.js";

const CLEAR = "#00000000";
const SIZES = { editor: { w: 56, h: 38 }, review: { w: 40, h: 28 } };

/** Every focus id the image controls of one editor may use. */
export const askImageKeys = () => Array.from({ length: IMAGE_LIMITS.perEditor }, (_, slot) =>
  [`rpc-ask-image-open-${slot}`, `rpc-ask-image-remove-${slot}`, `rpc-ask-image-retry-${slot}`]).flat().concat(["rpc-ask-attach"]);

export const REVIEW_IMAGE_KEY = "rpc-ask-review-image-";
export const reviewImageKey = id => REVIEW_IMAGE_KEY + id;

const TYPE_NAMES = { "image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WebP", "image/gif": "GIF" };

/** The chip's name: "Image 2 · PNG · 340 KB" (the size when known). */
export function tileName(tile, number) {
  const parts = [`Image ${number}`];
  if (tile.mimeType) parts.push(TYPE_NAMES[tile.mimeType] ?? tile.mimeType);
  if (tile.bytes) parts.push(sizeLabel(tile.bytes));
  return parts.join(" · ");
}

/** The words that say what is wrong with a tile, or "" when it is fine. */
export function tileProblem(tile) {
  if (tile.state === "failed") return tile.error || "Could not be sent.";
  if (tile.state === "missing") return "Pi does not hold this image any more. Remove it and add it again.";
  return "";
}

/** The picture of a chip, or what stands in for it while it is not ready. */
function thumbnail(ctx, tile, size) {
  const { t, palette, text } = ctx;
  const frame = div().flex_none().w(size.w).h(size.h).rounded(3).overflow_hidden().bg(t.hover).items_center().justify_center().relative();
  if (tile.state === "ready" && tile.path) return frame.child(image(tile.path).size_full());
  const label = tile.state === "uploading" ? `${Math.round((tile.progress ?? 0) * 100)}%`
    : tile.state === "failed" || tile.state === "missing" ? "!" : "…";
  const warn = tile.state === "failed" || tile.state === "missing";
  return h_flex().flex_none().w(size.w).h(size.h).rounded(3).overflow_hidden().bg(t.hover).items_center().justify_center()
    .child(text().text_color(warn ? palette.danger : t.muted).child(label));
}

/**
 * One chip. `slot` picks the focus ids; `onPreview(tile)`, `onRemove(tile)` and `onRetry(tile)` act on the tile (a missing handler
 * leaves its control out). Review chips (`variant: "review"`) are smaller and have no remove or retry.
 */
export function imageChip(ctx, tile, number, slot, { variant = "editor", onPreview, onRemove, onRetry } = {}) {
  const { t, palette, text } = ctx;
  const size = SIZES[variant];
  const name = tileName(tile, number);
  const picture = thumbnail(ctx, tile, size);
  const chip = h_flex().min_w(0).max_w_full().items_center().gap(4).rounded(6).border_1().border_color(palette.line).bg(t.hover).pl(4)
    .accessibility_label(`${name}${tileProblem(tile) ? `, ${tileProblem(tile)}` : ""}`);
  const id = variant === "review" ? reviewImageKey(tile.id) : `rpc-ask-image-open-${slot}`;
  const canOpen = Boolean(onPreview) && tile.state === "ready";
  if (canOpen) {
    const button = Button.new(id).flex_none().p(0).rounded(3).border_1().border_color(CLEAR).cursor_pointer().tab_stop(true)
      .hover(el => el.border_color(t.muted));
    chip.child(focusRing(ctx.track(button, id), ctx.ring).on_key_down(ctx.keys())
      .accessibility_label(`Preview ${name}`).tooltip("Preview")
      .on_click(() => onPreview(tile, `Image ${number}`)).child(picture));
  } else chip.child(picture);
  chip.child(text().flex_1().min_w(0).whitespace_normal().text_color(tile.state === "failed" || tile.state === "missing" ? palette.danger : t.muted)
    .child(variant === "review" ? name : tileProblem(tile) ? `${name} · ${tile.state === "failed" ? "failed" : "missing"}` : name));
  if (onRetry && tile.state === "failed") {
    chip.child(ctx.button(`rpc-ask-image-retry-${slot}`, "Retry", () => onRetry(tile), { quiet: true, height: 24 }));
  }
  if (onRemove) chip.child(ctx.iconButton(`rpc-ask-image-remove-${slot}`, "ask-close", `Remove ${name}`, () => onRemove(tile), { width: 24 }));
  return chip;
}

/** The chips of one editor, wrapped; `null` when it holds none. */
export function imageStrip(ctx, tiles, handlers, variant = "editor") {
  if (!tiles.length) return null;
  const strip = h_flex().w_full().min_w(0).flex_wrap().gap(4).my(2);
  tiles.forEach((tile, slot) => strip.child(imageChip(ctx, tile, slot + 1, slot, { variant, ...handlers })));
  return strip;
}

/** "2 attached images", the words a preview of a note or an answer uses (mockup `attachedText`); "" for none. */
export const attachedText = count => (count ? `${count} attached image${count === 1 ? "" : "s"}` : "");

/** Open the full image of a ready tile; when it cannot be shown (its size is unknown) the form says so. */
export function previewTile(ctx, tile, title) {
  if (ctx.openImage?.(tile, title)) return;
  ctx.form.imageNotice = "This image cannot be previewed here.";
  ctx.wake?.();
}
