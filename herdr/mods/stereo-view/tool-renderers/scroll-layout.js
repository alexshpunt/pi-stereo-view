// Keep an active 8-DIP thumb, its outer 4-DIP inset and a 2-DIP minimum
// clearance from the glyph clip. The side lane also keeps the hitbox clear.
export const SCROLL_RAIL_LANE = 14;
export const SCROLL_SIDE_LANE = 16;
export const SCROLL_PLATE_TOP = 8;

export function scrollPlateBottom(horizontalOverflow) {
  return horizontalOverflow ? SCROLL_RAIL_LANE : SCROLL_PLATE_TOP;
}

export function scrollOverflow(measured, { width, height, contentWidth, contentHeight }) {
  return measured?.measured ? measured : {
    startClipped: false,
    endClipped: contentWidth > width,
    topClipped: false,
    bottomClipped: contentHeight > height,
  };
}
