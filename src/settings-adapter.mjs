// Settings adapter for Herdr Settings (Pierdr settings service contract v1, docs/settings-service in the pierdr repository).
//
// Stereo View keeps its saved display choices in `<agent dir>/transcript.json`, global only. The live Pi watches that
// file and applies a change within a quarter of a second, in the TUI and in GUI v2 alike, so every row is `live`.
// This adapter edits only the keys it lists and keeps every other key. It never edits session-only values (mode, zoom)
// or the arrangement that the panes set by dragging (side, widths, layout, activity gap).
//
// Plain data on purpose, no imports from `src/preferences.ts`: the host runs this file with plain Node. The test
// `test/settings-adapter.test.ts` checks every default and every accepted value against `loadPreferences`.
import path from "node:path";

const choice = (value, label, description) => ({ value, label, ...(description ? { description } : {}) });
const SCOPES = ["global"];

/**
 * `store` converts between the value shown in Settings and the value saved in transcript.json:
 * `toStored(value)` and `fromStored(saved)`; the latter returns `undefined` for a saved value Stereo View rejects.
 * `fallback` is the value of a row whose key is missing, as `loadPreferences` resolves it.
 */
const identity = { toStored: value => value, fromStored: saved => saved };
const flag = (on, off) => ({ toStored: value => value === on, fromStored: saved => typeof saved === "boolean" ? (saved ? on : off) : undefined });

const bool = (id, label, description, def) => ({ id, label, description, type: "boolean", default: def, ...identity, isValid: saved => typeof saved === "boolean" });
const percent = (id, label, description, def) => ({ id, label, description, type: "number", integer: true, min: 1, max: 100, step: 1, unit: "%", default: def, ...identity, isValid: saved => Number.isInteger(saved) && saved >= 1 && saved <= 100 });
const option = (id, label, description, def, choices, store = identity) => ({ id, label, description, type: "enum", choices, default: def, ...store, isValid: saved => store.fromStored(saved) !== undefined });

