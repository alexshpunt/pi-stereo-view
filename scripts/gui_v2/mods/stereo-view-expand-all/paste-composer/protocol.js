// What the composer mod and the Pi extension agree on, as plain functions with no Herdr imports, so
// the extension's tests can load it. Keep the markers in sync with src/envelope.ts and src/control.ts,
// and STATE_LABEL with src/composer-state.ts (a test checks all three).

/** The original context ring uses 5% arc steps and Pi warning thresholds. */
export function contextRing(context) {
  if (!context) return null;
  const percent = context.percent;
  if (percent === null || percent === undefined) return { step: 0, level: "none" };
  const step = Math.min(100, Math.max(0, Math.round(percent / 5) * 5));
  return { step, level: percent > 90 ? "error" : percent > 70 ? "warning" : "normal" };
}

/** The terminal label the extension writes the composer's state to. */
export const STATE_LABEL = "herdr.composer.state";
/** The label the composer refreshes while it is on screen. */
export const COMPOSER_LABEL = "herdr.composer";
/**
 * The label the composer writes its field to, one JSON object `{seq, text}` (see `draftLabel`); the
 * extension follows it and copies the text into Pi's own editor. Far faster than pasting a request.
 */
export const DRAFT_LABEL = "herdr.composer.draft";

/** The label the composer writes every other request to, one JSON object `{id, request}` (see `requestLabel`). */
export const REQUEST_LABEL = "herdr.composer.request";
/** A timestamp from a user focus or edit event; no clipboard read until a paste request. */
export const CLIPBOARD_INTENT_LABEL = "herdr.composer.clipboard-intent";
/** The longest label value the composer writes; a longer field goes the slow way, as a pasted request. */
export const DRAFT_LABEL_MAX = 24_000;
/** The block that tells the extension which files ride with the message. */
export const ATTACH_OPEN = "<pi-agent-paste-attachments>";
export const ATTACH_CLOSE = "</pi-agent-paste-attachments>";
/** The block that carries a request to the extension. */
export const CONTROL_OPEN = "<pi-agent-paste-control>";
export const CONTROL_CLOSE = "</pi-agent-paste-control>";
const VIEW_ACTIONS = new Set(["pageup", "pagedown", "home", "end", "search", "dialog-focus"]);

const PI_VIEW_ACTIONS = {
  "tui.altScreen.pageUp": "pageup",
  "tui.altScreen.pageDown": "pagedown",
  "tui.altScreen.top": "home",
  "tui.altScreen.bottom": "end",
};

/** Map Pi's configured navigation actions to the view. */
export function viewActionForPiKey(id) {
  return Object.hasOwn(PI_VIEW_ACTIONS, id) ? PI_VIEW_ACTIONS[id] : undefined;
}

/** Address a navigation command to a single Stereo View pane. */
export function composerViewCommand(pane, action) {
  if (typeof pane !== "string" || !pane || !VIEW_ACTIONS.has(action)) return undefined;
  return `stereo-view.composer:${encodeURIComponent(pane)}:${action}`;
}

/**
 * Herdr gives the keyboard of a GUI pane to its view, not to the composer footer. The view hands it on with
 * this command, addressed to one pane (a mod command reaches every shown copy of the mod).
 */
export function composerFieldCommand(pane) {
  if (typeof pane !== "string" || !pane) return undefined;
  return `paste-composer.field:${encodeURIComponent(pane)}:focus`;
}

/** Accept a field command only when it names this exact pane and a known action. */
export function composerFieldRoute(command, pane) {
  if (typeof command !== "string" || typeof pane !== "string") return undefined;
  const parts = command.split(":");
  if (parts.length !== 3 || parts[0] !== "field" || parts[2] !== "focus") return undefined;
  try {
    return decodeURIComponent(parts[1]) === pane ? "focus" : undefined;
  } catch {
    return undefined;
  }
}

/** The field has the keyboard whenever Pi's editor does, in the pane the person works in. */
export function fieldTakesKeyboard({ piShown, editorFocused, focusedTerminal, terminal }) {
  return piShown === true && editorFocused !== false && !!terminal && focusedTerminal === terminal;
}

