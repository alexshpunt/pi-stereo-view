// Keep the vertical thumb and the grip out of the text column.
export const SCROLL_SIDE_LANE = 16;
export const SCROLL_PLATE_PAD = 8;

export function scrollOverflow(measured, { width, height, contentWidth, contentHeight }) {
  return measured?.measured ? measured : {
    startClipped: false,
    endClipped: contentWidth > width,
    topClipped: false,
    bottomClipped: contentHeight > height,
  };
}
