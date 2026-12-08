import { cellWidth, stringWidth } from "../wrap.js";

// Keep the same semantic tones over the actual expanded card, including a tinted turn.
const RGB = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})(?:[\da-f]{2})?$/i;
const rgb = value => RGB.exec(value ?? "")?.slice(1).map(pair => parseInt(pair, 16));
const linear = value => value <= 10 ? value / 3294.6 : ((value / 255 + 0.055) / 1.055) ** 2.4;
const light = ([r, g, b]) => .05 + .2126 * linear(r) + .7152 * linear(g) + .0722 * linear(b);
const contrast = (a, b) => Math.max(light(a), light(b)) / Math.min(light(a), light(b));
const mix = (a, b, weight) => a.map((v, i) => Math.round(v + weight * (b[i] - v)));
const hex = values => "#" + values.map(value => value.toString(16).padStart(2, "0")).join("");

function against(base, ink, ratio, start = base) {
  if (start !== base && contrast(base, start) >= ratio) return hex(start);
  let low = 0;
  let high = 1;
  if (contrast(base, ink) < ratio) return hex(ink);
  for (let i = 0; i < 10; i++) {
    const middle = (low + high) / 2;
    if (contrast(base, mix(start, ink, middle)) < ratio) low = middle;
    else high = middle;
  }
  return hex(mix(start, ink, high));
}

// Vary brightness, not chroma relative to the (often blue) panel. A low
// contrast blend from that panel can otherwise make both bands read as gray.
function darkDiffTone(panel, hue, ratio) {
  const target = light(panel) * ratio;
  const shade = level => hue.map(channel => Math.round(Math.min(255, channel * level)));
  let low = 0, high = 255;
  for (let i = 0; i < 13; i++) {
    const mid = (low + high) / 2;
    if (light(shade(mid)) < target) low = mid; else high = mid;
  }
  const lighter = shade(high), darker = shade(low);
  return hex(target - light(darker) < light(lighter) - target ? darker : lighter);
}

/** Resolve a translucent hover token on the actual card before layering controls. */
export function toolHoverSurface(t, card) {
  const match = RGB.exec(t.hover ?? "");
  if (!match || t.hover.length !== 9) return t.hover;
  const base = rgb(card) ?? rgb(t.surface) ?? rgb(t.background);
  if (!base) return t.hover;
  const alpha = parseInt(t.hover.slice(7), 16) / 255;
  return hex(mix(base, rgb(t.hover), alpha));
}

/** Treat the nested row's hover fill as the parent of its Copy well. */
export function nestedCopyLayers(t, rowHover) {
  const parent = rgb(rowHover);
  const ink = rgb(t.foreground);
  if (!parent || !ink) return { hover: t.hover, pressed: t.hover };
  const page = rgb(t.background);
  const dark = light(page ?? parent) < light(ink);
  const hover = against(parent, ink, dark ? 1.19 : 1.105);
  const pressed = dark ? against(parent, ink, 1.40) : against(rgb(hover), ink, 1.132);
  return { hover, pressed };
}

export function imageCloseColors(t) {
  const surface = rgb(t.surface), ink = rgb(t.foreground);
  if (!surface || !ink || light(surface) >= light(ink)) {
    const colors = detailColors(t, t.surface);
    return { plate: t.surface, hover: t.hover, ink: colors.icon, hoverInk: colors.iconHover, focus: t.accent ?? t.foreground };
  }
  const plate = against(surface, ink, 1.35);
  const hover = against(rgb(plate), ink, 1.23);
  return { plate, hover, ink: against(rgb(plate), ink, 3.7), hoverInk: against(rgb(hover), ink, 7), focus: t.accent ?? t.foreground };
}

/** A soft group fill; individual argument and result plates remain distinct. */
export function toolDetailGroupSurface(t, card) {
  const base = rgb(card), ink = rgb(t.foreground);
  return base && ink ? hex(mix(base, ink, .04)) : card;
}

