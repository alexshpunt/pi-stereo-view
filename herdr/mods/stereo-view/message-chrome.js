// Shared geometry for CompactMessage in Pi and the GUI. Formatting and controls stay with the renderer.
export const TEXT_COPY_CONTROL = "[Copy]";
// CGJ avoids xterm's single-codepoint rescaling; the space reserves glyph overhang.
export const ICON_COPY_CONTROL = "[ ⧉\u034f ]";
export const TEXT_GO_TO_CONTROL = "[Go to]";
export const ICON_GO_TO_CONTROL = "[ ⇄ ]";

/**
 * Compute the terminal-cell geometry of a message's clock, annotation and controls.
 * `measure` and `wrap` must use the same cell-width and word-wrapping rules as the renderer.
 * Body trimming, colors and control drawing are deliberately not part of this calculation.
 * @param {{ width: number, label: string, showTime: boolean, annotation: string, inline: boolean,
 *   copy: boolean, goTo: boolean, icons: boolean, hasBody: boolean, standalone: boolean }} input
 * @param {(text: string) => number} measure
 * @param {(text: string, width: number) => string[]} wrap
 * @param {boolean} [includeNotes] Skip wrapping when checking a renderer's cache.
 */
export function messageChrome(input, measure, wrap, includeNotes = true) {
  const { width, label, showTime, annotation, inline, icons, hasBody, standalone } = input;
  const time = hasBody && label && showTime && measure(label) + 1 <= width ? " " + label : "";
  const copyControl = icons ? ICON_COPY_CONTROL : TEXT_COPY_CONTROL;
  const goToControl = icons ? ICON_GO_TO_CONTROL : TEXT_GO_TO_CONTROL;
  const copyWidth = measure(copyControl), goToWidth = measure(goToControl);
  const copy = hasBody && label && input.copy && width >= copyWidth ? copyControl : "";
  const goTo = hasBody && label && input.goTo && width >= goToWidth + (copy ? copyWidth + 1 : 0) ? goToControl : "";
  const clockWidth = time ? measure(time) : 0;
  const besideClock = !!(time && inline && annotation && clockWidth + 2 + measure(annotation) <= width);
  const notes = includeNotes && (hasBody || standalone) && annotation && width >= 2 && !besideClock ? wrap(annotation, width - 1) : [];
  return {
    time, clockWidth, besideClock, notes, headerRows: (time ? 1 : 0) + notes.length,
    copy, copyWidth, copyColumn: copy ? width - copyWidth : undefined,
    goTo, goToWidth, goToColumn: goTo ? width - goToWidth - (copy ? copyWidth + 1 : 0) : undefined,
  };
}
