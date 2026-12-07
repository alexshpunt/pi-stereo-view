// Wrap Pi's styled logical lines locally. ANSI is parsed once per line; the same slices supply drawing and selection.
import { parseAnsi } from "./ansi.js";
import { stringWidth, wrapRows } from "./wrap.js";

const parsedLines = new WeakMap();

function parsedLine(line) {
  let parsed = parsedLines.get(line);
  if (!parsed) {
    const runs = parseAnsi(line.ansi);
    const continuationRuns = parseAnsi(line.continuation);
    parsed = { runs, plain: runs.map(run => run.text).join(""), continuationRuns,
      continuation: continuationRuns.map(run => run.text).join("") };
    parsedLines.set(line, parsed);
  }
  return parsed;
}

/**
 * @param {readonly {ansi: string, continuation: string}[]} lines
 * @param {number} cols
 * @returns {{text: string, runs: any[]}[]}
 */
export function wrapSemanticLines(lines, cols) {
  const out = [];
  const width = Math.max(1, Math.floor(cols));
  let sourceOffset = 0;
  for (const line of lines) {
    const { runs, plain, continuationRuns, continuation } = parsedLine(line);
    if (!plain) { out.push({ text: "", runs: [], background: line.background, start: sourceOffset, end: sourceOffset, prefixCells: 0 }); sourceOffset++; continue; }
    const first = wrapRows(plain, width)[0];
    const restStart = first.length + (plain[first.length] === " " ? 1 : 0);
    const capacity = Math.max(1, width - stringWidth(continuation));
    const pieces = [{ text: first, prefix: "" }, ...(restStart < plain.length
      ? wrapRows(plain.slice(restStart), capacity).map(text => ({ text, prefix: continuation })) : [])];
    let start = 0;
    for (const { text: piece, prefix } of pieces) {
      const at = plain.indexOf(piece, start);
      const firstCell = at < 0 ? start : at, end = firstCell + piece.length;
      const styled = prefix ? continuationRuns.map(run => ({ ...run })) : [];
      let offset = 0;
      for (const run of runs) {
        const next = offset + run.text.length;
        const a = Math.max(firstCell, offset), b = Math.min(end, next);
        if (a < b) styled.push({ ...run, text: run.text.slice(a - offset, b - offset) });
        offset = next;
        if (offset >= end) break;
      }
      out.push({ text: prefix + piece, runs: styled, background: line.background, start: sourceOffset + firstCell, end: sourceOffset + end, prefixCells: stringWidth(prefix) });
      start = end;
      if (plain[start] === " ") start++;
    }
    sourceOffset += plain.length + 1;
  }
  return out;
}
