import { unwatchFile, watchFile } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { withFileLock } from "./file-lock.ts";
import { DEFAULT_TURN_STRIPE_WIDTH, validTurnStripeWidth } from "../herdr/mods/stereo-view/rpc-turn-stripe.js";

/** Display state; mode and zoom are session-only, while arrangement and display choices are saved. */
export interface Preferences {
  mode: "split" | "combined";
  /** Left means first: left in columns, top in rows. */
  side: "left" | "right";
  /** Null reserves 20% of the column layout; a number is a manual width. */
  chatWidth: number | null;
  layout: "columns" | "rows";
  /** Null grows to half the history area; a number is a manual maximum. */
  chatHeight: number | null;
  /** Side inset of the GUI v2 Activity list, in device-independent pixels. */
  activitySideGap: number;
  zoom: "activity" | "chat" | null;
  showTimestamps: boolean;
  showCopyButtons: boolean;
  showToolbar: boolean;
  /** Explicit visibility stays boolean on disk; Auto is resolved by the layout each frame. */
  showPaneHeaders: boolean | "auto";
  /** Minimum history rows, excluding the toolbar and dock, needed to show headers in Auto. */
  autoPaneHeaderRows: number;
  /** Annotate individual finished tools with their recorded execution duration. */
  showToolDurations: boolean;
  /** Annotate model responses and tool calls with the usage Pi recorded. */
  showModelUsage: boolean;
  /** GUI v2 bubble colors: auto follows the active theme; custom values are #rrggbb. */
  userBubbleColor: string;
  agentBubbleColor: string;
  /** Show the GUI v2 turn stripe independently of the terminal marker. */
  guiTurnStripe: boolean;
  /** Use native Markdown for assistant replies in the Herdr GUI. */
  advancedRendering: boolean;
  /** Show each finished Activity call as a one-line row that opens its full card. */
  compactTools: boolean;
  /** Merge adjacent Activity calls of one tool in one state under a counted header. */
  groupTools: boolean;
  /** Show the calls a tool made, such as Codemode's, as a tree instead of the parent's native output panel. */
  nestedTree: boolean;
  /** Control the live work group in GUI v2. */
  liveWorkGroup: "hidden" | "shown" | "shown-then-hides";
  /** Presentation of opened work groups in GUI v2. */
  openedWorkView: "window" | "whole" | "strip";
  /** Show the latest tool calls in full while Compact or Group would hide them, then collapse them. */
  streamTools: boolean;
  /** Seconds a finished streamed call stays in full before it collapses. */
  streamDelay: number;
  buttonStyle: "icons" | "text";
  /*
   * Turn marks: every block of a turn, a user or custom message and the work that follows it, gets the same color in
   * both panels. Each mark is chosen independently and applies only while `turns` is on.
   */
  /** Turn colors, hover highlighting and Go to as a whole; the settings below keep their values while it is off. */
  turns: boolean;
  /** Color the background of each block's clock. */
  turnClock: boolean;
  /** A one-column colored cell or line on the left of every block. */
  turnStripe: TurnStripe;
  /** Width of the GUI v2 block stripe, in device-independent pixels. */
  turnStripeWidth: number;
  /** Tint the default background of every block. */
  turnBackground: boolean;
  /** A colored rule above the first block of each turn. */
  turnSeparator: boolean;
  /** Percent of the turn hue mixed into the terminal background behind clocks, in stripes and lines, in blocks and under the pointer. */
  turnClockMix: number;
  turnStripeMix: number;
  turnBackgroundMix: number;
  turnHoverMix: number;
  /** The hover layer's color: `turn` for each turn's own hue, or one `#rrggbb` color for every turn. */
  turnHoverColor: string;
  /** Highlight the turn under the pointer in both panels, where the terminal reports pointer motion. */
  turnHover: boolean;
  /** How a block opens the same point of history in the other panel. */
  goTo: GoTo;
  /** How Pi's own windows, such as the session tree, open while the panels are side by side. */
  piWindows: PiWindows;
}

