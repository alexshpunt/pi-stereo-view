// Match project-spaces' regular tree label, which is 11/13 of the App's rem.
const APP_LABEL_RATIO = 11 / 13;

/** @typedef {{cap_height: number, x_height: number}} FontMetrics */

/** @param {FontMetrics | undefined} reference @param {FontMetrics | undefined} fixedWidth */
function opticalScale(reference, fixedWidth) {
  if (!reference || !fixedWidth) return 1;
  // Match the taller relative measure without letting the other exceed the UI face.
  const keys = /** @type {const} */ (["cap_height", "x_height"]);
  const scales = keys.flatMap(key => {
    const cap = reference[key], mono = fixedWidth[key];
    return cap > 0 && mono > 0 && Number.isFinite(cap) && Number.isFinite(mono) ? [cap / mono] : [];
  });
  return scales.length ? Math.min(...scales) : 1;
}

/** The chat and its controls use the sidebar's UI role. Sizes here are before App zoom.
 * @param {{ui_font_family: string, font_family: string, ui_font_size: number}} settings
 * @param {FontMetrics | undefined} reference
 * @param {FontMetrics | undefined} fixedWidth
 */
export function guiTypography({ ui_font_family: ui, font_family: mono, ui_font_size: size }, reference, fixedWidth) {
  const uiSize = size * APP_LABEL_RATIO;
  return { ui, mono, uiSize, monoSize: uiSize * opticalScale(reference, fixedWidth) };
}
