import { parseAnsi } from "../ansi.js";
import { stringWidth, wrapLine, wrapRows } from "../wrap.js";

const ESC = "\x1b[";
const withoutControls = text => text.replace(/[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f-\x9f]/g, "");

function ansiColor(color, bg) {
  if (typeof color === "object" && Number.isInteger(color.ansi) && color.ansi >= 0 && color.ansi <= 15) {
    return color.ansi < 8 ? (bg ? 40 : 30) + color.ansi : (bg ? 100 : 90) + color.ansi - 8;
  }
  if (typeof color === "string" && /^#[\da-f]{6}$/i.test(color)) {
    const [r, g, b] = [1, 3, 5].map(at => parseInt(color.slice(at, at + 2), 16));
    return (bg ? 48 : 38) + ";2;" + r + ";" + g + ";" + b;
  }
  return bg ? 49 : 39;
}

function prefix(run) {
  return ESC + [0, ...(run.bold ? [1] : []), ...(run.dim ? [2] : []), ...(run.italic ? [3] : []),
    ...(run.underline ? [4] : []), ...(run.inverse ? [7] : []), ansiColor(run.fg, false), ansiColor(run.bg, true)].join(";") + "m";
}

const COPY_CLEARANCE = 4; // Space from the end of the command to the hit area.

export function terminalCommandAction(commandWidth, viewportWidth, offset, target) {
  const revealAt = commandWidth + COPY_CLEARANCE;
  const column = viewportWidth - target;
  // Only align when the command reaches the visible edge. Before that it stays
  // off-screen, and on further scrolling it sits at its actual position.
  const masksText = column >= 0 && commandWidth - offset <= viewportWidth && revealAt - offset > column;
  return { revealAt, position: masksText ? column + offset : revealAt, masksText };
}

const parsed = new WeakMap();

/** Wrap terminal text without losing rendition that spans a wrap or newline.
 * Re-emit SGR only. OSC links and terminal control sequences are never replayed. */
export function terminalRows(block, source, columns, tabStops = false) {
  let slot = parsed.get(block);
  if (!slot || slot.source !== source || slot.tabStops !== tabStops) {
    const stripped = source.replace(/\r\n?/g, "\n")
      .replace(/\x9b/g, "\x1b[")
      .replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, sequence =>
        /^\x1b\[[\d;:]*m$/.test(sequence) ? sequence : "")
      .replace(/(?:\x1b[P^X]|\x90|\x98|\x9e)[\s\S]*?(?:\x1b\\|\x9c|$)/g, "");
    let start = 0, col = 0;
    const runs = parseAnsi(stripped, tabStops).flatMap(run => {
      let text = withoutControls(run.text).replaceAll("\x1b", "");
      // Tabs in real terminal output advance to the next cell stop, across
      // style changes. Preserve the old preview behavior for other callers.
      if (tabStops) text = text.replace(/\t|\n|[^\t\n]+/g, piece => {
        if (piece === "\n") { col = 0; return piece; }
        if (piece !== "\t") { col += stringWidth(piece); return piece; }
        const count = 8 - col % 8;
        col += count;
        return " ".repeat(count);
      });
      if (!text) return [];
      const end = start + text.length;
      const item = { start, end, style: prefix(run) };
      start = end;
      return [{ ...item, text }];
    });
    slot = { source, tabStops, runs, plain: runs.map(run => run.text).join("") };
    parsed.set(block, slot);
  }
  if (slot.columns === columns) return slot.rows;
  let lineAt = 0, index = 0;
  const rows = [];
  for (const logical of slot.plain.split("\n")) {
    let at = lineAt;
    const wrapped = [];
    if (columns === Infinity) wrapped.push(logical);
    else wrapLine(logical, Math.max(1, columns | 0), wrapped);
    for (const text of wrapped) {
      const end = at + text.length;
      while (slot.runs[index]?.end <= at) index++;
      let row = "";
      for (let i = index; i < slot.runs.length && slot.runs[i].start < end; i++) {
        const run = slot.runs[i];
        row += run.style + slot.plain.slice(Math.max(at, run.start), Math.min(end, run.end));
      }
      rows.push(row ? row + ESC + "0m" : "");
      // wrapLine omits one separating space at a soft break.
      at = end + Number(slot.plain[end] === " ");
    }
    lineAt += logical.length + 1;
  }
  slot.columns = columns;
  slot.rows = rows;
  return rows;
}

export function changeRows(rows, columns) {
  const tones = { added: 32, removed: 31, modified: 33, omitted: 90 };
  return rows.flatMap(row => {
    const tone = tones[row.kind];
    return wrapRows(withoutControls(parseAnsi(row.text).map(run => run.text).join("")).replaceAll("\x1b", ""), columns)
      .map(line => tone ? ESC + tone + "m" + line + ESC + "0m" : line);
  });
}
