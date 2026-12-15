/** A tool line must be measured without truncation and compared with its actual text slot. */
export function chatToolNeedsZoom(naturalWidth, availableWidth) {
  return availableWidth > 0 && naturalWidth > availableWidth;
}

/** Only an individual block taller than the visible Chat viewport needs zoom. */
export function chatBlockNeedsZoom(blockHeight, viewportHeight) {
  return viewportHeight > 0 && blockHeight > viewportHeight;
}
