import { APP_SCROLLBAR_GUTTER } from "../scrollbar-gutter.js";

// Keep the vertical thumb and the grip out of the text column.
export const SCROLL_SIDE_LANE = APP_SCROLLBAR_GUTTER;
export const SCROLL_PLATE_PAD = 8;

export function scrollOverflow(measured, { width, height, contentWidth, contentHeight }) {
  return measured?.measured ? measured : {
    startClipped: false,
    endClipped: contentWidth > width,
    topClipped: false,
    bottomClipped: contentHeight > height,
  };
}
