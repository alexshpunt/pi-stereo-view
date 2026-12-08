// One unloaded range is one virtual item, not an array of fake message rows.
const FALLBACK_SPAN = 320; // Leave an earlier-history target before the disk index reports ranks.
const ESTIMATED_HEIGHT_PER_ENTRY = 24; // Raw session entries are often not visible in either lane.
const NEAR_BOUNDARY = 96; // Start an overlapping window before entering the unloaded range.
const PAGE_OVERLAP = 64;

export function historyGaps(window) {
  if (!window) return [];
  const { before, start, total, sourceCount = 0 } = window;
  const older = before ? { id: "history-gap-earlier", kind: "history-gap", direction: "earlier",
    remaining: start, height: start === undefined ? FALLBACK_SPAN : Math.max(NEAR_BOUNDARY, start * ESTIMATED_HEIGHT_PER_ENTRY) } : null;
  const remaining = typeof total === "number" && typeof start === "number" ? total - (start + sourceCount) : 0;
  const newer = remaining > 0 ? { id: "history-gap-newer", kind: "history-gap", direction: "newer",
    remaining, height: Math.max(NEAR_BOUNDARY, remaining * ESTIMATED_HEIGHT_PER_ENTRY) } : null;
  return [older, newer];
}

/** A source window can contain only the other lane. Find the first real row without retaining skipped pages. */
export async function seekOldestHistory(request, hasLaneRows, isCurrent) {
  let page = await request({ kind: "oldest" });
  let skipped = false;
  while (isCurrent() && Array.isArray(page?.rows) && !hasLaneRows(page.rows)) {
    const { start, sourceCount, total } = page;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(sourceCount) || sourceCount <= 0 ||
        !Number.isSafeInteger(total) || start + sourceCount >= total) break;
    const next = await request({ kind: "at", start: start + sourceCount });
    if (Array.isArray(next?.rows) && next.start <= start) return { error: "Could not move to this lane’s oldest history." };
    page = next;
    skipped = true;
  }
  return skipped && Array.isArray(page?.rows) ? { ...page, firstInLane: true } : page;
}

/** A replacement window can move the native offset without the reader scrolling. */
export function historyScrollDirection(previous, current, programmatic) {
  if (programmatic || !previous || previous.height !== current.height || previous.extent !== current.extent) return null;
  if (current.offset < previous.offset) return "earlier";
  if (current.offset > previous.offset) return "newer";
  return null;
}

/** A wheel at the loaded edge overlaps rows; a drag deep into the gutter lands at its estimated rank. */
export function historyRequest(window, first, last, offset, viewport, extent, direction) {
  if (!window || direction === null) return null;
  const { start, sourceCount = 0, total } = window;
  if (direction === "earlier" && first?.kind === "history-gap" && first.direction === "earlier" && offset < first.height + NEAR_BOUNDARY) {
    if (offset <= 1 || !window.first) return { kind: "oldest" };
    if (!Number.isSafeInteger(start) || start === 0) return { kind: "before", entry: window.first };
    const near = first.height - offset <= NEAR_BOUNDARY;
    const rank = near ? start : Math.floor(start * Math.max(0, offset) / first.height);
    return { kind: "at", start: Math.max(0, rank - PAGE_OVERLAP) };
  }
  if (direction === "newer" && last?.kind === "history-gap" && last.direction === "newer" && offset + viewport > extent - last.height - NEAR_BOUNDARY) {
    if (offset + viewport >= extent - 1) return { kind: "tail" };
    const after = start + sourceCount;
    const nearer = Math.max(0, offset - (extent - last.height));
    const rank = after + Math.floor((total - after) * nearer / last.height);
    return { kind: "at", start: Math.max(start + 1, rank - PAGE_OVERLAP) };
  }
  return null;
}
