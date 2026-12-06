/**
 * Align a target to the shared inset unless doing so would scroll beyond
 * either end of the actual list.
 * @param {{start: number, headerOffset: number, topInset: number, extent: number, viewport: number}} layout
 */
export function rpcJumpLayout({ start, headerOffset, topInset, extent, viewport }) {
  const preferred = Math.max(0, start + headerOffset - topInset);
  return { offset: Math.min(preferred, Math.max(0, extent - viewport)) };
}
