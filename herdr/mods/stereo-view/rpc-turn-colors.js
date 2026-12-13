/** @typedef {[number, number, number]} RGB */
/** @typedef {{color: RGB, share: number}} MarkLayer */
/** @typedef {{background: string}} NativeTheme */
/** @typedef {import("./rpc-turn-colors.js").RpcTurnColors} RpcTurnColors */
/** @typedef {import("./rpc-turn-colors.js").TurnPreferences} TurnPreferences */

const TURN_STRIDE = 7;

// GUI strength uses compressed ranges so even a high shared TUI setting
// leaves background layers subtle. The midpoint numbers are the shared defaults.
const GUI_MIX = {
  fill: { at: 8, normal: 1.4, max: 4.5 },
  hover: { at: 10, normal: 2.85, max: 9 },
  clock: { at: 10, normal: 1, max: 1.8 },
  stripe: { at: 20, normal: 16, max: 30 },
};
const GUI_COLOR_GAIN = 1.2; // Boost turn marks together without changing shared TUI settings.
const HOVER_HUE_SHARE = 0.6;
const PAPER_TURN_HOVER_STEP = 0.034;
const INK_TURN_HOVER_STEP = 0.073;
const PAPER_ROW_HOVER_STEP = 0.088;
const INK_ROW_HOVER_STEP = 0.16;
const PAPER_ACTIVITY_BAND_STEP = 0.116;
const INK_ACTIVITY_BAND_STEP = 0.235;
const INK_ACTION_HOVER_STEP = 0.19;
const PAPER_REPLY_HOVER_STEP = 0.03;
const INK_REPLY_HOVER_STEP = 0.065;
const PAPER_FOLD_HOVER_STEP = 4.7;
const PAPER_FOLD_PRESS_STEP = 5.3;
const ACTION_INK = {
  light: { rest: 0.33, hover: 0.635, pressed: 0.73 },
  dark: { rest: 0.42, hover: 0.80, pressed: 0.89 },
};

/** @param {string} [hex] @returns {RGB | undefined} */
function rgb(hex) {
  const match = /^#([\da-f]{3}|[\da-f]{6})(?:[\da-f]{2})?$/i.exec(hex?.trim() ?? "");
  if (!match) return undefined;
  const digits = match[1].length === 3 ? match[1].replace(/./g, "$&$&") : match[1];
  return [parseInt(digits.slice(0, 2), 16), parseInt(digits.slice(2, 4), 16), parseInt(digits.slice(4, 6), 16)];
}

// The full-strength colors from Pi's OKHSL palette: hue i × 360/16 + 15°, saturation 0.85,
// and lightness 0.62 on dark backgrounds or 0.55 on light ones. QuickJS need not load Pi's
// terminal or its gamut converter. The parity test checks every color against Pi's TUI.
const DARK_HUES = [
  "#f15c71", "#eb6941", "#d57e27", "#bd8d23", "#a39a24", "#7ca730", "#46ae64", "#31ad8f",
  "#28aaaa", "#28a6c3", "#359fdf", "#6293f2", "#8e84f7", "#b76ef2", "#dd55d5", "#ef51a2",
].map(rgb);
const LIGHT_HUES = [
  "#e13e5c", "#d5562f", "#bd6e1d", "#a67c1d", "#8f871f", "#6c932a", "#3e9957", "#2a987d",
  "#239696", "#2192ac", "#248cc8", "#4a7fe8", "#7c6bf1", "#a851e8", "#cb3ac4", "#dd3490",
].map(rgb);