/** A GUI pane view hides the terminal; legacy composer layouts have no view field. */
export function paneUsesHiddenTerminal(pane) {
  return pane?.view === "gui";
}

/**
 * The view to ask Herdr to write to the terminal's `herdr.view` label. A pane that was never switched has no
 * label and shows the default view; Pi then reports no view, and a GUI entry waits for Pi to name it for ever.
 * Only a Pi that already reports state (`rev`) but no view needs it; a legacy layout has no pane view at all.
 */
export function paneViewToConfirm({ paneView, state }) {
  if (paneView !== "gui" && paneView !== "tui") return undefined;
  if (typeof state?.rev !== "number" || state.view !== undefined) return undefined;
  return paneView;
}

/**
 * Reconcile one GUI entry only after Pi has observed the matching switch.
 * @param {{current: string, baseline?: string, touched?: boolean, state?: {editorText?: string, editorTextRetained?: boolean, view?: string, viewEpoch?: number, viewInstance?: string}, minEpoch?: number, instance?: string, uncertain?: boolean}} input
 */
export function viewDraftOutcome({ current, baseline = undefined, touched = false, state, minEpoch = -1, instance = undefined, uncertain = false }) {
  if (baseline !== undefined || uncertain) {
    const reloaded = instance && state?.viewInstance && instance !== state.viewInstance;
    if (state?.view !== "gui" || typeof state.viewEpoch !== "number" || (!reloaded && state.viewEpoch <= minEpoch)) return { kind: "wait" };
  }
  if (state?.editorTextRetained === true) return { kind: "retained" };
  if (typeof state?.editorText !== "string") return { kind: "wait" };
  if (uncertain) return current === state.editorText ? { kind: "keep" } : { kind: "conflict", text: state.editorText };
  if (baseline !== undefined) {
    if (current !== baseline) {
      return state.editorText !== baseline && state.editorText !== current
        ? { kind: "conflict", text: state.editorText }
        : { kind: "keep" };
    }
    return { kind: "apply", text: state.editorText };
  }
  return current === "" && !touched ? { kind: "apply", text: state.editorText } : { kind: "keep" };
}

/**
 * The text that `hc send` pastes into Pi: the attachment block, then the message. Without files the
 * message goes as it is, unless `always` is set: the extension takes the clipboard attachments it staged
 * only for a message that comes in an envelope, so a composer that shows staged chips sets it.
 * @param {string} text
 * @param {string[]} files
 * @param {boolean} [always]
 * @param {number} [draftSeq]
 */
export function envelope(text, files, always = false, draftSeq = undefined) {
  if (files.length === 0 && !always && draftSeq === undefined) return text;
  const lines = [...(draftSeq === undefined ? [] : [`<pi-agent-paste-draft-seq>${draftSeq}</pi-agent-paste-draft-seq>`]), ...files];
  return `${ATTACH_OPEN}\n${lines.join("\n")}\n${ATTACH_CLOSE}\n${text}`;
}

/** Retry until Pi returns a result, even when the label write itself succeeded. */
export function nativeEditNeedsRetry(pending, now) {
  return Boolean(pending && !pending.sending && !pending.applied && !pending.acking && !pending.retained && !pending.conflict && typeof pending.retryAt === "number" && now >= pending.retryAt);
}

/** Preserve both versions when a field changed during a native editor action. */
export function mergeNativeEditConflict(restored, current) {
  return [restored, current].filter((value) => value !== "").join("\n\n");
}

/** Require a newer state with the handoff removed before releasing the field. */
export function nativeEditAcknowledged(pending, state) {
  return Boolean(pending?.applied && pending.ackSent && typeof pending.resultRev === "number" &&
    typeof state?.rev === "number" && state.rev > pending.resultRev && state.nativeEdit?.id !== pending.id);
}

/** After a composer reload, an unacknowledged result can be adopted into an empty field. */
export function recoverNativeEdit(pending, result, lastAck) {
  if (pending || !result || result.id === lastAck || typeof result.id !== "string") return pending;
  if (typeof result.text !== "string" && typeof result.error !== "string") return pending;
  return { id: result.id, original: "", acking: false, conflict: false };
}

