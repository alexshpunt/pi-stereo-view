/** Allocate peek body height, preserving context visibility before fitting options. */
export function allocatePeekHeights({ available, contextNatural, contextMinimum, fixed, optionsNatural }) {
  const remaining = Math.max(0, available - fixed);
  const minimumContext = Math.min(Math.max(0, contextNatural), Math.max(0, contextMinimum), remaining);
  const options = Math.min(Math.max(0, optionsNatural), remaining - minimumContext);
  const context = Math.min(Math.max(0, contextNatural), remaining - options);
  return { context, options };
}