const DARK_ADDED = [.66, 1, .83]; // Green, 150 degrees.
const DARK_REMOVED = [1, .77, .66]; // Red, 19 degrees.
const cached = new Map();
export function detailColors(t, card) {
  const key = [card, t.background, t.foreground, t.danger ?? t.error, t.success, t.ansi1, t.ansi2, t.ansi4, t.ansi5].join("/");
  if (cached.has(key)) return cached.get(key);
  const ink = rgb(t.foreground) ?? [30, 30, 30];
  const base = rgb(card) ?? rgb(t.surface) ?? rgb(t.background) ?? [255, 255, 255];
  const dark = light(base) < light(ink);
  const soft = dark ? 1.12 : 1.06;
  const panel = against(base, ink, soft);
  const patch = rgb(panel);
  const state = (value, threshold) => against(patch, rgb(value) ?? ink, threshold);
  const syntax = (value, fallback) => {
    const hue = rgb(value ?? fallback) ?? ink;
    for (let amount = 0; amount < 1; amount += .1) {
      const color = mix(hue, ink, amount);
      if (contrast(patch, color) >= 6) return hex(color);
    }
    return hex(ink);
  };
  const result = {
    panel, metadata: against(base, ink, 5), panelMetadata: against(patch, ink, 5),
    dangerText: against(base, rgb(t.danger ?? t.error ?? t.ansi1) ?? ink, 5),
    jsonString: syntax(dark ? t.ansi2 : t.ansi4, dark ? "#a3be8c" : "#183691"),
    jsonScalar: syntax(t.ansi5, dark ? "#c0a3ce" : "#703887"),
    foldRest: against(base, ink, dark ? 3.23 : 1.92),
    foldHover: against(base, ink, dark ? 8 : 6),
    gripBlock: against(base, ink, dark ? 4.3 : 2.7),
    icon: against(base, ink, 3.4), iconHover: against(base, ink, 6), iconPressed: against(base, ink, 7.5),
    thumbnailEdge: against(base, ink, 1.28), thumbnailHover: against(base, ink, 1.65),
    added: dark ? darkDiffTone(patch, DARK_ADDED, 1.095) : state(t.success ?? t.ansi2, 1.075),
    removed: dark ? darkDiffTone(patch, DARK_REMOVED, 1.095) : state(t.danger ?? t.error ?? t.ansi1, 1.075),
    addedStrong: dark ? darkDiffTone(patch, DARK_ADDED, 1.20) : state(t.success ?? t.ansi2, 1.18),
    removedStrong: dark ? darkDiffTone(patch, DARK_REMOVED, 1.20) : state(t.danger ?? t.error ?? t.ansi1, 1.18),
  };
  if (cached.size >= 64) cached.clear();
  cached.set(key, result);
  return result;
}

/** Blend meaning into the same muted ink used by the top-level status dot. */
export function mutedToolStatus(t, hue) {
  const muted = rgb(t.muted), ink = rgb(hue);
  return muted && ink ? hex(mix(muted, ink, .22)) : t.muted ?? t.foreground;
}

const INK_TERMINAL = {
  surface: "#171b20", foreground: "#e7ebef", hover: "#303840", pressed: "#39434d", accent: "#b2cbff", danger: "#ffa79f",
  palette: ["#89949f", "#ff8e88", "#9bd5a7", "#ebca83", "#9ebff5", "#d4ade6", "#92d4dd", "#d8dfe6",
    "#aeb9c4", "#ffa79f", "#b3e8b8", "#f7daa1", "#b2cbff", "#e7c2f5", "#aceaf0", "#f4f6f7"],
};
// Standard then bright ANSI indices. Keep the warm warning distinct from red,
// and teal distinct from both blue and green at small monospace sizes.
const PAPER_ANSI = ["#383a3f", "#a13339", "#2d6948", "#7d521d", "#345d9b", "#784b88", "#266a73", "#595d66",
  "#686a73", "#b02b37", "#267446", "#8d5c17", "#3c61b2", "#864a9b", "#18717a", "#434852"];
const terminalPalettes = new Map();

export function terminalColors(t, card) {
  const page = rgb(t.background) ?? rgb(card) ?? [255, 255, 255];
  if (light(page) < .20) return INK_TERMINAL;

  const ink = rgb(t.foreground) ?? [27, 27, 30];
  const surface = detailColors(t, card).panel;
  const plate = rgb(surface);
  const themeAccent = t.accent ?? PAPER_ANSI[12], themeDanger = t.danger ?? t.error ?? PAPER_ANSI[9];
  const key = [surface, t.foreground, themeAccent, themeDanger].join("/");
  if (terminalPalettes.has(key)) return terminalPalettes.get(key);
  const hover = against(plate, ink, 1.105);
  const pressed = against(rgb(hover), ink, 1.132);
  const pressedPlate = rgb(pressed);
  const result = {
    surface, foreground: t.foreground, hover, pressed,
    accent: against(pressedPlate, ink, 4.7, rgb(themeAccent) ?? ink),
    danger: against(pressedPlate, ink, 4.7, rgb(themeDanger) ?? ink),
    palette: PAPER_ANSI.map(color => against(plate, ink, 4.7, rgb(color))),
  };
  if (terminalPalettes.size >= 32) terminalPalettes.clear();
  terminalPalettes.set(key, result);
  return result;
}

