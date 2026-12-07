// Stable, varied widths keep unavailable rows recognizable as text placeholders.
export function skeletonWidth(row, seed = 0) {
  return `${35 + ((row * 37 + seed * 19) % 56 + 56) % 56}%`;
}