export type TurnStripe = "off" | "block" | "line";
/** Settings that change how turns are marked; each applies at once without other effects. */
export type TurnMarkSetting = "turns" | "turnClock" | "turnStripe" | "turnBackground" | "turnSeparator" | "turnClockMix" | "turnStripeMix" |
  "turnBackgroundMix" | "turnHoverMix" | "turnHoverColor";
export type GoTo = "clock" | "button" | "both" | "off";
export const TURN_STRIPES: readonly TurnStripe[] = ["off", "block", "line"];
export const GO_TO: readonly GoTo[] = ["clock", "button", "both", "off"];
/**
 * `combined` shows Pi's single history with the window at full width, `maximize` gives Activity the whole screen,
 * `inline` keeps the window under Activity like extension dialogs.
 */
export type PiWindows = "combined" | "maximize" | "inline";
export const PI_WINDOWS: readonly PiWindows[] = ["combined", "maximize", "inline"];

export const defaults: Preferences = {
  mode: "split", side: "left", chatWidth: null, layout: "columns", chatHeight: null, activitySideGap: 12, zoom: null,
  showTimestamps: true, showCopyButtons: true, showToolDurations: false, showModelUsage: false,
  userBubbleColor: "auto", agentBubbleColor: "auto", guiTurnStripe: false,
  showToolbar: true, showPaneHeaders: true, autoPaneHeaderRows: 32, advancedRendering: false,
  compactTools: true, groupTools: true, nestedTree: true, liveWorkGroup: "hidden", openedWorkView: "window", streamTools: true, streamDelay: 5, buttonStyle: "text",
  // Strengths chosen on dark and light terminals; one gray hover reads as "this turn" without competing with turn hues.
  turns: true, turnClock: true, turnStripe: "block", turnStripeWidth: DEFAULT_TURN_STRIPE_WIDTH, turnBackground: false, turnSeparator: true,
  turnClockMix: 10, turnStripeMix: 20, turnBackgroundMix: 8, turnHoverMix: 10, turnHoverColor: "#808080", turnHover: true, goTo: "both", piWindows: "combined",
};

/** One-color hover choices offered in settings besides each turn's own hue; any `#rrggbb` can be typed in. */
export const HOVER_COLORS: readonly string[] = ["#808080", "#3b82f6", "#14b8a6", "#22c55e", "#eab308", "#f97316", "#ef4444", "#a855f7"];
const validHoverColor = (value: unknown): value is string => value === "turn" || (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value));
const validBubbleColor = (value: unknown): value is string => value === "auto" || (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value));

/** Mix choices offered in settings, in percent; saved files may hold any whole percent from 1 to 100. */
export const TURN_MIXES: readonly number[] = [2, 5, 8, 10, 15, 20, 30, 50, 75, 100];
const validMix = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;

