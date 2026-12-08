import { div, image, svg } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { closeOverlay, openOverlay, settings, theme } from "herdr";
import { fitImage, imageCloseColors } from "./presentation.js";
import { guiTypography } from "../rpc-typography.js";

const VIEWPORT_FRACTION = 0.85;
const INSET = 6;
const ACTION_HEIGHT = 24;
const CLOSE_GAP = 4;
const CLOSE_RING_BACKING = 2;
const ICON_SIZE = 16;
const RADIUS = 8;
// The App dialog contributes a 35% scrim; this adds 25% of what remains.
const EXTRA_SCRIM = "#00000040";
const ASK_WIDTH = 520;
const ASK_GUTTER = 24;
const ASK_BODY_INSET = 12;
const ASK_HEADER = 40;
const ASK_BODY_TOP = 8;
const ASK_MAX_HEIGHT = 0.6;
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

/** Match the ask preview's fixed-width panel and 60%-of-viewport image cap. */
export function openAskImage(bitmap, path, title) {
  if (!IMAGE_PATH.test(path ?? "")) return;
  const { width, height } = window.viewport_size();
  const zoom = settings().zoom || 1;
  const panelWidth = Math.min(ASK_WIDTH, Math.floor(width / zoom) - ASK_GUTTER);
  const heightCap = Math.floor(Math.min(height / zoom * ASK_MAX_HEIGHT,
    height / zoom - ASK_GUTTER - ASK_HEADER - ASK_BODY_TOP - ASK_BODY_INSET));
  const fit = fitImage(bitmap, panelWidth - 2 * ASK_BODY_INSET - 2, heightCap, Infinity);
  if (!fit) return;
  return openOverlay({ mod: "stereo-view", kind: "dialog", frame: "none", width: 1, height: 1,
    props: { toolImageDialog: { path, ...fit, ask: { title: title || "Image", panelWidth } } },
  });
}

function paintAskImage(overlay, path, w, h, { title, panelWidth }, closeFocus) {
  const t = theme();
  const { ui, uiSize } = guiTypography(settings());
  const close = Button.new("stereo-tool-image-close").size(ACTION_HEIGHT).flex_none()
    .rounded(6).text_color(t.muted).cursor_pointer().hover(el => el.bg(t.hover).text_color(t.foreground))
    .when(Boolean(closeFocus), el => el.track_focus(closeFocus).tab_stop(true))
    .accessibility_label("Close preview").child(svg("mods/stereo-view/icons/rpc-close.svg").size(ICON_SIZE))
    .on_click(() => closeOverlay(overlay));
  if (typeof close.focus_visible === "function") close.focus_visible(el => el.border_2().border_color(t.accent));
  const header = h_flex().h(ASK_HEADER).flex_none().items_center().pl(ASK_BODY_INSET).pr(6).gap(8)
    .child(div().flex_1().min_w(0).truncate().font_weight(500).child(title)).child(close);
  const body = v_flex().w_full().items_center().px(ASK_BODY_INSET).pt(ASK_BODY_TOP).pb(ASK_BODY_INSET)
    .child(div().w(w).h(h).flex_none().rounded(6).overflow_hidden().role("image").accessibility_label(title)
      .child(image(path).size_full()));
  return v_flex().size_full().relative().items_center().justify_center()
    .child(div().absolute().inset_0().on_click(() => closeOverlay(overlay)))
    .child(v_flex().id("stereo-ask-image-dialog").w(panelWidth).flex_none().rounded(12).overflow_hidden()
      .border_1().border_color(t.border).bg(t.surface ?? t.background).text_color(t.foreground)
      .when(Boolean(ui), el => el.font_family(ui)).when(Number.isFinite(uiSize), el => el.text_size(uiSize))
      .shadow_lg().role("dialog").accessibility_label(title).child(header).child(body));
}

export function paintToolImageDialog({ overlay, toolImageDialog: { path, w: imageWidth, h: imageHeight, ask } }, closeFocus) {
  const hasImage = IMAGE_PATH.test(path) && [imageWidth, imageHeight].every(n => Number.isSafeInteger(n) && n > 0);
  if (hasImage && ask && typeof ask.title === "string" && Number.isSafeInteger(ask.panelWidth) && ask.panelWidth <= ASK_WIDTH) {
    return paintAskImage(overlay, path, imageWidth, imageHeight, ask, closeFocus);
  }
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