const GROUPS = [
  { id: "broker", title: "GUI v2 broker", advanced: true, rows: [
    bool("sharedBroker", "Shared broker", "Use one broker for newly started GUI v2 panes. Existing panes keep their current broker.", true),
  ] },
  { id: "blocks", title: "Blocks", rows: [
    bool("advancedRendering", "Advanced rendering", "Render rich Markdown blocks and supported live pages.", false),
    bool("showTimestamps", "Block clocks", "Show a clock alongside each entry.", true),
    bool("showCopyButtons", "Copy buttons", "Show a Copy action on each block.", true),
    option("buttonStyle", "Button labels", "Use words or outline icons for actions.", "text", [choice("text", "Words"), choice("icons", "Icons")]),
    bool("showModelUsage", "Model usage", "Show model tokens and estimated cost with the clock.", false),
    ...[["userBubbleColor", "User bubble color"], ["agentBubbleColor", "Agent bubble color"]].map(([id, label]) => ({
      id, label, description: "Use auto for the theme or enter a #rrggbb color. Each turn adds its hue.", type: "string", pattern: "^(auto|#[0-9a-fA-F]{6})$", maxLength: 7, default: "auto",
      toStored: value => value.toLowerCase(), fromStored: saved => saved, isValid: saved => saved === "auto" || (typeof saved === "string" && /^#[0-9a-f]{6}$/i.test(saved)),
    })),
  ] },
  { id: "activity", title: "History tools", rows: [
    option("compactTools", "Finished tool calls", "Choose how much a completed call shows.", "compact", [choice("compact", "One line"), choice("full", "Full")], flag("compact", "full")),
    option("groupTools", "Repeated tool calls", "Combine adjacent calls to the same tool.", "group", [choice("group", "Merge"), choice("separate", "Separate")], flag("group", "separate")),
    option("nestedTree", "Codemode calls", "Show the calls a tool made, such as Codemode's, as a tree or display the raw output.", "tree", [choice("tree", "Tree"), choice("raw", "Raw output")], flag("tree", "raw")),
    option("liveWorkGroup", "Live work group (GUI v2)", "Choose whether live work is shown in Conversation.", "hidden", [choice("hidden", "Hidden"), choice("shown", "Shown"), choice("shown-then-hides", "Shown then hides")], {
      ...identity, fromStored: saved => ["hidden", "shown", "shown-then-hides"].includes(saved) ? saved : undefined,
    }),
    option("openedWorkView", "Opened work view (GUI v2)", "Choose how an opened work group is displayed.", "window", [choice("window", "Window"), choice("whole", "Whole"), choice("strip", "Strip")], {
      ...identity, fromStored: saved => ["window", "whole", "strip"].includes(saved) ? saved : undefined,
    }),
    option("streamTools", "Running tool calls", "Choose how much a live call shows before it folds.", "full", [choice("full", "Full"), choice("compact", "One line")], flag("full", "compact")),
    { id: "streamDelay", label: "Fold finished calls after", description: "Seconds before a finished live call folds.", type: "number", integer: true, min: 1, max: 300, step: 1, unit: "s", default: 5, ...identity, isValid: saved => Number.isInteger(saved) && saved >= 1 && saved <= 300 },
    bool("showToolDurations", "Tool durations", "Show each call's elapsed time.", false),
  ] },
  { id: "layout", title: "Layout", advanced: true, rows: [
    // Saved as `null` (grow to half of the history area) or a whole number of rows.
    { id: "chatHeight", label: "Conversation height", description: "A fixed height in rows; 0 grows with the messages.", type: "number", integer: true, min: 0, max: 240, step: 1, unit: "rows", default: 0,
      toStored: value => value === 0 ? null : value, fromStored: saved => saved === null ? 0 : saved, isValid: saved => saved === null || (Number.isInteger(saved) && saved >= 1 && saved <= 240) },
    bool("showToolbar", "Show toolbar", "Display Stereo View actions.", true),
    option("showPaneHeaders", "Show pane headers", "Show, hide or adapt pane headers to their height.", "on", [choice("on", "On"), choice("off", "Off"), choice("auto", "Auto")], {
      toStored: value => value === "on" ? true : value === "off" ? false : "auto",
      fromStored: saved => saved === true ? "on" : saved === false ? "off" : saved === "auto" ? "auto" : undefined,
    }),
    { id: "autoPaneHeaderRows", label: "Auto header threshold", description: "Minimum pane height, in rows, for headers in Auto mode.", type: "number", integer: true, min: 1, step: 1, unit: "rows", default: 32, ...identity, isValid: saved => Number.isSafeInteger(saved) && saved > 0 },
    option("piWindows", "Pi pickers in split", "Choose where Pi's built-in pickers, such as the session tree, appear.", "combined", [choice("combined", "Full screen"), choice("maximize", "Maximize History"), choice("inline", "Inside History")]),
  ] },
  { id: "turns", title: "Turns", advanced: true, rows: [
    bool("turns", "Color each turn", "Use a distinct soft tint for each turn.", true),
    bool("turnClock", "Tint clocks", "Use the turn's color behind its clock in the terminal view only. GUI v2 time pills are neutral.", true),
    percent("turnClockMix", "Clock tint strength", "Blend the turn color into the clock in the terminal view only. GUI v2 time pills are neutral.", 10),
    bool("guiTurnStripe", "Show left stripe in GUI v2", "Show the turn marker in GUI v2.", false),
    option("turnStripe", "Left stripe", "Choose the shape of the turn marker.", "block", [choice("block", "Block"), choice("line", "Line"), choice("off", "Off")]),
    option("turnStripeWidth", "Block stripe width", "Set the width of the block marker in GUI v2.", "7", [2, 3, 4, 5, 6, 7, 8].map(width => choice(String(width), `${width} DIP`)), {
      toStored: value => Number(value),
      fromStored: saved => [2, 3, 4, 5, 6, 7, 8].includes(saved) ? String(saved) : undefined,
    }),
    percent("turnStripeMix", "Stripe strength", "Blend the turn color into the stripe.", 20),
    bool("turnBackground", "Tint blocks", "Use a soft turn tint behind entries.", false),
    percent("turnBackgroundMix", "Block tint strength", "Set the blend amount for tinted blocks.", 8),
    bool("turnSeparator", "Line between turns", "Show a fine separator between turns in the terminal view.", true),
    bool("turnHover", "Highlight turn on hover", "Highlight the matching turn in both panels.", true),
    percent("turnHoverMix", "Hover strength", "Set the highlight blend amount.", 10),
    { id: "turnHoverColor", label: "Hover color", description: "A hex color such as #808080, or turn to use each turn's own tint.", type: "string", pattern: "^(turn|#[0-9a-fA-F]{6})$", maxLength: 7, default: "#808080",
      toStored: value => value.toLowerCase(), fromStored: saved => saved, isValid: saved => saved === "turn" || (typeof saved === "string" && /^#[0-9a-f]{6}$/i.test(saved)) },
    option("goTo", "Jump to other panel", "Choose which controls scroll to the counterpart.", "both", [choice("clock", "Click clock"), choice("button", "Button"), choice("both", "Both"), choice("off", "Off")]),
  ] },
];

const ROWS = new Map(GROUPS.flatMap(group => group.rows.map(row => [row.id, { ...row, section: group.id }])));

const schema = {
  version: 1,
  extension: { id: "pi-stereo-view", title: "Stereo View", description: "Choose what you see in the conversation and History.", storage: "transcript.json in the agent folder" },
  scopes: SCOPES,
  sections: GROUPS.map(group => ({
    id: group.id,
    title: group.title,
    ...(group.advanced ? { advanced: true } : {}),
    rows: group.rows.map(({ id, label, description, type, default: def, choices, min, max, step, integer, unit, pattern, maxLength }) => ({
      id, label, description, type, default: def, scopes: SCOPES, reload: "live",
      ...(choices ? { choices } : {}), ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}),
      ...(step !== undefined ? { step } : {}), ...(integer ? { integer } : {}), ...(unit ? { unit } : {}),
      ...(pattern ? { pattern } : {}), ...(maxLength ? { maxLength } : {}),
    })),
  })),
};

const fail = (ctx, code, message, details) => {
  const Error_ = ctx.SettingsError;
  if (!Error_) throw Object.assign(new Error(message), { code });
  throw new Error_(code, message, details);
};

const storeFor = ctx => {
  if (typeof ctx.JsonStore !== "function") {
    // A host older than this adapter cannot give it the shared store; refuse instead of writing without the lock.
    const error = new Error("The settings host is too old for this adapter.");
    error.code = "ADAPTER_INCOMPATIBLE";
    throw error;
  }
  return new ctx.JsonStore(path.join(ctx.agentDir, "transcript.json"));
};

/** A saved file Stereo View would refuse (`loadPreferences` throws) must not be edited blindly. */
function checkSaved(ctx, object) {
  const bad = [...ROWS.values()].filter(row => row.id in object && !row.isValid(object[row.id])).map(row => row.id);
  if (bad.length) fail(ctx, "STORE_INVALID", "Stereo View cannot use its saved preferences; fix or delete them first. Nothing was changed.", { rowIds: bad });
}

/** `loadPreferences` insists on these two keys; a file created here needs them. */
const REQUIRED = { side: "left", chatWidth: null };

function seed(object) {
  for (const [key, value] of Object.entries(REQUIRED)) if (!(key in object)) object[key] = value;
}

export const adapter = {
  contract: 1,
  schema: () => schema,

  async read(ctx, scope) {
    const { object, revision } = await storeFor(ctx).read();
    checkSaved(ctx, object);
    const values = {};
    for (const row of ROWS.values()) {
      const saved = row.id in object;
      values[row.id] = saved
        ? { value: row.fromStored(object[row.id]), origin: scope, overridden: true }
        : { value: row.default, origin: "default", overridden: false };
    }
    return { revision, values };
  },

  async set(ctx, { rowId, value, expectedRevision }) {
    const row = ROWS.get(rowId);
    const stored = row.toStored(value);
    if (!row.isValid(stored)) fail(ctx, "INVALID_VALUE", `Invalid value for ${rowId}.`, { rowId, reason: "rejected by Stereo View" });
    const store = storeFor(ctx);
    const { revision } = await store.update(expectedRevision, object => { checkSaved(ctx, object); seed(object); object[rowId] = stored; });
    return { revision };
  },

  async reset(ctx, { rowId, expectedRevision }) {
    const { revision } = await storeFor(ctx).update(expectedRevision, object => { checkSaved(ctx, object); delete object[rowId]; seed(object); });
    return { revision };
  },

  async resetSection(ctx, { sectionId, expectedRevision }) {
    const ids = GROUPS.find(group => group.id === sectionId).rows.map(row => row.id);
    const { revision } = await storeFor(ctx).update(expectedRevision, object => { checkSaved(ctx, object); for (const id of ids) delete object[id]; seed(object); });
    return { revision };
  },
};

export default adapter;