// Inverse OKHSL toe at 0.5. Comparing in Oklab avoids converting a, b and chroma
// just to choose which family of turn colors provides contrast to the background.
const LIGHT_CUTOFF = (0.5 ** 2 + 0.206 * 0.5) / (((1 + 0.206) / (1 + 0.03)) * (0.5 + 0.03));
/** @param {RGB} base */
function isDark(base) {
  const [r, g, b] = base.map(channel => {
    const encoded = channel / 255;
    return encoded <= 0.04045 ? encoded / 12.92 : ((encoded + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214694707629 * r + 0.5363325372617349 * g + 0.0514459932675022 * b);
  const m = Math.cbrt(0.2119034958178251 * r + 0.6806995506452344 * g + 0.1073969535369405 * b);
  const s = Math.cbrt(0.0883024591900564 * r + 0.2817188391361215 * g + 0.6299787016738222 * b);
  return 0.210454268309314 * l + 0.793617774702305 * m - 0.0040720430116193 * s < LIGHT_CUTOFF;
}

/** @param {number} value */
const clampByte = value => Math.round(Math.min(255, Math.max(0, value)));
/** @param {readonly number[]} values */
const hex = values => "#" + values.map(value => clampByte(value).toString(16).padStart(2, "0")).join("");
/** @param {RGB} values */
const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** @param {number} value @param {{at: number, normal: number, max: number}} scale */
function level(value, { at, normal, max }) {
  const strength = value <= at ? value * normal / at : normal + (value - at) * (max - normal) / (100 - at);
  return GUI_COLOR_GAIN * strength;
}

/** @param {RGB} base @param {RGB} color @param {number} change */
function tint(base, color, change) {
  // Normalize soft fills by display luma so a yellow turn is not much louder
  // or quieter than a purple one. Cap the mix for near-isoluminant themes.
  return { color, share: Math.min(0.22, change / Math.max(1, Math.abs(luma(color) - luma(base)))) };
}

/** @param {RGB} base @param {RGB} other @param {number} share @returns {RGB} */
function mix(base, other, share) {
  const part = (/** @type {0 | 1 | 2} */ i) => base[i] + share * (other[i] - base[i]);
  return [part(0), part(1), part(2)];
}

/** @param {RGB} color @returns {RGB} */
function rounded([r, g, b]) { return [clampByte(r), clampByte(g), clampByte(b)]; }

// Keep the TUI's additive mark strengths for stripes, independently
// of the surfaces a GUI control actually paints over.
/** @param {RGB} base @param {MarkLayer[]} parts */
function layered(base, parts) {
  const scale = 1 / Math.max(1, parts.reduce((sum, part) => sum + part.share, 0));
  return base.map((value, i) =>
    value + scale * parts.reduce((sum, part) => sum + part.share * (part.color[i] - value), 0));
}

const linear = Array.from({ length: 256 }, (_, value) => {
  const x = value / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
});
/** @param {RGB} color */
const luminance = ([r, g, b]) => 0.05 + 0.2126 * linear[r] + 0.7152 * linear[g] + 0.0722 * linear[b];

// A single RGB tick corrects quantization without changing the hue family.
/** @param {RGB} color @param {number} target */
function closestLuminance(color, target) {
  let nearest = color;
  let error = Math.abs(luminance(color) - target);
  for (const index of /** @type {const} */ ([0, 1, 2])) {
    for (const offset of [-1, 1]) {
      /** @type {RGB} */
      const candidate = [...color];
      candidate[index] = clampByte(candidate[index] + offset);
      const delta = Math.abs(luminance(candidate) - target);
      if (delta < error) {
        nearest = candidate;
        error = delta;
      }
    }
  }
  return nearest;
}

// Choose the smallest blend that stays visible after rounding to RGB bytes,
// or the closest step when matching the strength of peer colors matters more.
// Direction follows the page appearance; a pale hue or card token may need
// more range in that direction than the token alone can supply.
/** @type {Map<string, string>} */
const blends = new Map();
/** @param {string} parent @param {RGB | undefined} target @param {boolean} dark @param {number} step @param {boolean} [closest] */
function over(parent, target, dark, step, closest = false) {
  if (step <= 0) return parent;
  const base = rgb(parent);
  if (!base) return parent;
  const edge = dark ? 255 : 0;
  /** @type {RGB} */
  let ink = target ? rounded(target) : [edge, edge, edge];
  const baseLight = luminance(base);
  const targetLight = dark ? baseLight * (1 + step) : baseLight / (1 + step);
  const visible = (/** @type {number} */ value) => dark ? value >= targetLight : value <= targetLight;
  const key = `${parent}/${ink}/${dark}/${step}/${closest}`;
  if (blends.has(key)) return blends.get(key);
  if (!visible(luminance(ink))) {
    // Extend the same hue toward neutral ink only as far as necessary.
    for (const strength of [0.25, 0.5, 0.75, 1]) {
      const extended = rounded(mix(ink, [edge, edge, edge], strength));
      if (visible(luminance(extended))) { ink = extended; break; }
    }
  }
  let low = 0, high = 1;
  for (let i = 0; i < 10; i++) {
    const mid = (low + high) / 2;
    if (visible(luminance(rounded(mix(base, ink, mid))))) high = mid;
    else low = mid;
  }
  const choice = rounded(mix(base, ink, high));
  const result = hex(closest ? closestLuminance(choice, targetLight) : choice);
  if (blends.size >= 4096) blends.clear();
  blends.set(key, result);
  return result;
}

/** @param {NativeTheme} theme */
const darkPage = theme => isDark(rgb(theme.background) ?? [255, 255, 255]);

/** @param {NativeTheme & {foreground: string}} theme @param {string} [parent] */
export function rpcRowSurface(theme, parent = theme.background) {
  const dark = darkPage(theme);
  return over(parent, rgb(theme.foreground), dark, dark ? INK_ROW_HOVER_STEP : PAPER_ROW_HOVER_STEP);
}

/** @param {NativeTheme & {foreground: string}} theme @param {string} [parent] */
export function rpcReplySurface(theme, parent = theme.background) {
  const dark = darkPage(theme);
  return over(parent, rgb(theme.foreground), dark, dark ? INK_REPLY_HOVER_STEP : PAPER_REPLY_HOVER_STEP);
}

/** A standalone band steps from the turn; a header steps from its own card.
 * @param {NativeTheme & {foreground: string}} theme
 * @param {string | undefined} parent @param {boolean} onCard
 */
export function rpcActivityBandSurface(theme, parent = theme.background, onCard) {
  if (onCard) return rpcRowSurface(theme, parent);
  const dark = darkPage(theme);
  return over(parent, rgb(theme.foreground), dark, dark ? INK_ACTIVITY_BAND_STEP : PAPER_ACTIVITY_BAND_STEP, true);
}

/** @param {NativeTheme} theme @param {RpcTurnColors} _turn @param {string} [_parent] @param {boolean} [_rowHighlighted] */
export function rpcClockLayers(theme, _turn, _parent = theme.background, _rowHighlighted = false) {
  const dark = darkPage(theme);
  const foreground = rgb(theme.foreground);
  // Use one pill palette on every card and turn, including hover and press.
  const rest = over(theme.background, foreground, dark, dark ? 0.05 : 0.032);
  const hot = over(theme.background, foreground, dark, dark ? 0.12 : 0.08);
  const down = over(theme.background, foreground, dark, dark ? 0.16 : 0.12);
  return { rest, hot, down };
}

const DIVIDER_TINT = {
  double: { darkRest: 0.22, lightRest: 0.16, active: 0.42 },
  shadow: { darkRestStep: 0.315, lightRestStep: 0.247, active: 0.30 },
};
const TURN_RULE_STEP = { dark: 0.40, light: 0.25 };

/** @param {NativeTheme & {muted: string}} theme @param {"shadow" | "double"} style @param {boolean} active */
export function rpcDividerColor(theme, style, active) {
  const page = rgb(theme.background);
  const ink = rgb(theme.muted);
  if (!page || !ink) return theme.muted;
  if (active) return hex(mix(page, ink, DIVIDER_TINT[style].active));
  const dark = isDark(page);
  if (style === "shadow") {
    const { darkRestStep, lightRestStep } = DIVIDER_TINT.shadow;
    return over(theme.background, ink, dark, dark ? darkRestStep : lightRestStep);
  }
  const { darkRest, lightRest } = DIVIDER_TINT.double;
  return hex(mix(page, ink, dark ? darkRest : lightRest));
}

/** Quiet secondary icon at rest; bring back foreground contrast on hover.
 * @param {NativeTheme & {foreground: string, muted: string}} theme
 * @param {boolean} [hovered]
 * @param {boolean} [pressed]
 */
export function rpcActionColor(theme, hovered = false, pressed = false) {
  const base = rgb(theme.background);
  const ink = rgb(theme.foreground);
  if (!base || !ink) return hovered ? theme.foreground : theme.muted;
  const strengths = isDark(base) ? ACTION_INK.dark : ACTION_INK.light;
  return hex(mix(base, ink, pressed ? strengths.pressed : hovered ? strengths.hover : strengths.rest));
}

/** Keep the Paper chevron legible on its hovered row without changing its resting ink.
 * @param {NativeTheme & {foreground: string, muted: string}} theme
 * @param {string} [parent]
 * @param {boolean} [hovered]
 * @param {boolean} [pressed]
 */
export function rpcFoldChevronColor(theme, parent = theme.background, hovered = false, pressed = false) {
  if (!hovered || darkPage(theme)) return rpcActionColor(theme, hovered, pressed);
  return over(parent, rgb(theme.foreground), false, pressed ? PAPER_FOLD_PRESS_STEP : PAPER_FOLD_HOVER_STEP);
}

/** Active Go to or Copy glyph over its painted plate, not the page.
 * @param {NativeTheme & {foreground: string, muted: string}} theme
 * @param {string} plate
 * @param {boolean} [pressed]
 */
export function rpcPlatedActionColor(theme, plate, pressed = false) {
  if (darkPage(theme)) return rpcActionColor(theme, true, pressed);
  return over(plate, rgb(theme.foreground), false, pressed ? 5.6 : 5.2);
}

/** Secondary action plates over the actual row surface.
 * @param {NativeTheme & {foreground: string}} theme @param {string} [parent]
 */
export function rpcActionLayers(theme, parent = theme.background) {
  const dark = darkPage(theme);
  const ink = rgb(theme.foreground);
  const hot = over(parent, ink, dark, dark ? INK_ACTION_HOVER_STEP : 0.105);
  const down = dark ? over(parent, ink, true, 0.40) : over(hot, ink, false, 0.132);
  return { hot, down };
}

/** A native code chip needs a visible step from the surface actually behind it.
 * @param {NativeTheme & {foreground: string}} theme
 * @param {string} parent
 */
export function rpcMarkdownCodeSurface(theme, parent) {
  const dark = darkPage(theme);
  return over(parent, rgb(theme.foreground), dark, dark ? 0.13 : 0.06);
}

/** Keep bold reasoning ink secondary without sacrificing text contrast.
 * @param {NativeTheme & {muted: string}} theme
 * @param {string} [parent]
 * @returns {`#${string}`}
 */
export function rpcReasoningColor(theme, parent = theme.background) {
  return /** @type {`#${string}`} */ (over(parent, rgb(theme.muted), darkPage(theme), 3.65));
}

/** Keep status hue without letting a dot outrank metadata.
 * @param {{muted: string}} theme @param {string} [status]
 */
export function rpcStatusColor(theme, status) {
  const metadata = rgb(theme.muted);
  const ink = status && rgb(status);
  return metadata && ink ? hex(mix(metadata, ink, 0.22)) : theme.muted;
}

/** A signal such as a running dot or a prompt: clearly hued, but still tied to the text ink so it never shouts.
 * @param {{foreground: string, muted: string}} theme @param {string} [signal]
 */
export function rpcSignalColor(theme, signal) {
  const ink = rgb(theme.foreground);
  const hue = signal && rgb(signal);
  return ink && hue ? hex(mix(ink, hue, 0.62)) : theme.muted;
}

/** Notice ink keeps the theme's severity hue without mixing it with foreground text.
 * @param {{muted: string}} theme @param {string} [signal]
 */
export function rpcNoticeSignalColor(theme, signal) {
  const muted = rgb(theme.muted);
  const hue = signal && rgb(signal);
  return muted && hue ? hex(mix(hue, muted, 0.2)) : theme.muted;
}

/** A failed tool uses the theme's error hue as a soft fill over its turn.
 * @param {{background: string, danger?: string, error?: string, ansi1?: string}} theme
 * @param {string} [parent]
 */
export function rpcToolErrorSurface(theme, parent = theme.background) {
  const base = rgb(parent) ?? rgb(theme.background);
  const error = rgb(theme.danger ?? theme.error ?? theme.ansi1);
  return base && error ? hex(mix(base, error, isDark(base) ? 0.18 : 0.12)) : parent;
}

/** Keep a card distinct over the actual row beneath it, including on hover.
 * @param {NativeTheme} theme @param {string} [color] @param {string} [parent]
 */
export function rpcCardSurface(theme, color, parent = theme.background) {
  const dark = darkPage(theme);
  return over(parent, color && rgb(color), dark, dark ? 0.13 : 0.075);
}

// HSV supplies a low-saturation turn tint at the surface's brightness.
/** @param {RGB} color @returns {[number, number, number]} */
function toHsv([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
  let hue = 0;
  if (delta) {
    if (max === r) hue = ((g - b) / delta + 6) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
    hue /= 6;
  }
  return [hue, max ? delta / max : 0, max];
}

/** @param {number} hue @param {number} saturation @param {number} value @returns {RGB} */
function fromHsv(hue, saturation, value) {
  const sector = Math.floor(hue * 6), fraction = hue * 6 - sector;
  const p = value * (1 - saturation), q = value * (1 - fraction * saturation), t = value * (1 - (1 - fraction) * saturation);
  const colors = [[value, t, p], [q, value, p], [p, value, t], [p, q, value], [t, p, value], [value, p, q]];
  return /** @type {RGB} */ (colors[sector % 6].map(channel => channel * 255));
}

// Keep role identity in the base, and the turn hue a hint rather than a fill.
const BUBBLE_USER_HUE = 0.59;
const BUBBLE_USER_SATURATION = 0.16;
// Dark backgrounds can already be blue-gray; a stronger source preserves role identity after blending.
const BUBBLE_USER_DARK_SATURATION = 0.6;
const BUBBLE_TURN_SATURATION = 0.18;
const BUBBLE_TURN_SHARE = 0.10;

/**
 * A role-specific theme-derived or configured surface with a subtle turn tint.
 * @param {NativeTheme & {foreground: string, accent?: string}} theme
 * @param {number} turn @param {"user" | "assistant"} role
 * @param {{turns?: boolean, userBubbleColor?: string, agentBubbleColor?: string}} preferences
 * @returns {string}
 */
export function rpcBubbleSurface(theme, turn, role, preferences) {
  const background = rgb(theme.background);
  if (!background) return theme.background;
  const dark = isDark(background);
  const configured = role === "user" ? preferences.userBubbleColor : preferences.agentBubbleColor;
  const custom = configured && configured !== "auto" ? rgb(configured) : undefined;
  const value = toHsv(background)[2];
  const userValue = dark ? Math.min(1, value + 0.12) : Math.max(0, value - 0.12);
  // Remove a dark page's own blue cast so it does not disguise the user's blue bubble.
  const gray = (background[0] + background[1] + background[2]) / 3;
  /** @type {RGB} */
  const neutralBackground = dark ? [gray, gray, gray] : background;
  const neutral = mix(neutralBackground, rgb(theme.foreground) ?? (dark ? [255, 255, 255] : [0, 0, 0]), 0.065);
  const base = custom ?? (role === "user" ? fromHsv(BUBBLE_USER_HUE, dark ? BUBBLE_USER_DARK_SATURATION : BUBBLE_USER_SATURATION, userValue) : neutral);
  const hueColor = turn > 0 && preferences.turns !== false
    ? (dark ? DARK_HUES : LIGHT_HUES)[((turn - 1) * TURN_STRIDE) % DARK_HUES.length] : undefined;
  /** @param {RGB} color */
  const applyTurn = color => {
    if (!hueColor) return color;
    const hue = toHsv(hueColor)[0];
    const tint = fromHsv(hue, BUBBLE_TURN_SATURATION, toHsv(color)[2]);
    return mix(color, tint, BUBBLE_TURN_SHARE);
  };
  const surface = applyTurn(base);
  if (role !== "user" || custom) return hex(surface);

  // Match the assistant's contrast to the page while keeping the user's blue hue.
  const pageLight = luminance(rounded(background));
  const agentLight = luminance(rounded(applyTurn(neutral)));
  const step = dark ? agentLight / pageLight - 1 : pageLight / agentLight - 1;
  return over(theme.background, rounded(surface), dark, step, true);
}

/** Compose the native tint layers against the active Herdr theme.
 * @param {number} turn @param {NativeTheme} theme @param {TurnPreferences} preferences
 * @param {boolean} [hovered] @returns {RpcTurnColors}
 */
export function rpcTurnColors(turn, theme, preferences, hovered = false) {
  if (turn <= 0 || !preferences.turns) return {};
  const base = rgb(theme.background);
  if (!base) return {};
  const dark = isDark(base);
  const hues = dark ? DARK_HUES : LIGHT_HUES;
  const hue = hues[((turn - 1) * TURN_STRIDE) % hues.length];
  const stripe = { color: hue, share: level(preferences.turnStripeMix, GUI_MIX.stripe) / 100 };
  const stripeUnder = [];
  /** @type {RpcTurnColors} */
  const result = {};
  const background = level(preferences.turnBackgroundMix, GUI_MIX.fill);
  if (preferences.turnBackground && background > 0) {
    stripeUnder.push(tint(base, hue, background));
    result.tint = over(theme.background, hue, dark, (dark ? 0.075 : 0.055) * background / 1.68);
    result.fill = result.tint;
  }
  const hover = level(preferences.turnHoverMix, GUI_MIX.hover);
  if (hovered && preferences.turnHover && hover > 0) {
    const chosen = preferences.turnHoverColor === "turn" ? hue : rgb(preferences.turnHoverColor);
    const hoverHue = mix(chosen ?? hue, hue, HOVER_HUE_SHARE);
    stripeUnder.push(tint(base, hoverHue, hover));
    const target = dark ? mix([112, 112, 112], mix(hoverHue, hue, 0.75), 0.36) : hoverHue;
    const step = dark ? INK_TURN_HOVER_STEP : PAPER_TURN_HOVER_STEP;
    result.fill = over(result.tint ?? theme.background, target, dark, step * hover / 3.42);
  }
  if (preferences.turnClock && preferences.turnClockMix > 0) {
    result.clock = { hue, strength: level(preferences.turnClockMix, GUI_MIX.clock) / GUI_COLOR_GAIN };
  }
  if (preferences.turnStripe !== "off") {
    const mark = preferences.turnStripe === "block" ? "stripe" : "line";
    result[mark] = hex(layered(base, [...stripeUnder, stripe]));
  }
  // The rule sits between turns: keep its hue, but normalize against the page
  // so every turn has a divider of the same visual strength.
  if (preferences.turnSeparator) {
    result.rule = over(theme.background, hue, dark, dark ? TURN_RULE_STEP.dark : TURN_RULE_STEP.light, true);
  }
  return result;
}