/** Check whether a native-editor result belongs to the still-unmodified field. */
export function nativeEditOutcome(pending, result, current) {
  if (!pending || result?.id !== pending.id) return { kind: "wait" };
  if (typeof result.error === "string") return { kind: result.retained === true ? "retained" : "error", error: result.error };
  if (typeof result.text !== "string") return { kind: "wait" };
  return current === pending.original ? { kind: "apply", text: result.text } : { kind: "conflict", text: result.text };
}

/** A dequeue request carries a full draft and must not fall back to terminal paste. */
export function nativeEditRequestLabel(supported, id, request) {
  return providerRequestLabel(supported, id, request);
}

/** Provider requests carry a full draft: never paste one into a terminal as a size fallback. */
export function providerRequestLabel(supported, id, request) {
  return supported ? requestLabel(id, request) : undefined;
}

/** A forced Tab applies one result only when it belongs to the unchanged draft and none were omitted. */
export function singleExplicitCompletion(pending, completion, key) {
  if (!pending || pending.key !== key || completion?.id !== pending.id || completion.omitted !== 0 || completion.items.length !== 1) return undefined;
  return completion.items[0];
}

/** The value of the draft label for the field's text: one line of JSON, or undefined when it is too long for a label. */
export function draftLabel(seq, text) {
  const value = JSON.stringify({ seq, text });
  return value.length <= DRAFT_LABEL_MAX ? value : undefined;
}

/** The value of the request label: one line of JSON with an `id` that is new for every write, or undefined when it is too long for a label. */
export function requestLabel(id, request) {
  const value = JSON.stringify({ id, request });
  return value.length <= DRAFT_LABEL_MAX ? value : undefined;
}

/** The text that `hc send` pastes into Pi for a request that is not a message. */
export function control(request) {
  return `${CONTROL_OPEN}${JSON.stringify(request)}${CONTROL_CLOSE}`;
}

/**
 * Whether pasted text might be files or URLs only (every line starts like a path or an address). The
 * extension decides, on Pi's machine, which lines are existing files; the text itself is never changed.
 */