/** Whether a value can be saved as the Auto pane header threshold. */
export const validAutoPaneHeaderRows = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Read display preferences, retaining the first version's saved arrangement. */
export async function loadPreferences(file: string): Promise<Preferences> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...defaults };
    throw error;
  }
  if (!value || typeof value !== "object") throw new Error("Invalid pi-stereo-view preferences");
  const record = value as Record<string, unknown>;
  // The first version only had columns; keep that saved arrangement.
  const layout = record.layout === undefined ? "columns" : record.layout;
  const chatHeight = record.chatHeight === undefined ? defaults.chatHeight : record.chatHeight;
  const activitySideGap = record.activitySideGap === undefined ? defaults.activitySideGap : record.activitySideGap;
  const showTimestamps = record.showTimestamps === undefined ? defaults.showTimestamps : record.showTimestamps;
  const showCopyButtons = record.showCopyButtons === undefined ? defaults.showCopyButtons : record.showCopyButtons;
  const showToolbar = record.showToolbar === undefined ? defaults.showToolbar : record.showToolbar;
  const showPaneHeaders = record.showPaneHeaders === undefined ? defaults.showPaneHeaders : record.showPaneHeaders;
  const autoPaneHeaderRows = record.autoPaneHeaderRows === undefined ? defaults.autoPaneHeaderRows : record.autoPaneHeaderRows;
  const showToolDurations = record.showToolDurations === undefined ? defaults.showToolDurations : record.showToolDurations;
  const showModelUsage = record.showModelUsage === undefined ? defaults.showModelUsage : record.showModelUsage;
  const userBubbleColor = record.userBubbleColor === undefined ? defaults.userBubbleColor : record.userBubbleColor;
  const agentBubbleColor = record.agentBubbleColor === undefined ? defaults.agentBubbleColor : record.agentBubbleColor;
  const guiTurnStripe = record.guiTurnStripe === undefined ? defaults.guiTurnStripe : record.guiTurnStripe;
  const advancedRendering = record.advancedRendering === true;
  const compactTools = record.compactTools === undefined ? defaults.compactTools : record.compactTools;
  // Grouping used to be part of Compact; files saved before the split keep that combination.
  const groupTools = record.groupTools === undefined ? compactTools : record.groupTools;
  const nestedTree = record.nestedTree === undefined ? defaults.nestedTree : record.nestedTree;
  // Kept only for old files and old GUI clients; GUI v2 derives live visibility from openedWorkView.
  const liveWorkGroup = record.liveWorkGroup === "shown" || record.liveWorkGroup === "shown-then-hides"
    ? record.liveWorkGroup : defaults.liveWorkGroup;
  const openedWorkView = record.openedWorkView === undefined ? defaults.openedWorkView : record.openedWorkView;
  const streamTools = record.streamTools === undefined ? defaults.streamTools : record.streamTools;
  const streamDelay = record.streamDelay === undefined ? defaults.streamDelay : record.streamDelay;
  const buttonStyle = record.buttonStyle === undefined ? defaults.buttonStyle : record.buttonStyle;
  const turns = record.turns === undefined ? defaults.turns : record.turns;
  const turnClock = record.turnClock === undefined ? defaults.turnClock : record.turnClock;
  const turnStripe = record.turnStripe === undefined ? defaults.turnStripe : record.turnStripe;
  const turnStripeWidth = record.turnStripeWidth === undefined ? defaults.turnStripeWidth : record.turnStripeWidth;
  const turnBackground = record.turnBackground === undefined ? defaults.turnBackground : record.turnBackground;
  const turnSeparator = record.turnSeparator === undefined ? defaults.turnSeparator : record.turnSeparator;
  const turnClockMix = record.turnClockMix === undefined ? defaults.turnClockMix : record.turnClockMix;
  const turnStripeMix = record.turnStripeMix === undefined ? defaults.turnStripeMix : record.turnStripeMix;
  const turnBackgroundMix = record.turnBackgroundMix === undefined ? defaults.turnBackgroundMix : record.turnBackgroundMix;
  const turnHoverMix = record.turnHoverMix === undefined ? defaults.turnHoverMix : record.turnHoverMix;
  const turnHoverColor = record.turnHoverColor === undefined ? defaults.turnHoverColor : record.turnHoverColor;
  const turnHover = record.turnHover === undefined ? defaults.turnHover : record.turnHover;
  const goTo = record.goTo === undefined ? defaults.goTo : record.goTo;
  const piWindows = record.piWindows === undefined ? defaults.piWindows : record.piWindows;
  if ((record.side !== "left" && record.side !== "right") ||
      (record.chatWidth !== null && (typeof record.chatWidth !== "number" || !Number.isInteger(record.chatWidth) ||
        record.chatWidth < 24 || record.chatWidth > 240)) ||
      (layout !== "columns" && layout !== "rows") ||
      (chatHeight !== null && (typeof chatHeight !== "number" || !Number.isInteger(chatHeight) || chatHeight < 1 || chatHeight > 240)) ||
      !(typeof activitySideGap === "number" && Number.isInteger(activitySideGap) && activitySideGap >= 0 && activitySideGap <= 40) ||
      typeof showTimestamps !== "boolean" || typeof showCopyButtons !== "boolean" || typeof compactTools !== "boolean" ||
      typeof showToolDurations !== "boolean" || typeof showModelUsage !== "boolean" ||
      !validBubbleColor(userBubbleColor) || !validBubbleColor(agentBubbleColor) || typeof guiTurnStripe !== "boolean" ||
      typeof showToolbar !== "boolean" || (typeof showPaneHeaders !== "boolean" && showPaneHeaders !== "auto") ||
      !validAutoPaneHeaderRows(autoPaneHeaderRows) || typeof groupTools !== "boolean" || typeof nestedTree !== "boolean" ||
      (openedWorkView !== "window" && openedWorkView !== "whole" && openedWorkView !== "strip") ||
      typeof streamTools !== "boolean" || typeof streamDelay !== "number" || !Number.isInteger(streamDelay) || streamDelay < 1 || streamDelay > 300 ||
      (buttonStyle !== "icons" && buttonStyle !== "text") || typeof turns !== "boolean" || typeof turnClock !== "boolean" ||
      !TURN_STRIPES.includes(turnStripe as TurnStripe) || !validTurnStripeWidth(turnStripeWidth) ||
      typeof turnBackground !== "boolean" || typeof turnSeparator !== "boolean" ||
      !validMix(turnClockMix) || !validMix(turnStripeMix) || !validMix(turnBackgroundMix) || !validMix(turnHoverMix) || !validHoverColor(turnHoverColor) ||
      typeof turnHover !== "boolean" || !GO_TO.includes(goTo as GoTo) || !PI_WINDOWS.includes(piWindows as PiWindows)) {
    throw new Error("Invalid pi-stereo-view preferences");
  }
  // Legacy files may contain mode/zoom. Every session starts with both panels visible.
  return { mode: "split", side: record.side, chatWidth: record.chatWidth, layout, chatHeight, activitySideGap, zoom: null, advancedRendering, showTimestamps, showCopyButtons, showToolDurations, showModelUsage, showToolbar, showPaneHeaders, autoPaneHeaderRows, compactTools, groupTools, nestedTree, liveWorkGroup, openedWorkView, streamTools, streamDelay, buttonStyle,
    userBubbleColor: userBubbleColor.toLowerCase(), agentBubbleColor: agentBubbleColor.toLowerCase(), guiTurnStripe,
    turns, turnClock, turnStripe: turnStripe as TurnStripe, turnStripeWidth, turnBackground, turnSeparator, turnClockMix, turnStripeMix, turnBackgroundMix, turnHoverMix,
    turnHoverColor: turnHoverColor.toLowerCase(), turnHover, goTo: goTo as GoTo, piWindows: piWindows as PiWindows };
}

