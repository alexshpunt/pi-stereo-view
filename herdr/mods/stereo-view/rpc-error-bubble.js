// Only compare complete messages: matching excerpts do not prove the errors match.
export const isErrorRow = row => (row.kind === "notice" || row.kind === "extension-notice") && row.severity === "error";

export function collapseErrorRows(rows) {
  const result = [];
  for (const row of rows) {
    const previous = result.at(-1);
    if (isErrorRow(row) && previous && isErrorRow(previous) && !row.truncated && !previous.truncated && row.text === previous.text) {
      const occurrences = previous.errorOccurrences ?? [{ timestamp: previous.timestamp, clock: previous.clock }];
      result[result.length - 1] = { ...previous, errorCount: (previous.errorCount ?? 1) + 1,
        errorOccurrences: [...occurrences, { timestamp: row.timestamp, clock: row.clock }],
        timestamp: row.timestamp, clock: row.clock };
    } else result.push(row);
  }
  return result;
}

export function errorTitle(text) {
  const source = String(text || "Pi error");
  const first = source.split(/\r?\n/, 1)[0].trim().replace(/^(?:Error|[A-Za-z]+Error):\s*/, "");
  // Error wrappers often include a JSON response body with the useful reason.
  // Decode the JSON string so escaped quotes and Unicode remain readable.
  let reason;
  for (const match of source.matchAll(/"(?:error_description|message)"\s*:\s*("(?:\\.|[^"\\])*")/g)) {
    try { reason = JSON.parse(match[1]); } catch { /* Ignore malformed response bodies. */ }
  }
  const summary = first.split(/\.\s+|;\s*(?:url|stack|details)=/i, 1)[0];
  const prefix = summary.startsWith("{") ? "" : summary.split(/:\s+/, 1)[0];
  let title = reason ? (prefix && !prefix.includes(reason) ? `${prefix}: ${reason}` : prefix || reason) : summary;
  title = title.replace(/\s+/g, " ").trim();
  return title.length > 150 ? `${title.slice(0, 149)}…` : title || "Pi error";
}
