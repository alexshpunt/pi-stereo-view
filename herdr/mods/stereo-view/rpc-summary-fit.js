// Use the width of text shaped by the host, not a row-dependent guess or a
// clip mask through a glyph. Shape the full prefix and mark as one text run.
export const SUMMARY_ELLIPSIS = "…";
const segmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;

const GLYPH_OVERHANG = 2; // Keep room for the subpixel edge of the final glyph.

/** Width for text after the measured leading clock and disclosure grid.
 * @param {number} body
 * @param {number} leading
 */
export function activityMetricBudget(body, leading) {
  return Math.max(0, body - leading);
}

/** @param {string} usage */
export function thoughtUsageLabels(usage) {
  const values = usage.replace(/^Model usage:\s*/, "");
  const cost = values.split(" ").find(value => value.startsWith("$"));
  return [...new Set(cost ? [usage, values, cost] : [usage, values])];
}

/** Preserve the title, then fit complete counts or only the price. An exceptionally
 * long price may be visually ellipsized; the native accessible name keeps it exact.
 * @param {string[]} labels
 * @param {ReadonlyMap<string, number>} widths
 * @param {number} budget
 * @param {number} previewReserve
 */
export function fitThoughtUsage(labels, widths, budget, previewReserve) {
  const available = budget - previewReserve;
  if (available < GLYPH_OVERHANG) return "";
  return labels.find(label => (widths.get(label) ?? Infinity) + GLYPH_OVERHANG <= available)
    ?? labels.find(label => label.startsWith("$"))
    ?? "";
}

export class SummaryFit {
  /** @param {string} text */
  constructor(text) {
    this.text = text;
    // QuickJS hosts without Intl keep combining marks and joined sequences together.
    this.segments = segmenter ? [...segmenter.segment(text)].map(part => part.segment)
      : text.match(/(?:\p{Regional_Indicator}{1,2}|[^\p{M}\u200D])(?:[\p{M}\p{Emoji_Modifier}]*)(?:\u200D[^\p{M}\u200D][\p{M}\p{Emoji_Modifier}]*)*|./gu) ?? [];
    this.widths = new Map();
    /** @type {number | undefined} */
    this.available = undefined;
  }

  /** @param {number} index - Use -1 for the complete, unmarked summary. */
  source(index) {
    return index === -1 ? this.text : this.prefix(index) + SUMMARY_ELLIPSIS;
  }

  /** @param {number} index */
  prefix(index) {
    return this.segments.slice(0, index).join("").trimEnd();
  }

  /** @param {number | undefined} available */
  fits(available = this.available) {
    return available !== undefined && (this.widths.get(-1) ?? Infinity) <= available - GLYPH_OVERHANG;
  }

  /** @param {{allowBareEllipsis?: boolean}} [options] */
  layout({ allowBareEllipsis = true } = {}) {
    const natural = this.widths.get(-1);
    if (this.available === undefined || natural === undefined) {
      return { text: allowBareEllipsis ? this.text : "", pending: true, elided: false, probe: -1 };
    }
    const budget = this.available - GLYPH_OVERHANG;
    if (natural <= budget) return { text: this.text, pending: false, elided: false, probe: undefined };
    let low = 0, high = this.segments.length;
    for (const [index, width] of this.widths) {
      if (index < 0) continue;
      if (width <= budget) low = Math.max(low, index);
      else high = Math.min(high, index);
    }
    const estimate = this.widths.size === 1
      ? Math.floor(this.segments.length * budget / natural) - 1 : Math.floor((low + high) / 2);
    const probe = high - low > 1 ? Math.min(high - 1, Math.max(low + 1, estimate)) : undefined;
    const hasPrefix = low > 0 && this.prefix(low).length > 0;
    return { text: allowBareEllipsis || hasPrefix ? this.source(low) : "", pending: false, elided: true, probe };
  }
}
