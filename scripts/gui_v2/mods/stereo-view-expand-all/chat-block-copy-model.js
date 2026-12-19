function tsvCell(value) {
  return /[\t\r\n"]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** Format the native table snapshot for copying as Markdown or spreadsheet cells. */
export function formatTableCopy(table, format) {
  if (format === "markdown") return table.markdown;
  if (format !== "tsv") throw new Error("Unknown table copy format.");
  return [table.headers, ...table.rows].map(row => row.map(tsvCell).join("\t")).join("\n");
}
