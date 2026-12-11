/** A lane's first visible item is not necessarily the beginning of the session. */
export function startupAtBeginning(history) {
  return !!history && history.start === 0 && !history.before;
}

/** Accept only projections bound to the current session and known protocol version. */
export function startupData(value, sessionId) {
  if (!value || value.version !== 1 || typeof value.sessionId !== "string" || value.sessionId !== sessionId) return null;
  const scope = Array.isArray(value.scope) && value.scope.every(item => item && typeof item.provider === "string" && typeof item.id === "string" &&
    (item.thinking === undefined || typeof item.thinking === "string")) ? value.scope : undefined;
  const configured = value.configured && typeof value.configured.complete === "boolean" && Array.isArray(value.configured.entries) &&
    value.configured.entries.every(entry => typeof entry === "string" && entry.length > 0) ? value.configured : undefined;
  return { configured, quiet: value.quiet === true || value.quiet === false || value.quiet === "header" ? value.quiet : undefined,
    verbose: value.verbose === true ? true : undefined,
    piVersion: typeof value.piVersion === "string" && value.piVersion ? value.piVersion : undefined, scope };
}

export function initialStartupOpen(data) {
  return data?.verbose === true || data?.quiet !== true;
}

/** Pi's header-only mode suppresses model and resource details until requested. */
export function initialStartupDetails(data) {
  return data?.verbose === true || data?.quiet !== "header";
}
/** Navigate a read-only list without implying that its rows open an action. */
export function nextStartupRow(key, current, count, pageRows) {
  if (count <= 0) return null;
  const positions = { up: current - 1, down: current + 1, pageup: current - pageRows,
    pagedown: current + pageRows, home: 0, end: count - 1 };
  return Object.hasOwn(positions, key) ? Math.max(0, Math.min(count - 1, positions[key])) : null;
}
/** Keep unavailable configuration out of the tab order as well as the view. */
export function visibleStartupTabs(data) {
  return data?.configured ? [0, 1, 2, 3, 4, 5] : [0, 1, 2, 4, 5];
}
