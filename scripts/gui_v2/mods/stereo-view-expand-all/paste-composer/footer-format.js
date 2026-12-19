/** A status text as one plain line: no colour codes, no control characters. */
export function plainStatus(text) {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

/** The colours of the 16 terminal colours, as `#rrggbb`; a status that uses them (`\x1b[31m`) gets these. */
const BASIC = [
  "#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
  "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
];

/** The colour of a 256-colour index. */
function color256(n, palette) {
  if (n < 0 || n > 255) return undefined;
  if (n < 16) return palette[n];
  const hex = (v) => v.toString(16).padStart(2, "0");
  if (n >= 232) {
    const level = 8 + (n - 232) * 10;
    return `#${hex(level)}${hex(level)}${hex(level)}`;
  }
  const cube = [0, 95, 135, 175, 215, 255];
  const index = n - 16;
  return `#${hex(cube[Math.floor(index / 36)] ?? 0)}${hex(cube[Math.floor(index / 6) % 6] ?? 0)}${hex(cube[index % 6] ?? 0)}`;
}

/**
 * A status text as runs of one colour each: the foreground colours of its escape codes (16, 256 and true
 * colour) are kept, everything else (bold, background, other sequences, line breaks) is dropped.
 */
export function statusRuns(text, palette = BASIC) {
  const runs = [];
  let color;
  let last = 0;
  const add = (chunk) => {
    const clean = chunk.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\r\n\t]/g, " ");
    if (clean !== "") runs.push({ text: clean, ...(color ? { color } : {}) });
  };
  for (const match of text.matchAll(/\x1b\[([0-9;:]*)m/g)) {
    add(text.slice(last, match.index));
    last = match.index + match[0].length;
    const codes = match[1].split(/[;:]/).map((code) => (code === "" ? 0 : Number(code)));
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (code === 0 || code === 39) color = undefined;
      else if (code >= 30 && code <= 37) color = palette[code - 30];
      else if (code >= 90 && code <= 97) color = palette[code - 90 + 8];
      else if (code === 38 && codes[i + 1] === 5) {
        color = color256(codes[i + 2] ?? -1, palette);
        i += 2;
      } else if (code === 38 && codes[i + 1] === 2) {
        const [r, g, b] = [codes[i + 2], codes[i + 3], codes[i + 4]];
        color = [r, g, b].every((v) => v !== undefined && v >= 0 && v <= 255)
          ? `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`
          : undefined;
        i += 4;
      }
    }
  }
  add(text.slice(last));
  // One space between words, none at the ends.
  const merged = [];
  for (const run of runs) {
    const previous = merged[merged.length - 1];
    const body = run.text.replace(/ +/g, " ");
    if (previous && previous.color === run.color) previous.text += body;
    else merged.push({ ...run, text: body });
  }
  for (let i = 1; i < merged.length; i += 1) {
    if (merged[i - 1].text.endsWith(" ") && merged[i].text.startsWith(" ")) merged[i].text = merged[i].text.slice(1);
  }
  if (merged[0]) merged[0].text = merged[0].text.replace(/^ +/, "");
  const end = merged[merged.length - 1];
  if (end) end.text = end.text.replace(/ +$/, "");
  return merged.filter((run) => run.text !== "");
}
