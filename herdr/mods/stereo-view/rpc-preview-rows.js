// Timing and usage can arrive at the checkpoint that persists a row.
// Only retain the old object when its presentation is unchanged.
const DISPLAY_FIELDS = ["turn", "clock", "timestamp", "startedAt", "startSource", "duration", "durationMs", "exitCode", "askStatus", "usage", "responseUsage", "placeholder", "usagePending", "clockPending", "streaming", "errorCount", "truncated"];

/** Wire records and grouped occurrences can contain newly allocated arrays with the same values. */
const sameValue = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Keep the same visible rows when only the broker's persistence state changes. */
export function reconcilePreviewRows(previous, received, expanded) {
  let changed = previous.length !== received.length;
  const rows = received.map((row, i) => {
    const old = previous[i];
    if (row === old) return old;
    if (row.id === old?.id && row.kind === old.kind) {
      const sameDisplay = DISPLAY_FIELDS.every(field => row[field] === old[field]) &&
        row.callId === old.callId && sameValue(row.terminals, old.terminals) &&
        sameValue(row.errorOccurrences, old.errorOccurrences);
      if (row.kind === "startup" && row.empty === old.empty) return old;
      if (row.kind === "extension-notice" && row.text === old.text && row.severity === old.severity && sameDisplay) return old;
      if (row.kind === "assistant" && !row.mergedParts && !old.mergedParts && !row.rich && !old.rich && row.text === old.text && sameDisplay) return old;
      if (row.kind === "tool" && !expanded.has(row.id) && sameDisplay &&
          row.name === old.name && row.status === old.status && row.hint === old.hint) return old;
      if (row.kind === "assistant" && !row.rich && !row.streaming &&
          (old.streaming && row.text !== old.text || old.finishedText && row.text === old.text)) {
        changed = true;
        // Parse final text separately from queued streaming appends. Keep its
        // new key even when saved usage or timing changes afterward.
        return { ...row, finishedText: true };
      }
    }
    changed = true;
    return row;
  });
  return changed ? rows : previous;
}