/** A light card must stay within the raised-surface step even over tinted turns. */
export function toolCardSurface(t, surface) {
  const page = rgb(t.background), card = rgb(surface);
  if (!page || !card || light(page) < .20 || contrast(page, card) <= 1.10) return surface;
  return against(page, card, 1.095);
}

/** Wrap sentences by word. Prefer path boundaries inside an oversized token. */
export function wrapProseRows(text, cols) {
  const width = Math.max(1, cols);
  const rows = [];
  for (const logical of text.split(/\r?\n/)) {
    let line = "", used = 0, pending = "";
    for (const token of logical.replaceAll("\t", "    ").match(/\S+| +/g) ?? []) {
      if (/^ +$/.test(token)) { pending = token; continue; }
      const cells = stringWidth(token);
      if (used + pending.length + cells <= width) {
        line += pending + token;
        used += pending.length + cells;
      } else {
        if (line) rows.push(line);
        line = token;
        used = cells;
        while (used > width) {
          let count = 0, end = 0, boundary = 0, boundaryWidth = 0;
          for (const char of line) {
            const next = cellWidth(char.codePointAt(0));
            if (end && count + next > width) break;
            count += next;
            end += char.length;
            if (char === "/" || char === "\\" || char === ".") {
              boundary = end;
              boundaryWidth = count;
            }
          }
          const split = boundary || end;
          rows.push(line.slice(0, split));
          line = line.slice(split);
          used -= boundary ? boundaryWidth : count;
        }
      }
      pending = "";
    }
    rows.push(line);
  }
  return rows;
}

/** Leave code untouched; turn Markdown link labels and destinations into ordinary prose. */
export function inertMarkdown(source) {
  const links = /(`+)[\s\S]*?\1|!?\[((?:\\.|[^\]\\])+)\]\((?:\\.|[^()\\]|\((?:\\.|[^()\\])*\))*\)|!?\[((?:\\.|[^\]\\])+)\]\[[^\]\n]*\]|!?\[([^\]\n]+)\]|(?:https?:\/\/|www\.|mailto:)|([\w.+-]+)@(?=[\w.-]+\.[a-z]{2,})/gi;
  return source.replace(links, (match, fence, inline, reference, short, address) => {
    if (fence) return match;
    if (inline || reference || short) return inertMarkdown(inline ?? reference ?? short);
    if (address) return address + "\u200b@";
    return match.replace(/[:.]/, char => char + "\u200b");
  });
}

/** Recognize JSON strings and scalar literals without coloring punctuation or keys. */
export function jsonRows(source, colors) {
  const sgr = hex => "\x1b[38;2;" + rgb(hex).join(";") + "m";
  const string = sgr(colors.jsonString), scalar = sgr(colors.jsonScalar);
  return source.split("\n").map(line => line.replace(
    /"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|\b(?:true|false|null)\b/g,
    (token, at) => token[0] === '"' && /^\s*:/.test(line.slice(at + token.length)) ? token
      : (token[0] === '"' ? string : scalar) + token + "\x1b[0m",
  ));
}

/** Fit an image. Tool previews keep the original size or shrink; ask preview can fill its panel. */
export function fitImage(bitmap, maxWidth, maxHeight, maxScale = 1) {
  const scale = Math.min(maxWidth / bitmap.w, maxHeight / bitmap.h, maxScale);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  return { w: Math.max(1, Math.floor(bitmap.w * scale)), h: Math.max(1, Math.floor(bitmap.h * scale)) };
}

/** Identify the common context of neighboring before/after lines for intraline marks. */
export function changeRange(before, after) {
  const a = [...before], b = [...after];
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length - start && end < b.length - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
  return [a.slice(0, start).join("").length, a.slice(0, a.length - end).join("").length];
}
