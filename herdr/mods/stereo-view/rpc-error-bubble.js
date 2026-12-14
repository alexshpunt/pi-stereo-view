// Only compare complete messages: matching excerpts do not prove the errors match.
export const isErrorRow = row => (row.kind === "notice" || row.kind === "extension-notice") && row.severity === "error";

export function collapseErrorRows(rows) {
  const result = [];
  for (const row of rows) {
    const previous = result.at(-1);
    if (isErrorRow(row) && previous && isErrorRow(previous) && !row.truncated && !previous.truncated && row.text === previous.text) {
      result[result.length - 1] = { ...previous, errorCount: (previous.errorCount ?? 1) + 1,
        timestamp: row.timestamp, clock: row.clock };
    } else result.push(row);
  }
  return result;
}

export function errorTitle(text) {
  const first = String(text || "Pi error").split(/\r?\n/, 1)[0].trim();
  const reason = /"message"\s*:\s*"([^"\n]+)"/.exec(String(text))?.[1];
  let title = first.replace(/^(?:Error|[A-Za-z]+Error):\s*/, "");
  if (reason) {
    const prefix = /^(.*?failed for [^:]+):/i.exec(title)?.[1];
    if (prefix) title = `${prefix}: ${reason}`;
  }
  return title.length > 150 ? `${title.slice(0, 149)}…` : title || "Pi error";
}