/** Observe atomic updates made by the native settings surface or another pane. */
export function watchPreferences(file: string, change: (preferences: Preferences) => void): () => void {
  let serial = 0;
  let closed = false;
  const refresh = () => {
    const revision = ++serial;
    void loadPreferences(file).then(preferences => {
      if (!closed && revision === serial) change(preferences);
    }, () => { /* Keep the last valid options while a writer is replacing the file. */ });
  };
  watchFile(file, { interval: 250, persistent: false }, refresh);
  return () => { closed = true; unwatchFile(file, refresh); };
}

/** Update one GUI preference without replacing settings owned by other writers. */
export async function setOpenedWorkView(file: string, value: unknown): Promise<Preferences["openedWorkView"]> {
  if (value !== "window" && value !== "whole" && value !== "strip") throw new Error("Invalid opened work view.");
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    await withFileLock(file, async () => {
      let object: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid pi-stereo-view preferences");
        object = parsed as Record<string, unknown>;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        object = {};
      }
      if (!("side" in object)) object.side = defaults.side;
      if (!("chatWidth" in object)) object.chatWidth = defaults.chatWidth;
      object.openedWorkView = value;
      await writeFile(temporary, JSON.stringify(object, null, 2) + "\n", { mode: 0o600 });
      await rename(temporary, file);
    });
    return value;
  } finally {
    await rm(temporary, { force: true });
  }
}
/** Atomically save only the display settings, never session messages. */
export async function savePreferences(file: string, preferences: Preferences, previous?: Preferences): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    const { side, chatWidth, layout, chatHeight, activitySideGap, advancedRendering, showTimestamps, showCopyButtons, showToolDurations, showModelUsage, showToolbar, showPaneHeaders, autoPaneHeaderRows, compactTools, groupTools, nestedTree, liveWorkGroup, openedWorkView, streamTools, streamDelay, buttonStyle,
      userBubbleColor, agentBubbleColor, guiTurnStripe, turns, turnClock, turnStripe, turnStripeWidth, turnBackground, turnSeparator, turnClockMix, turnStripeMix, turnBackgroundMix, turnHoverMix, turnHoverColor, turnHover, goTo, piWindows } = preferences;
    const saved = { side, chatWidth, layout, chatHeight, activitySideGap, advancedRendering, showTimestamps, showCopyButtons, showToolDurations, showModelUsage, showToolbar, showPaneHeaders, autoPaneHeaderRows, compactTools, groupTools, nestedTree, liveWorkGroup, openedWorkView, streamTools, streamDelay, buttonStyle,
      userBubbleColor, agentBubbleColor, guiTurnStripe, turns, turnClock, turnStripe, turnStripeWidth, turnBackground, turnSeparator, turnClockMix, turnStripeMix, turnBackgroundMix, turnHoverMix, turnHoverColor, turnHover, goTo, piWindows };
    // Settings that only the Herdr GUI reads are written once they differ from their default, so a file saved by
    // the terminal alone stays what it was before the GUI existed and an older release still reads it unchanged.
    const written: Record<string, unknown> = { ...saved };
    for (const key of ["activitySideGap", "advancedRendering", "turnStripeWidth", "userBubbleColor", "agentBubbleColor", "guiTurnStripe", "liveWorkGroup", "openedWorkView"] as const) if (saved[key] === defaults[key]) delete written[key];
    await withFileLock(file, async () => {
      let current: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid pi-stereo-view preferences");
        current = parsed as Record<string, unknown>;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        current = {};
      }
      if (previous) {
        // Compare with the pane's last snapshot, but apply only its edits to the locked current file.
        // Older files inherit grouping from compactTools. Keep that independent value when Compact changes.
        if (saved.compactTools !== previous.compactTools && saved.groupTools === previous.groupTools &&
            !("groupTools" in current)) {
          current.groupTools = typeof current.compactTools === "boolean" ? current.compactTools : defaults.compactTools;
        }
        for (const key of Object.keys(saved) as (keyof typeof saved)[]) {
          if (saved[key] === previous[key]) continue;
          if (Object.hasOwn(written, key)) current[key] = written[key];
          else delete current[key];
        }
        if (!("side" in current)) current.side = defaults.side;
        if (!("chatWidth" in current)) current.chatWidth = defaults.chatWidth;
      } else {
        // Legacy full saves still preserve the setting owned only by Herdr Settings.
        if (Object.hasOwn(current, "sharedBroker")) written.sharedBroker = current.sharedBroker;
        current = written;
      }
      // Legacy session-only values are never saved or restored.
      delete current.mode;
      delete current.zoom;
      await writeFile(temporary, JSON.stringify(current, null, 2) + "\n", { mode: 0o600 });
      await rename(temporary, file);
    });
  } finally {
    await rm(temporary, { force: true });
  }
}
