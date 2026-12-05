import { div, image, svg } from "gpui-kit";
import { Button, v_flex } from "gpui-base";
import { closeOverlay, openOverlay, settings, theme } from "herdr";
import { fitImage, imageCloseColors } from "./presentation.js";

const VIEWPORT_FRACTION = 0.85;
const INSET = 6;
const ACTION_HEIGHT = 24;
const CLOSE_GAP = 4;
const CLOSE_RING_BACKING = 2;
const ICON_SIZE = 16;
const RADIUS = 8;
// The App dialog contributes a 35% scrim; this adds 25% of what remains.
const EXTRA_SCRIM = "#00000040";
const IMAGE_PATH = /^data\/stereo-view\/images\/[a-zA-Z0-9_-]+\/[a-f0-9]{64}\.[a-z0-9]+$/;

/** Launch the real workspace overlay. The App handles Escape; the full-size scrim handles clicks. */
export function openToolImage(bitmap, path) {
  if (!IMAGE_PATH.test(path ?? "")) return;
  const { width, height } = window.viewport_size();
  const zoom = settings().zoom || 1;
  const maxWidth = width / zoom * VIEWPORT_FRACTION - 2 * INSET;
  const maxHeight = height / zoom * VIEWPORT_FRACTION - 2 * INSET;
  const fit = fitImage(bitmap, maxWidth, maxHeight);
  if (!fit) return;
  return openOverlay({ mod: "stereo-view", kind: "dialog", frame: "none",
    width: 1, height: 1,
    props: { toolImageDialog: { path, ...fit } },
  });
}

export function paintToolImageDialog({ overlay, toolImageDialog: { path, w: imageWidth, h: imageHeight } }, closeFocus) {
  const hasImage = IMAGE_PATH.test(path) && [imageWidth, imageHeight].every(n => Number.isSafeInteger(n) && n > 0);
  const w = hasImage ? imageWidth : ACTION_HEIGHT;
  const h = hasImage ? imageHeight : ACTION_HEIGHT;
  const t = theme();
  const colors = imageCloseColors(t);
  const root = v_flex().size_full().relative().items_center().justify_center()
    .child(div().absolute().inset_0().bg(EXTRA_SCRIM).on_click(() => closeOverlay(overlay)));
  const body = v_flex().relative().w(Math.max(w, ACTION_HEIGHT) + 2 * INSET)
    .h(Math.max(h, ACTION_HEIGHT) + 2 * INSET).overflow_hidden()
    .items_center().justify_center().p(INSET).bg(t.surface).rounded(RADIUS)
    .role("dialog").accessibility_label("Tool result image");
  if (hasImage) {
    body.child(div().flex_none().w(w).h(h).max_w_full().rounded(RADIUS - INSET).overflow_hidden().role("image")
      .accessibility_label("Tool result image").child(image(path).size_full()));
  }
  const frame = div().relative().flex_none().child(body);
  const close = Button.new("stereo-tool-image-close").absolute().top(-ACTION_HEIGHT - CLOSE_GAP).right_0()
    .size(ACTION_HEIGHT).rounded(RADIUS).bg(colors.plate).text_color(colors.ink).cursor_pointer()
    .hover(el => el.bg(colors.hover).text_color(colors.hoverInk))
    .when(!!closeFocus, el => el.track_focus(closeFocus).tab_stop(true))
    .accessibility_label("Close image").child(svg("mods/stereo-view/icons/rpc-close.svg").size(ICON_SIZE))
    .on_click(() => closeOverlay(overlay));
  const ring = el => el.border_2().border_color(colors.focus);
  if (typeof close.focus_visible === "function") close.focus_visible(ring);
  else close.focus(ring);
  // The scrim can cover bright image pixels as well as a dark page.
  // Reserve two pixels of known colour outside the ring without changing
  // the Close hitbox or overlapping the bitmap.
  frame.child(div().absolute()
    .top(-ACTION_HEIGHT - CLOSE_GAP - CLOSE_RING_BACKING).right(-CLOSE_RING_BACKING)
    .size(ACTION_HEIGHT + 2 * CLOSE_RING_BACKING).rounded(RADIUS + CLOSE_RING_BACKING).bg(colors.plate));
  frame.child(close);
  return root.child(frame);
}
