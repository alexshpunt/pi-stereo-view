/** Keep the same visible rows when only the broker's persistence state changes. */
export function reconcilePreviewRows(previous, received, expanded) {
  let changed = previous.length !== received.length;
  const rows = received.map((row, i) => {
    const old = previous[i];
    if (row === old) return old;
    if (row.id === old?.id && row.kind === old.kind) {
      // Only a rich reply needs an entry ID to load its saved assets.
      if (row.kind === "assistant" && !row.rich && !old.rich && row.text === old.text) return old;
      // The result version changes at the checkpoint even when the summary is identical.
      if (row.kind === "tool" && !expanded.has(row.id) &&
          row.name === old.name && row.status === old.status && row.hint === old.hint) return old;
      if (row.kind === "assistant" && !row.rich && !row.streaming && old.streaming && row.text !== old.text) {
        changed = true;
        // Parse the completed source independently of any queued streaming append.
        // The list slot, Copy button, and the final text view's key survive the checkpoint.
        return { ...row, finishedText: true };
      }
    }
    changed = true;
    return row;
  });
  return changed ? rows : previous;
}
