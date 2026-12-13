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

// Bound both the work per scroll and the retained source window.
const MAX_LANE_PAGES = 16;

/** Find the first real row without retaining skipped source pages. */
export async function seekOldestHistory(request, hasLaneRows, isCurrent, enough = hasLaneRows) {
  return seekLaneHistory(request, { kind: "oldest" }, "newer", hasLaneRows, isCurrent, enough);
}

function joinPages(earlier, later) {
  const rows = new Map();
  for (const row of [...earlier.rows, ...later.rows]) rows.set(row.id ?? row, row);
  return { ...later, start: earlier.start, before: earlier.before, first: earlier.first,
    sourceCount: Math.max(earlier.start + earlier.sourceCount, later.start + later.sourceCount) - earlier.start,
    rows: [...rows.values()] };
}

/** Seek visible rows and retain adjacent pages until the lane is full or the work cap is reached. */
export async function seekLaneHistory(request, query, direction, hasLaneRows, isCurrent, enough = hasLaneRows) {
  let page = await request(query);
  let window;
  let step = direction;
  let crossedStart = query.kind === "oldest";
  let crossedEnd = false;
  let calls = 1;
  while (isCurrent() && Array.isArray(page?.rows)) {
    const { start, sourceCount, total } = page;
    if (start === 0 && sourceCount === 0 && total === 0) return { ...page, firstInLane: true, lastInLane: true };
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(sourceCount) || sourceCount <= 0 ||
        !Number.isSafeInteger(total)) return { error: "Could not locate this lane’s history." };
    if (window) window = start < window.start ? joinPages(page, window) : joinPages(window, page);
    else if (hasLaneRows(page.rows)) window = page;
    if (window && enough(window.rows)) break;
    if (calls >= MAX_LANE_PAGES) break;
    const range = window ?? page;
    if (range.start === 0) crossedStart = true;
    if (range.start + range.sourceCount >= total) crossedEnd = true;
    if (crossedStart && crossedEnd) break;
    if (step === "earlier" && crossedStart) step = "newer";
    if (step === "newer" && crossedEnd) step = "earlier";
    const nextStart = step === "earlier" ? Math.max(0, range.start - sourceCount) : range.start + range.sourceCount;
    const next = await request({ kind: "at", start: nextStart });
    calls++;
    if (Array.isArray(next?.rows) && (step === "earlier" ? next.start >= range.start : next.start <= range.start)) {
      return { error: "Could not move through this lane’s history." };
    }
    page = next;
  }
  if (!Array.isArray(page?.rows)) return page;
  return crossedStart || crossedEnd ? { ...(window ?? page), firstInLane: crossedStart, lastInLane: crossedEnd } : window ?? page;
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
  const prefetch = Math.max(NEAR_BOUNDARY, viewport / 2);
  if (direction === "earlier" && first?.kind === "history-gap" && first.direction === "earlier" && offset < first.height + prefetch) {
    if (offset <= 1 || !window.first) return { kind: "oldest" };
    if (!Number.isSafeInteger(start) || start === 0) return { kind: "before", entry: window.first };
    const near = first.height - offset <= NEAR_BOUNDARY;
    const rank = near ? start : Math.floor(start * Math.max(0, offset) / first.height);
    return { kind: "at", start: Math.max(0, rank - PAGE_OVERLAP) };
  }
  if (direction === "newer" && last?.kind === "history-gap" && last.direction === "newer" && offset + viewport > extent - last.height - prefetch) {
    if (offset + viewport >= extent - 1) return { kind: "tail" };
    const after = start + sourceCount;
    const nearer = Math.max(0, offset - (extent - last.height));
    const rank = after + Math.floor((total - after) * nearer / last.height);
    return { kind: "at", start: Math.max(start + 1, rank - PAGE_OVERLAP) };
  }
  return null;
}