export function stageable(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
  return lines.length > 0 && lines.every((line) => /^["']?(https?:\/\/|file:\/\/|~[\/\\]|\/|[A-Za-z]:[\\/]|\\\\)/i.test(line));
}

/** Pi's key syntax (`ctrl+shift+p`, `pageUp`) as the app's keystroke (`ctrl-shift-p`, `pageup`). */
export function piKeyToKeystroke(key) {
  return key.toLowerCase().replace(/\+/g, "-");
}

/** Pi's key syntax as the name `hc keys` takes. */
export function piKeyToHc(key) {
  return key.replace(/(^|\+)escape$/i, "$1esc");
}

/** Commands matching what follows the slash: names that start with it first, then names that contain it. */
export function slashMatches(value, commands) {
  const match = /^\/([^\s]*)$/.exec(value);
  if (!match) return null;
  const query = match[1].toLowerCase();
  const starts = commands.filter((c) => c.name.toLowerCase().startsWith(query));
  const contains = commands.filter((c) => !c.name.toLowerCase().startsWith(query) && c.name.toLowerCase().includes(query));
  return [...starts, ...contains];
}

/** Token counts as Pi's footer writes them: 950, 1.2k, 12k, 1.2M. */
export function tokenCount(count) {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

/**
 * The label words an extension writes into its status that have an icon instead (the speed that
 * `@arhen/pi-core-tps-stats` sets reads `eff 28 t/s | 3,2s ttft`), with the icon's file name and its tooltip.
 */
export const STATUS_LABELS = {
  eff: { icon: "zap", tooltip: "Effective speed: output tokens per second, prefill included" },
  ttft: { icon: "timer", tooltip: "Time to first token" },
};

/**
 * A status as segments split at its `|`. A segment that holds a label word (see STATUS_LABELS) loses the word
 * and gets its icon, drawn in front of the value: `eff 28 t/s | 3,2s ttft` becomes a bolt with `28 t/s` and
 * a timer with `3,2s`. Other segments stay as runs.
 */
export function statusSegments(runs) {
  const segments = [[]];
  for (const run of runs) {
    run.text.split("|").forEach((part, i) => {
      if (i > 0) segments.push([]);
      if (part !== "") segments[segments.length - 1].push({ ...run, text: part });
    });
  }
  return segments
    .map((segment) => {
      const at = segment.findIndex((run) => Object.hasOwn(STATUS_LABELS, run.text.trim()));
      const label = at === -1 ? undefined : STATUS_LABELS[segment[at].text.trim()];
      const rest = segment.filter((_, i) => i !== at).map((run) => ({ ...run }));
      if (rest[0]) rest[0].text = rest[0].text.replace(/^ +/, "");
      if (rest.length > 0) rest[rest.length - 1].text = rest[rest.length - 1].text.replace(/ +$/, "");
      const runsLeft = rest.filter((run) => run.text !== "");
      return { icon: label?.icon, tooltip: label?.tooltip, color: at === -1 ? undefined : segment[at].color, runs: runsLeft };
    })
    .filter((segment) => segment.runs.length > 0);
}

/** The file of each provider's mark in `providers/` (without `.svg`); a provider with none gets a letter. */
export const PROVIDER_ICONS = {
  anthropic: "anthropic",
  openai: "openai",
  "openai-codex": "openai",
  deepseek: "deepseek",
  "github-copilot": "githubcopilot",
  openrouter: "openrouter",
  mistral: "mistralai",
  google: "google",
  "google-gemini-cli": "google",
  "kimi-coding": "kimi",
  moonshotai: "kimi",
  "moonshotai-cn": "kimi",
  minimax: "minimax",
  "minimax-cn": "minimax",
  opencode: "opencode",
  "opencode-go": "opencode",
  "vercel-ai-gateway": "vercel",
};

/** The mark file of a provider, or null. */
export function providerIcon(provider) {
  return Object.hasOwn(PROVIDER_ICONS, provider) ? PROVIDER_ICONS[provider] : null;
}

/** The rows of the session block of the bubble: `[label, value]`. */
export function sessionRows(stats) {
  if (!stats) return [];
  const prompt = stats.input + stats.cacheRead + stats.cacheWrite;
  return [
    ["Input", tokenCount(stats.input)],
    ["Output", tokenCount(stats.output)],
    ["Cache read", tokenCount(stats.cacheRead)],
    ["Cache write", tokenCount(stats.cacheWrite)],
    ["Cache hit", prompt > 0 ? `${((stats.cacheRead / prompt) * 100).toFixed(1)}%` : "n/a"],
    ["Cost", stats.costKnown ? `$${stats.cost.toFixed(2)}` : "n/a"],
    ["Responses", String(stats.responses)],
  ];
}

/**
 * Whether a terminal's foreground program is Pi (`foreground` is what `hc get` reports: `{ name, argv }`).
 * The composer is only for Pi: in a shell, or any other program, the pane has no input of ours. Unknown
 * (no foreground reported) counts as Pi, so an app that does not report it keeps the composer.
 */
export function runsPi(foreground) {
  if (!foreground || typeof foreground !== "object") return true;
  const words = [foreground.name, ...(Array.isArray(foreground.argv) ? foreground.argv : [])].filter((w) => typeof w === "string");
  if (words.length === 0) return true;
  return words.some((word) => {
    if (word.includes("pi-coding-agent")) return true;
    const base = word.split(/[\\/]/).pop() ?? "";
    return /^pi(\.(js|mjs|cjs|exe|cmd))?$/i.test(base);
  });
}

/** The provider of a model id `provider/model`; the whole id when it has no slash. */
export function providerOf(id) {
  const slash = id.indexOf("/");
  return slash === -1 ? id : id.slice(0, slash);
}

/** The providers of a model list in order of first appearance, with how many models each has. */
export function providersOf(models) {
  const counts = new Map();
  for (const m of models) counts.set(providerOf(m.id), (counts.get(providerOf(m.id)) ?? 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count }));
}

/** The `@path` being typed at the end of the text, or null. */
export function atPrefix(value) {
  const match = /(?:^|\s)@([^\s]*)$/.exec(value);
  return match ? match[1] : null;
}

/** Step through the history: from `at` (-1 is the draft) by `step`; null when there is nowhere to go. */
export function historyStep(history, at, step) {
  if (history.length === 0) return null;
  const from = at === -1 ? history.length : at;
  if (at === -1 && step > 0) return null;
  const next = from + step;
  if (next < 0) return null;
  return next >= history.length ? -1 : next;
}

function channel(hex, from) {
  return Number.parseInt(hex.slice(from, from + 2), 16) / 255;
}

function luminance(color) {
  const hex = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(color)?.[1];
  if (!hex) return undefined;
  const lin = (v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(channel(hex, 0)) + 0.7152 * lin(channel(hex, 2)) + 0.0722 * lin(channel(hex, 4));
}

/** WCAG contrast ratio of two `#rrggbb` colours (an alpha suffix is ignored); undefined for anything else. */
export function contrastRatio(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  if (la === undefined || lb === undefined) return undefined;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** The least contrast text needs against its background (WCAG AA for normal text). */
export const TEXT_CONTRAST = 4.5;
const TEXT_BACKGROUNDS = ["background", "surface", "popover", "raised"];

/**
 * The theme with a `dim` colour that secondary text can be read in: `dim` as it is when it reaches
 * 4.5:1 on every colour the composer draws on, else `muted`, else `foreground`. A theme that lacks one of
 * the colours is returned as it is.
 */
export function readableTheme(theme) {
  const grounds = TEXT_BACKGROUNDS.map((name) => theme?.[name]).filter((color) => luminance(color) !== undefined);
  if (grounds.length === 0 || luminance(theme.dim) === undefined) return theme;
  const reads = (color) => grounds.every((ground) => (contrastRatio(color, ground) ?? 0) >= TEXT_CONTRAST);
  const dim = [theme.dim, theme.muted, theme.foreground].find((color) => luminance(color) !== undefined && reads(color));
  return dim === undefined || dim === theme.dim ? theme : { ...theme, dim };
}

const RPC_DARK_SURFACE_CONTRAST = 1.12;
const RPC_DARK_BORDER_CONTRAST = { rest: 1.18, focus: 1.33 };
const RPC_ATTACH_CONTRAST = { rest: 3.2, hover: 5.5 };
const RPC_DISABLED_CONTRAST = 1.9;

function mixRgb(base, ink, share) {
  const pattern = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i;
  const from = pattern.exec(base)?.[1];
  const toward = pattern.exec(ink)?.[1];
  if (!from || !toward) return undefined;
  return "#" + [0, 2, 4].map(i => {
    const value = 255 * (channel(from, i) * (1 - share) + channel(toward, i) * share);
    return Math.round(value).toString(16).padStart(2, "0");
  }).join("");
}

/** A theme overlay for accents, including on Paper and Ink. */
export function composerTint(base, ink, share) {
  return mixRgb(base, ink, share) ?? base;
}

/** Blend theme ink onto a surface just far enough for the next contrast step. */
function contrastTone(base, ink, target) {
  const available = contrastRatio(base, ink);
  if (available === undefined || available < target) return ink;
  let low = 0, high = 1;
  for (let i = 0; i < 10; i += 1) {
    const middle = (low + high) / 2;
    if (contrastRatio(base, mixRgb(base, ink, middle)) >= target) high = middle; else low = middle;
  }
  return mixRgb(base, ink, high) ?? ink;
}

/** GUI v2 draws a single frame and keeps disabled Send quieter than Attach. */
export function rpcComposerPalette(theme, focused) {
  const { background, raised, surface, foreground, hover, input } = theme;
  const dark = (luminance(background) ?? 1) < (luminance(foreground) ?? 0);
  const fill = dark ? contrastTone(background, foreground, RPC_DARK_SURFACE_CONTRAST) : raised ?? surface;
  const border = dark
    ? contrastTone(fill, foreground, focused ? RPC_DARK_BORDER_CONTRAST.focus : RPC_DARK_BORDER_CONTRAST.rest)
    : (focused ? input : undefined) ?? theme.border;
  return {
    fill,
    border,
    attach: contrastTone(fill, foreground, RPC_ATTACH_CONTRAST.rest),
    attachHover: contrastTone(hover ?? fill, foreground, RPC_ATTACH_CONTRAST.hover),
    disabled: contrastTone(fill, foreground, RPC_DISABLED_CONTRAST),
  };
}
