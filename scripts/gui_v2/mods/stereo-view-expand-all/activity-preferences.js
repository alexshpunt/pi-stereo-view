export const DEFAULT_ACTIVITY_GAP = 12;

/**
 * Keep the clock and status visible when a configured gap meets a narrow split.
 * @param {number} requested
 * @param {number} paneWidth
 * @param {number} minimumBodyWidth
 */
export function fitActivityGap(requested, paneWidth, minimumBodyWidth) {
  return Math.min(requested, Math.max(0, (paneWidth - minimumBodyWidth) / 2));
}

/**
 * Reserve room for a readable tool name before showing its duration.
 * @param {number} available
 * @param {number} monoSize
 * @param {string} name
 * @param {string | undefined} duration
 * @param {number} gap
 */
export function fitsToolDuration(available, monoSize, name, duration, gap) {
  const nameCells = Math.min([...name].length, 5);
  return !!duration && available >= monoSize * 0.62 * (nameCells + duration.length) + gap;
}
