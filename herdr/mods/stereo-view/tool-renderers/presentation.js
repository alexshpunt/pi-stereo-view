import { cellWidth, stringWidth } from "../wrap.js";

// Keep the same semantic tones over the actual expanded card, including a tinted turn.
const RGB = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})(?:[\da-f]{2})?$/i;
const rgb = value => RGB.exec(value ?? "")?.slice(1).map(pair => parseInt(pair, 16));
const linear = value => value <= 10 ? value / 3294.6 : ((value / 255 + 0.055) / 1.055) ** 2.4;
const light = ([r, g, b]) => .05 + .2126 * linear(r) + .7152 * linear(g) + .0722 * linear(b);
const contrast = (a, b) => Math.max(light(a), light(b)) / Math.min(light(a), light(b));
const mix = (a, b, weight) => a.map((v, i) => Math.round(v + weight * (b[i] - v)));
const hex = values => "#" + values.map(value => value.toString(16).padStart(2, "0")).join("");

function against(base, ink, ratio) {
  let low = 0;
  let high = 1;
  if (contrast(base, ink) < ratio) return hex(ink);
  for (let i = 0; i < 10; i++) {
    const middle = (low + high) / 2;
    if (contrast(base, mix(base, ink, middle)) < ratio) low = middle;
    else high = middle;
  }
  return hex(mix(base, ink, high));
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

/** Scale to the available rectangle without enlarging the original. */
export function fitImage(bitmap, maxWidth, maxHeight) {
  const scale = Math.min(maxWidth / bitmap.w, maxHeight / bitmap.h, 1);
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
