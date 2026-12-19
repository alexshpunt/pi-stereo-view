// The composer of pi-agent-paste: a chat input drawn by Herdr App under a Pi pane instead of Pi's own
// input line. Use it as a pane's footer (the package's `chat` layout does):
//   { "pane": { "header": { "content": { "mod": "paste-composer" }, "position": "bottom",
//                           "height": 82, "reveal": "always" } } }
// It is two rows: the field on top (it grows with the text up to MAX_ROWS rows) and below it the controls (attach, model, reasoning, send).
// The layout's `height` is the smallest footer; the mod measures its box and asks the app for the height
// with the command `pane.header_height` (an app without it keeps the layout's height).
// Props from the app: { pane, terminal }.
//
// Pi -> composer: state streams from Pi; `herdr.composer.state` carries discovery and a small summary.
// Older Apps can still read the complete state from the label.
// Composer -> Pi: messages and requests are pasted into the pane's terminal with `hc send`
//   (see src/envelope.ts and src/control.ts); Esc goes through `hc keys`.
// Composer -> extension: it labels its terminal `herdr.composer=<ms>` every few seconds; while that
//   label is fresh the extension draws Pi's own input line as nothing.
//
// Colors come only from the app theme (`theme()`), so the composer follows every theme and appearance.

import { View, div, image, svg } from "gpui-kit";
import { rpcSendBanner, rpcSendMessage } from "./rpc-send-errors.js";
import { h_flex, v_flex, TextareaState, Textarea, Popup, Button, ScrollHandle } from "gpui-base";
import * as herdr from "herdr";
import { theme, props, hc, pickFiles, terminals, panes, focused, run, exec, appHome, settings, nextCommand } from "herdr";
import {
  CLIPBOARD_INTENT_LABEL,
  COMPOSER_LABEL,
  DRAFT_LABEL,
  REQUEST_LABEL,
  STATE_LABEL,
  atPrefix,
  contextRing,
  contrastRatio,
  control,
  draftLabel,
  envelope,
  historyStep,
  nativeEditAcknowledged,
  nativeEditNeedsRetry,
  mergeNativeEditConflict,
  nativeEditOutcome,
  nativeEditRequestLabel,
  piKeyToHc,
  piKeyToKeystroke,
  paneUsesHiddenTerminal,
  composerViewCommand,
  composerFieldRoute,
  composerTint,
  fieldTakesKeyboard,
  viewActionForPiKey,
  viewDraftOutcome,
  requestLabel,
  providerIcon,
  providerOf,
  providerRequestLabel,
  providersOf,
  paneViewToConfirm,
  readableTheme,
  recoverNativeEdit,
  rpcComposerPalette,
  runsPi,
  sessionRows,
  singleExplicitCompletion,
  slashMatches,
  stageable,
  statusSegments,
  TEXT_CONTRAST,
} from "./protocol.js";
import { ComposerStateReader, composerReaderVisible } from "./state-stream.js";
import { announceComposerCapability } from "./state-capability.js";
import { plainStatus, statusRuns } from "./footer-format.js";
import { replyRequiredCopy, submitRoute } from "./answer-mode.js";
import { answerCompletionMenu } from "./answer-menu.js";
import { composerRoles, textRole } from "./typography.js";

const HEARTBEAT_MS = 3000;

/** Filter handoffs already present in an older extension's bounded queue snapshot. */
function visibleQueue(state) {
  const snapshot = (state.queued ?? []).slice(-3);
  const items = snapshot.filter(item => !item.text.trimStart().startsWith("<hc from="));
  // Older extensions reveal only the last three entries. Handoffs outside that
  // window cannot be distinguished from queued messages until Pi restarts.
  const total = Number.isSafeInteger(state.queuedCount) && state.queuedCount >= 0 ? state.queuedCount : (state.queued?.length ?? 0);
  const hidden = snapshot.length - items.length;
  return { items, more: Math.max(0, total - hidden - items.length) };
}
/** Hide the broker's diagnostic timestamp from the user-facing working line. */
function composerWorkingMessage(message) {
  if (typeof message !== "string") return undefined;
  const text = message.replace(/\s*\(since\s+\d{4}-\d\d-\d\dT[^)]*\)$/, "");
  return text !== message && !/[.!?…]$/.test(text) ? `${text}…` : text;
}
/** Typing keeps the clipboard helper warm without sending a label for each key. */
const CLIPBOARD_INTENT_INTERVAL_MS = 10_000;
/**
 * Whether the field takes the keyboard back by itself whenever its pane is the focused one (a click on the
 * chat, a tab switch, the end of a Pi dialog). Off for now: it made it impossible to work with a TUI element
 * inside Pi's own screen. The code stays; turn it on here.
 */
const FOCUS_FOLLOWS_PANE = false;
const MENU_ROWS = 8;
/** The field grows to this many text rows, then scrolls inside. */
const MAX_ROWS = 8;
/**
 * Space around the box inside the footer: top and bottom. None on top: the terminal's own bottom padding
 * already is the gap between the last row of Pi and the box, about as wide as the one between the box and the line under it.
 */
const FOOTER_PAD_TOP = 0;
const FOOTER_PAD_BOTTOM = 6;
const BUTTON = 28;
/** Space between the box's border and the buttons: the same on the left, the right and the bottom (the border adds 1). */
const BOX_PAD_X = 5;
/**
 * The text starts and ends this far from the box's inner padding, so the text caret sits on the plus's
 * vertical stroke (half a button, 14 px, in from the edge) and the end of a full line on the send
 * arrow's. The textarea keeps about 17 px free on its right (measured on screen) and almost none on the
 * left, so the field reaches 4 px past the box's padding on the right.
 */
const FIELD_PAD_LEFT = 14;
const FIELD_OUTSET_RIGHT = 4;
/** Gap between the composer box and the project, session and usage line. */
const FOOTER_LINE_GAP = 5;
/** How often the footer height is asked for again (the app drops the request when anything asks for the height without `px`). */
const FOOTER_REASSERT_MS = 3000;
/** Fixed icon slot and the space before the speed in the footer. */
const FOOTER_SPINNER_WIDTH = 9;
const FOOTER_SPINNER_GAP = 8;
/** The line under the box starts where the field's text starts and ends near the send button's edge. */
const FOOTER_LINE_PAD_LEFT = 20;
const FOOTER_LINE_PAD_RIGHT = 8;
/** An icon in a status of the line (the speed, the time to first token) and the gap between such parts. */
const STATUS_ICON = 8;
const STATUS_SEGMENT_GAP = 8;
/**
 * Digits sit on the baseline, below the middle of their line box, where an icon is centred; the icon is
 * moved down by this much so its middle is the digits' middle (measured on screen).
 */
const STATUS_ICON_NUDGE = 1;
/** The git branch mark is a square drawing with its own margin: it needs more room than the tight icons. */
const BRANCH_ICON = 11;
/** Provider marks: their folder, and the size of the one in the model pill. */
const PROVIDER_DIR = "mods/paste-composer/providers";
const PILL_MARK = 13;
/** The pointer rests this long on the model pill before the usage bubble opens. */
const USAGE_HOVER_MS = 250;
const footerHover = () => ({ over: false, since: 0, open: false, onBubble: false, left: 0 });
/** The bubble stays open this long after the pointer left the pill, so that it can cross to the bubble and its refresh button. */
const USAGE_LEAVE_MS = 300;
/** The context ring sits on the footer baseline next to its value. */
const RING_DIR = "mods/paste-composer/rings";
const RING_SIZE = 12;
const RING_GAP = 4;
const STATS_PAD_X = 4;
const STATS_RADIUS = 3;
/** Dimensions of the session usage bubble. */
const BUBBLE_WIDTH = 288;
const BUBBLE_PAD = 12;
const BUBBLE_GAP = 12;
const BUBBLE_TIGHT = 6;
const BUBBLE_ROW = 20;
/** The gap between a button and the list or bubble that opens above it. */
const POPUP_GAP = 6;
/** The model control's two buttons: the padding on the outer edges and the smaller one where they meet. */
const SEGMENT_PAD_OUTER = 8;
const SEGMENT_PAD_INNER = 6;
/** Where a submenu opens relative to its row: beside it. */
const SUBMENU_ANCHOR = "right_center";
/** Corners are square, like Pi's own input; only the send button is round. The footer spans the pane's width. */
const RADIUS = 0;
// The RPC view supplies the history column width and inset.
const RPC_SHELL_RADIUS = 18;
const RPC_EDITOR_RADIUS = 10; // For the legacy RPC editor's inner frame.
const RPC_SHELL_PAD = 8;
// Soften the rounded shell independently of the editor and the history fade.
const RPC_SHELL_HALO_OPACITY = 0.38;
/** Tooltips sit above the editor frame, clear of the buttons, caret, and footer. */
const RPC_TOOLTIP_GAP = 4;
const RPC_TOOLTIP_HOVER_MS = 500;
const RPC_TOOLTIP_PAD_X = 8;
const RPC_TOOLTIP_PAD_Y = 4;
const RPC_FOOTER_ITEM_GAP = 6;
const RPC_FOOTER_WRAPPED_ITEM_GAP = 10;
const RPC_FOOTER_WRAP_ROW_GAP = 2;
const RPC_FOOTER_PROJECT_SHARE = 0.25;
// Keep the usage popup over the composer: on Windows a native LivePage is above GPUI history overlays.
const RPC_USAGE_ROW = 14;
const RPC_USAGE_PAD = 6;
const RPC_USAGE_GAP = 4;
const RPC_USAGE_COLUMN_GAP = 12;
const RPC_FIELD_PAD = 8;
// Keep the text inset when GUI v2 replaces the legacy editor's 2 px inner frame.
const RPC_EDITOR_FRAME = 2;
const RPC_EDITOR_HEIGHT = 36;
/** Variant F reserves room for a multiline answer without enlarging the ordinary message field. */
const ANSWER_EDITOR_HEIGHT = 120;
// Keep the fixed attach/send targets and the reasoning value when the
// column cannot also hold the desktop model pill's decorative spacing.
const RPC_COMPACT_WIDTH = 260;
const RPC_STACKED_WIDTH = 180;
const RPC_FOOTER_STACKED_WIDTH = 545;
const RPC_COMPACT_PAD = 3;
// Inline picker bounds stay inside the shell because a native LivePage paints above JS popups.
const RPC_PICKER_INSET = 8;
const RPC_PICKER_TOP = 2;
const RPC_PICKER_ROW = 24;
const RPC_PICKER_ROWS = 2;
const RPC_MODEL_PICKER_ROWS = 8;
const RPC_MODEL_PICKER_WIDTH = 420;
const RPC_MODEL_MARK = 10;
const MODEL_CONTEXT_UNIT = 1024;
const RPC_REASONING_PICKER_WIDTH = 250;
const RPC_REASONING_CELL_WIDTH = 64;
const RPC_REASONING_COLUMNS = 3;
const RPC_PICKER_LABEL_PAD = 8;
const RPC_PICKER_SCROLLBAR_PAD = 8;
const RPC_PICKER_KEYS = [
  ["ctrl-l", "model", "RpcComposer > Input"],
  ["shift-tab", "thinking", "RpcComposer > Input"],
  ...["left", "right"].map(key => [key, key, "(RpcComposer && rpcModelNavigate) > Input"]),
  ...["up", "down", "pageup", "pagedown", "home", "end", "enter", "escape"]
    .map(key => [key, key, "(RpcComposer && rpcPicker) > Input"]),
];
const RPC_SEND_HEIGHT = 30;
const RPC_SEND_CHEVRON = 22;
const RPC_SEND_MENU_WIDTH = 282;
const RPC_SEND_MENU_KEYS = ["up", "down", "enter", "escape", "tab"];
const RPC_SEND_OPTIONS = [
  { mode: "steer", icon: "zap", title: "Steer now", description: "Lands at the next tool step" },
  { mode: "followUp", icon: "rpc-follow-up", title: "Send after this turn", description: "Waits until the agent finishes" },
];
const RPC_EDITOR_SEND_KEYS = new Set(["enter", "ctrl-enter", "cmd-enter", "shift-enter", "escape"]);
const keyName = key => ({ ctrl: "Ctrl", alt: "Alt", shift: "Shift", super: "Super", pageUp: "Page Up", pageDown: "Page Down" })[key]
  ?? key.charAt(0).toUpperCase() + key.slice(1);
const keyHint = chord => chord.split("+").map(keyName).join("+");
const followUpFlag = keystroke => `rpcFollow${Array.from(keystroke, char => char.codePointAt(0).toString(16)).join("_")}`;
const FOOTER_PAD_X = 6;
/** Icons are vector files beside this module; `svg()` reads them from the app folder and tints them with the text color. */
const ICON_DIR = "mods/paste-composer";
/** A centered icon of `size` px: glyphs of a font sit on the text baseline, a vector fills its box. */
function icon(name, size, dir = ICON_DIR) {
  return svg(`${dir}/${name}.svg`).w(size * (ICON_ASPECT[name] ?? 1)).h(size).flex_none();
}
/** Width over height of the icons that are not square: their files are cut tight to the drawing, so no empty margin adds to a gap. */
const ICON_ASPECT = { zap: 10.6 / 14.6, timer: 11.4 / 13.6 };
/** Side of an attachment's thumbnail tile. */
const THUMB = 56;
const ATTACHMENT_LOADING_ICON = 20;
const LOADING_SPIN_MS = 900;
/** A loading tile gives up after this long (an extension that never answers). */
const PENDING_MAX_MS = 15000;
/** An error line disappears after this long. */
const ERROR_MS = 8000;
/** A click on a selector this soon after its list closed by a press outside is the same press: it stays closed. */
const PICKER_REPRESS_MS = 300;
/** Thumbnails are copies inside the app's folder: `image()` reads only from there. */
const PREVIEW_DIR = "previews";
/** Copies older than this many days are deleted when a new one is made. */
const PREVIEW_KEEP_DAYS = 2;
/** How often the composer asks Herdr to write the pane's view label while Pi reports no view (LPT-1930). */
const VIEW_CONFIRM_MS = 3000;

/** A short stable name for a path. */
function hash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
/**
 * The key bindings of the composer: keystroke, action and the key-context flags (see keyContext)
 * under which the composer takes the key. `cmd` is the platform modifier on every platform.
 * The keys the text field binds itself (Up, Down, Tab, Enter, Escape) are bound as `(flags) > Input`: that
 * matches at the field's own depth, where the later binding (ours) wins; a binding on the outer context
 * alone loses to the field's, and Up and Down never reached the composer. The paste keys are bound the same
 * way: the field pastes text itself and would never tell the composer, which stages the files and URLs in it.
 */
const BINDINGS = [
  { keystroke: "up", action: "composer_up", when: "(ChatComposer && (menu || history)) > Input" },
  { keystroke: "down", action: "composer_down", when: "(ChatComposer && (menu || walking)) > Input" },
  { keystroke: "tab", action: "composer_tab", when: "ChatComposer > Input" },
  { keystroke: "enter", action: "composer_enter", when: "(ChatComposer && pick) > Input" },
  // The native multiline Enter also inserts a newline. Take send keys before the textarea handles them.
  { keystroke: "enter", action: "composer_send", when: "(RpcComposer && !pick && !rpcSendMenu) > Input" },
  { keystroke: "ctrl-enter", action: "composer_send", when: "RpcComposer > Input" },
  { keystroke: "cmd-enter", action: "composer_send", when: "RpcComposer > Input" },
  { keystroke: "escape", action: "composer_escape", when: "(ChatComposer && (menu || picker || busy) && !rpcSendMenu) > Input" },
  // Backspace in an empty field takes the last attachment off the message, one per press.
  { keystroke: "backspace", action: "composer_backspace", when: "(ChatComposer && unstage) > Input" },
  { keystroke: "ctrl-alt-r", action: "composer_keep_both", when: "(ChatComposer && conflict) > Input" },
  // Answer mode (an ask_user answer typed here, see answer-mode.js). Only a route with `answer` ever sets these flags.
  { keystroke: "escape", action: "composer_answer_escape", when: "(ChatComposer && answering) > Input" },
  { keystroke: "alt-q", action: "composer_answer_swap", when: "(ChatComposer && answerable) > Input" },
  { keystroke: "ctrl-v", action: "composer_paste", when: "ChatComposer > Input" },
  { keystroke: "cmd-v", action: "composer_paste", when: "ChatComposer > Input" },
  { keystroke: "ctrl-shift-v", action: "composer_paste", when: "ChatComposer > Input" },
  { keystroke: "shift-insert", action: "composer_paste", when: "ChatComposer > Input" },
  ...["pageup", "pagedown", "home", "end", "ctrl-f"].map((key) => ({ keystroke: key, action: `composer_view_${key}`, when: "(ChatComposer && gui) > Input" })),
];
/** Send shortcuts shared with forms that use the same multiline input as the RPC composer. */
export const RPC_COMPOSER_SEND_BINDINGS = BINDINGS.filter(binding => binding.action === "composer_send");
const EMPTY_STATE = {
  v: 1,
  busy: false,
  model: undefined,
  models: [],
  thinking: "off",
  levels: ["off"],
  commands: [],
  history: [],
  staged: [],
  attached: 0,
  completion: undefined,
};

export default class PasteComposer extends View {
  init(props, cx) {
    this.composer = new Composer();
    this.composer.init(props, cx);
  }

  render() { return this.composer.render(); }
}

/** Mount the same editor and controls inside a history view, without creating a terminal footer. */
export function createRpcComposer(route, cx) {
  const composer = new Composer();
  composer.init({ rpc: route }, cx);
  return composer;
}

class Composer {
  icon(name, size) { return icon(name, size, this.rpc?.assetRoot); }

  text(element, role = "body") { return textRole(element, this.roles[role]); }

  inputRole() { return this.input.value().startsWith("!") ? "shell" : "input"; }

  /** The error line; it clears itself after ERROR_MS (see the timer in init). */
  get error() {
    return this.errorText ?? null;
  }

  set error(message) {
    this.errorText = message;
    this.errorAt = message ? Date.now() : 0;
  }

  init(options, cx) {
    this.rpc = options?.rpc;
    this.mode = this.rpc ? (this.rpc.guiV2 ? "gui-v2" : "gui-v1") : "standalone";
    this.busySend = !!this.rpc?.busySend;
    this.rpcSendMenuIndex = null;
    this.rpcFollowUpBindings = new Set();
    this.rpcFollowUpKeys = [];
    this.rpcSendError = null;
    this.secondaryHovered = undefined;
    this.controlTip = null;
    this.controlTipTimer = null;
    this.capabilityOnly = !this.rpc && props()?.capabilityOnly === true;
    if (this.capabilityOnly) {
      if (typeof herdr.spawnStream === "function") {
        announceComposerCapability(herdr.spawnStream, () =>
          [null, ...(herdr.machines?.() ?? []).filter((machine) => machine.layout === "ready").map((machine) => machine.name)],
        cx.timer);
      }
      return;
    }
    this.input = TextareaState.new({ placeholder: this.busySend ? "" : "Message Pi…", rows: 1 });
    // The field grows with its text up to MAX_ROWS rows, then scrolls; the footer follows (see fit()).
    this.input.set_auto_grow(1, MAX_ROWS);
    this.requestedHeight = 0;
    this.growable = true;
    // Clipboard attachments being read by the extension: requests made, the extension's finished count
    // when the first was made, and when (see pendingCount()).
    this.pendingRequested = 0;
    this.pendingBase = 0;
    this.pendingSince = 0;
    this.pickerClosedAt = 0;
    this.pickerClosedKind = null;
    // Thumbnail copies by source path: { rel, state: "loading" | "ready" | "failed" }.
    this.previews = new Map();
    this.previewsChanged = false;
    this.sending = 0;
    this.error = null;
    this.menuIndex = 0;
    this.menuDismissed = false;
    this.picker = null;
    this.recentModels = [];
    this.modelCatalogueEpoch = 0;
    this.pendingModelSearchFocus = undefined;
    this.modelCatalogue = null;
    this.rpcPickerScroll = this.rpc ? ScrollHandle.new() : undefined;
    this.pickerFocus = this.mode === "gui-v2" ? cx.focus_handle() : undefined;
    this.modelSearch = this.mode === "gui-v2" ? TextareaState.new({ placeholder: "Search models…", rows: 1 }) : undefined;
    this.modelSearchFocused = false;
    this.modelSearch?.on("focus", () => { this.modelSearchFocused = true; });
    this.modelSearch?.on("blur", () => { this.modelSearchFocused = false; });
    this.modelSearch?.on("change", (_event, cx) => {
      this.modelProvider = null;
      this.rpcPickerIndex = 0;
      this.revealRpcPickerItem(this.state());
      cx.notify();
    });
    // The provider whose models the model list shows; null shows the list of providers.
    this.modelProvider = null;
    // The pointer is over the open submenu of the model list.
    this.submenuHovered = false;
    // Whether Pi is the program in the pane (see piRunning()); the composer shows only then.
    this.piShown = true;
    // Ids of staged attachments that went with a message just sent; the box hides them until the extension drops them.
    this.stagedSent = new Set();
    // The session bubble opens when the pointer rests on the context figure. The pointer is on the
    // trigger (`over`) since when (`since`), the bubble is open, the pointer is on it (`onBubble`), and when it
    // left the trigger or the bubble last (`left`).
    this.hovers = { session: footerHover() };
    this.historyAt = -1;
    this.historyDraft = "";
    this.completionAsked = null;
    // Pi's own editor mirrors the field (see mirror()), so that Enter can be a key press, as in Pi.
    this.draftWanted = "";
    this.draftSent = "";
    this.draftSentSeq = 0;
    this.draftSeq = 0;
    this.draftQueued = false;
    this.inflight = 0;
    this.sendChain = Promise.resolve();
    this.labelChain = Promise.resolve();
    this.requestId = 0;
    this.pendingNativeEdit = null;
    this.lastNativeEditAck = null;
    this.nativeEditConflict = null;
    this.viewDraftConflict = null;
    this.viewDraftRetained = false;
    this.viewDraftTouched = false;
    this.viewDraftInitial = true;
    this.viewDraftPending = null;
    this.lastPaneView = this.rpc ? undefined : this.paneInfo()?.view;
    this.viewConfirmedAt = 0;
    this.lastGuiEpoch = -1;
    this.lastGuiInstance = undefined;
    this.lastGuiDraft = undefined;
    this.input.on("change", (_e, cx) => {
      if (this.fieldFocused) this.clipboardIntent();
      this.viewDraftTouched = true;
      if (!this.pendingNativeEdit?.conflict && !this.pendingNativeEdit?.retained && !this.viewDraftRetained && this.viewDraftConflict === null) this.error = null;
      if (this.rpc) {
        if (this.picker) this.closePicker(cx);
        this.rpcDraftRevision = (this.rpcDraftRevision ?? 0) + 1;
        this.persistRpcDraft();
      } else this.mirror();
      this.menuIndex = 0;
      this.menuDismissed = false;
      cx.notify();
    });
    this.input.on("submit", (e, cx) => {
      if (this.rpc || e?.shift) return;
      this.send(cx);
    });
    // A paste that held no text (an image, copied files): the extension reads the clipboard on Pi's machine.
    this.input.on("paste_other", (_e, cx) => {
      this.attach(cx);
    });
    // The text field binds Up, Down, Tab, Enter and Escape itself, ahead of any key listener; these
    // bindings take a key only while its flag is set in keyContext().
    cx.bind_keys(BINDINGS.map((b) => ({ keystroke: b.keystroke, action: b.action, context: b.when })));
    if (this.rpc) cx.bind_keys(RPC_PICKER_KEYS.map(([keystroke, action, context]) => ({
      keystroke, action: `rpc-picker:${action}`, context,
    })));
    if (this.busySend) cx.bind_keys(RPC_SEND_MENU_KEYS.map(key => ({
      keystroke: key, action: `rpc-send-menu:${key}`, context: "(RpcComposer && rpcSendMenu) > Input",
    })));
    this.syncRpcFollowUpKeys(cx);
    this.composerVisible = false;
    if (!this.rpc) cx.timer.every(HEARTBEAT_MS, () => this.beat());
    // As in Pi's own input line, the keyboard is always in the field while this composer's pane is the
    // focused one and the window is active: a click on the chat, a tab switch, a new pane all end here.
    // The one exception is a selector or dialog of Pi (see piDialog below).
    // `focus()` on a field that already has the keyboard restarts its caret blink, so it is asked for only
    // when the field is known not to have it (the focus and blur events).
    this.fieldFocused = false;
    this.input.on("focus", (_event, cx) => {
      this.fieldFocused = true;
      this.clipboardIntent(true);
      if (this.rpc) cx.notify();
    });
    this.input.on("blur", (_event, cx) => {
      this.fieldFocused = false;
      if (this.rpc) cx.notify();
    });
    if (this.rpc) return;
    // A selector or dialog of Pi (/model, the session tree, ...) takes the keyboard from Pi's editor: the
    // pane gets it too while that lasts, and the field takes it back when Pi's editor has it again.
    this.piDialog = false;
    this.dialogExpectedUntil = 0;
    // Pi's own shortcuts (double Esc, Shift+Tab, Ctrl+L, ...) go to the pane while the field has the keyboard.
    // Their keys come with the state (Pi's keybindings), so a rebinding in Pi is followed.
    this.boundKeys = "";
    // Herdr gives the keyboard of a GUI pane to its view; the view hands it on to this field with an addressed
    // command (see composerFieldCommand), unless a projected Pi dialog needs it.
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (composerFieldRoute(command, props()?.pane) !== "focus") continue;
        const terminal = this.terminal();
        if (fieldTakesKeyboard({ piShown: this.piShown, editorFocused: this.state().editorFocused, focusedTerminal: focused()?.terminal, terminal })) {
          this.input.focus();
          cx.notify();
        }
      }
    });
    this.stateReader = new ComposerStateReader({
      open: herdr.spawnStream,
      defaults: EMPTY_STATE,
      changed: (connectionChanged) => {
        if (connectionChanged) this.beat();
        this.composerStateChanged(cx);
      },
    });
    this.stateReader.setVisible(false);
    if (typeof herdr.nextSnapshotChange === "function") {
      cx.spawn(async (cx) => {
        try {
          for (;;) {
            const changed = herdr.nextSnapshotChange(["terminals", "panes", "focused", "window"]);
            this.syncComposerState(cx);
            await changed;
          }
        } catch {
          this.localStateFallback = true;
        }
      });
    } else {
      this.localStateFallback = true;
      this.syncComposerState(cx);
    }
    cx.timer.every(120, () => {
      if (this.localStateFallback) this.syncComposerState(cx);
      this.stateReader.tick();
      this.syncPaneView(cx);
      this.askCompletion();
      const state = this.state();
      const keys = JSON.stringify(state.keys ?? {});
      this.acceptNativeEdit(state, cx);
      const pendingEdit = this.pendingNativeEdit;
      if (nativeEditNeedsRetry(pendingEdit, Date.now())) {
        this.sendNativeEdit(pendingEdit, this.terminal(), cx);
      }
      if (this.completionAutoAccept && state.completion?.id === this.completionAutoAccept.id) {
        const auto = singleExplicitCompletion(this.completionAutoAccept, state.completion, this.completionSnapshot()?.key);
        this.completionAutoAccept = null;
        const items = auto && this.menuItems();
        if (items?.length === 1) this.pickMenuItem(items[0], cx);
      }
      if (keys !== this.boundKeys) {
        this.boundKeys = keys;
        const bindings = [];
        for (const [id, list] of Object.entries(state.keys ?? {})) {
          list.forEach((key, i) => bindings.push({ keystroke: piKeyToKeystroke(key), action: `pi:${id}:${i}`, context: "ChatComposer > Input" }));
        }
        if (bindings.length > 0) cx.bind_keys(bindings);
        cx.notify();
      }
      const dialog = state.editorFocused === false;
      if (dialog && !this.piDialog) {
        // A projected dialog takes focus in the visible view; never focus its hidden terminal.
        if (this.hiddenTerminal()) {
          this.input.blur();
          this.fieldFocused = false;
        } else run("pane.focus", { terminal: this.terminal() });
        this.dialogExpectedUntil = 0;
        cx.notify();
      }
      if (!dialog && this.piDialog && this.hiddenTerminal()) {
        cx.timer.after(50, () => {
          if (this.state().editorFocused !== false && focused()?.terminal === this.terminal()) this.input.focus();
        });
      }
      this.piDialog = dialog;
      // The app may have lost the footer height request: setFooterHeight sends the same figure again every few seconds.
      if (this.requestedHeight >= 0) this.setFooterHeight(this.requestedHeight, cx);
      // The composer is for Pi: with a shell or another program in the pane, nothing is drawn and the footer is as low as it goes.
      const running = this.piRunning();
      if (running !== this.piShown) {
        this.piShown = running;
        if (running) this.requestedHeight = -1;
        else this.setFooterHeight(0, cx);
        cx.notify();
      }
      if (FOCUS_FOLLOWS_PANE && this.piShown && !dialog && Date.now() > this.dialogExpectedUntil && !this.fieldFocused && focused()?.terminal === this.terminal()) {
        this.input.focus();
      }
      this.tickUi(cx, state);
    });
  }

  /**
   * Answer mode follows the route's editor: entering gives the keyboard to the answer's field, and the first tick
   * after it closes (or moves to the window) gives it back to the message box. The App does not restore focus itself.
   */
  tickAnswer(cx) {
    const route = this.answerRoute();
    if (!route) return;
    this.answerWatch ??= route.editor.watch(() => cx.notify());
    route.editor.schedule ??= (ms, fn) => cx.timer.after(ms, fn);
    const answering = this.answering();
    const windowOpen = route.windowOpen();
    if (answering === Boolean(this.wasAnswering) && windowOpen === Boolean(this.wasAnswerWindowOpen)) return;
    this.wasAnswering = answering;
    this.wasAnswerWindowOpen = windowOpen;
    cx.notify();
    if (windowOpen || route.canFocusComposer?.() === false) return;
    // Escape in the floating window normally returns to the ordinary draft even though the answer was not drawn here.
    if (answering) route.editor.input.focus();
    else this.input.focus();
  }

  tickUi(cx, state = this.state()) {
    this.tickAnswer(cx);
    if (this.rpcSendMenuIndex !== null && !this.canShowRpcSendMenu()) this.closeRpcSendMenu(cx);
    if (this.rpc && this.picker && !this.canSelectModel(state)) this.closePicker(cx);
    if (this.errorText && !this.pendingNativeEdit?.conflict && !this.pendingNativeEdit?.retained && !this.viewDraftRetained && this.viewDraftConflict === null && Date.now() - this.errorAt > ERROR_MS) {
      this.error = null;
      cx.notify();
    }
    // A bubble opens when the pointer has rested on its trigger for a moment, and closes a moment
    // after the pointer left both the trigger and the bubble.
    for (const h of Object.values(this.hovers)) {
      if (h.over && !h.open && !this.picker && Date.now() - h.since >= USAGE_HOVER_MS) {
        h.open = true;
        cx.notify();
      }
      if (h.open && !h.over && !h.onBubble && Date.now() - h.left >= USAGE_LEAVE_MS) {
        h.open = false;
        cx.notify();
      }
      if (!h.open) h.onBubble = false;
    }
    // Refresh status and attachment placeholders while work is still in flight.
    const loading = state.busy === true || this.pendingCount() > 0 || [...this.previews.values()].some((p) => p.state === "loading");
    if (!loading && !this.previewsChanged) return;
    this.previewsChanged = false;
    cx.notify();
  }

  syncRpcFollowUpKeys(cx) {
    if (!this.busySend) return;
    this.rpcFollowUpKeys = (this.state().followUpKeys ?? []).filter(key => !RPC_EDITOR_SEND_KEYS.has(piKeyToKeystroke(key)));
    const newBindings = [];
    for (const key of this.rpcFollowUpKeys) {
      const keystroke = piKeyToKeystroke(key);
      if (this.rpcFollowUpBindings.has(keystroke)) continue;
      this.rpcFollowUpBindings.add(keystroke);
      newBindings.push({ keystroke, action: "rpc-send-follow-up", context: `(RpcComposer && ${followUpFlag(keystroke)}) > Input` });
    }
    if (newBindings.length) cx.bind_keys(newBindings);
  }

  /** The draft belongs to the same Pi session when its view closes and reopens. */
  syncRpcDraft() {
    const sessionId = this.state().sessionId;
    if (!sessionId || !this.rpc.writable() || this.rpcDraftSession === sessionId) return;
    this.rpcDraftSession = sessionId;
    if (this.input.value()) return;
    try {
      this.input.set_value(localStorage.getItem(this.rpc.draftKey(sessionId)) ?? "");
    } catch (error) {
      this.error = `Could not restore the draft: ${error.message}`;
    }
  }

  persistRpcDraft() {
    if (!this.rpcDraftSession || !this.rpc.writable()) return;
    try {
      const key = this.rpc.draftKey(this.rpcDraftSession);
      const text = this.input.value();
      if (text) localStorage.setItem(key, text); else localStorage.removeItem(key);
    } catch (error) {
      this.error = `Could not save the draft: ${error.message}`;
    }
  }

  requestRpcStop(cx) {
    if (this.stopping || !this.rpc.writable()) return;
    this.stopping = true;
    cx.spawn(async next => {
      try { await this.rpc.request("abort"); }
      catch (error) { this.error = error.message; }
      finally { this.stopping = false; next.notify(); }
    });
  }

  sendRpc(cx, streamingBehavior = "steer") {
    // Belt and braces: no code path may send the ordinary message while an answer is in the field.
    if (this.answering()) return;
    const raw = this.input.value();
    const state = this.state();
    const staged = this.stagedShown(state);
    const revision = this.rpcDraftRevision;
    const sessionId = state.sessionId;
    const deferAnswerWait = streamingBehavior === "steer" && state.busy === true && state.canDeferAnswerWait === true;
    if (!this.rpc.writable() || this.sending || (!raw.trim() && staged.length === 0)) return;
    if (this.pendingCount()) {
      this.error = "Wait for the attachments to finish before sending.";
      cx.notify();
      return;
    }
    this.sending++;
    this.error = null;
    this.rpcSendError = null;
    this.closeRpcSendMenu(cx);
    cx.notify();
    cx.spawn(async next => {
      try {
        const result = await this.rpc.request("prompt", { message: raw, streamingBehavior, ...(deferAnswerWait ? { deferAnswerWait: true } : {}) });
        // A handled input may not have sent attachments at all. Only hide them
        // after a started/queued prompt, or the broker's accepted acknowledgement.
        if ((result?.ok === true || result?.disposition === "started" || result?.disposition === "queued") && !/^[!/]/.test(raw.trim())) {
          for (const item of staged) this.stagedSent.add(item.id);
        }
        // Keep edits made while Pi acknowledged the sent text. A strict extension
        // still contains that sent prefix; only the appended text remains a draft.
        if ((result?.ok === true || result?.disposition === "started" || result?.disposition === "queued") &&
            !this.rpcClosed && sessionId && this.state().sessionId === sessionId && this.rpc.writable()) {
          const current = this.input.value();
          if (current === raw && this.rpcDraftRevision === revision) {
            this.input.set_value("");
            this.persistRpcDraft();
          } else if (raw && current.length > raw.length && current.startsWith(raw)) {
            const selection = this.input.selected_range();
            this.input.set_value(current.slice(raw.length));
            this.input.set_selected_range({ start: Math.max(0, selection.start - raw.length), end: Math.max(0, selection.end - raw.length) });
            this.persistRpcDraft();
          }
        }
        this.historyAt = -1;
      } catch (error) {
        if (!this.rpcClosed) {
          if (this.busySend) this.rpcSendError = rpcSendMessage(error.message);
          else this.error = rpcSendMessage(error.message);
        }
      } finally {
        this.sending--;
        if (!this.rpcClosed) next.notify();
      }
    });
  }

  closeRpc() {
    this.persistRpcDraft();
    this.rpcClosed = true;
    this.answerWatch?.();
    const editor = this.answerRoute()?.editor;
    editor?.client.close();
    editor?.input.release();
    this.input.release();
    this.modelSearch?.release();
    this.pickerFocus?.release();
  }

  /** Make the previews folder (once per run) and clear out the previews older than a few days, without making a thumbnail wait for it. */
  previewFolder(folder) {
    this.previewFolderReady ??= exec("cmd.exe", ["/d", "/c", "mkdir", folder])
      .catch(() => {})
      .then(() => {
        exec("powershell.exe", [
          "-NoProfile",
          "-Command",
          `Get-ChildItem -LiteralPath '${folder.replace(/'/g, "''")}' -File | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-${PREVIEW_KEEP_DAYS}) } | Remove-Item -Force`,
        ]).catch(() => {});
      });
    return this.previewFolderReady;
  }

  /**
   * The thumbnail of an image: `image()` reads only inside the app's folder, so the file is copied there
   * the first time it is shown. Returns its state; the copy finishes in the background.
   */
  preview(source) {
    const known = this.previews.get(source);
    if (known) return known;
    const windows = /^[A-Za-z]:|\\/.test(appHome());
    const separator = windows ? "\\" : "/";
    const extension = /\.[A-Za-z0-9]+$/.exec(source)?.[0] ?? ".png";
    const name = `${hash(source)}${extension.toLowerCase()}`;
    const entry = { rel: `${PREVIEW_DIR}/${name}`, state: "loading" };
    this.previews.set(source, entry);
    const folder = `${appHome()}${separator}${PREVIEW_DIR}`;
    const target = `${folder}${separator}${name}`;
    const quote = (text) => text.replace(/'/g, "''");
    // PowerShell takes a few hundred milliseconds just to start, which the thumbnail waits for; cmd's copy takes a few
    // tens. The folder is made once, and the clean-up of old previews runs once, in the background.
    const cmdSafe = !this.rpc && windows && !/["%]/.test(source + target);
    const copy = cmdSafe
      ? this.previewFolder(folder).then(() => exec("cmd.exe", ["/d", "/c", "copy", "/Y", source, target]))
      : windows
      ? exec("powershell.exe", [
          "-NoProfile",
          "-Command",
          `New-Item -ItemType Directory -Force -Path '${quote(folder)}' | Out-Null; ` +
            `Get-ChildItem -LiteralPath '${quote(folder)}' -File | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-${PREVIEW_KEEP_DAYS}) } | Remove-Item -Force; ` +
            `Copy-Item -LiteralPath '${quote(source)}' -Destination '${quote(target)}' -Force`,
        ])
      : exec("sh", [
          "-c",
          'mkdir -p "$1" && find "$1" -type f -mtime +' + PREVIEW_KEEP_DAYS + ' -delete; cp -f "$2" "$3"',
          "sh",
          folder,
          source,
          target,
        ]);
    copy
      .then((result) => {
        entry.state = result.code === 0 ? "ready" : "failed";
        this.previewsChanged = true;
      })
      .catch(() => {
        entry.state = "failed";
        this.previewsChanged = true;
      });
    return entry;
  }

  /** How many clipboard reads the extension still owes an answer to (the loading tiles). */
  pendingCount() {
    if (this.pendingRequested === 0) return 0;
    if (!this.rpc && Date.now() - this.pendingSince > PENDING_MAX_MS) {
      this.pendingRequested = 0;
      return 0;
    }
    const left = this.pendingRequested - (this.state().attached - this.pendingBase);
    if (left <= 0) {
      this.pendingRequested = 0;
      this.previewsChanged = true;
      return 0;
    }
    return left;
  }

  /**
   * Ask the extension to stage something for the next message (the clipboard's files and images, or the
   * files and URLs in a text); a loading tile shows until it answers. The message text is never touched.
   */
  stage(request, cx) {
    if (this.rpc && (!this.state().attachments || !this.rpc.writable())) return;
    if (this.pendingCount() === 0) {
      this.pendingBase = this.state().attached;
      this.pendingRequested = 0;
    }
    this.pendingRequested += 1;
    this.pendingSince = Date.now();
    if (this.rpc) {
      const base = this.pendingBase;
      this.sendRequest(request).catch(error => {
        if (this.pendingBase === base && this.pendingRequested > 0) this.pendingRequested--;
        this.error = String(error?.message ?? error);
        cx.notify();
      });
    } else this.request(request, cx);
    cx.notify();
  }

  /** Read the clipboard on Pi's machine and stage its files and images. */
  attach(cx) {
    this.stage({ action: "attach-clipboard" }, cx);
  }

  terminal() {
    return this.rpc ? "rpc" : props()?.terminal;
  }

  paneInfo() {
    const pane = props()?.pane;
    return panes().find((item) => item.pane === pane);
  }

  hiddenTerminal() {
    if (this.rpc) return false;
    return paneUsesHiddenTerminal(this.paneInfo());
  }

  /** Restore the draft once on reload and reconcile it after each TUI visit. */
  syncPaneView(cx) {
    const view = this.paneInfo()?.view;
    const state = this.state();
    // A pane never switched has no view label, so Pi does not know the view Herdr shows: have Herdr write it.
    const confirm = paneViewToConfirm({ paneView: view, state });
    if (confirm && Date.now() - this.viewConfirmedAt > VIEW_CONFIRM_MS) {
      this.viewConfirmedAt = Date.now();
      try {
        const result = run("pane.view", { view: confirm, pane: props()?.pane });
        if (result && typeof result.catch === "function") result.catch(() => {});
      } catch {}
    }
    if (this.lastPaneView === "gui" && view === "tui" && !this.viewDraftPending) {
      this.viewDraftPending = { baseline: this.input.value(), minEpoch: this.lastGuiEpoch, instance: this.lastGuiInstance };
      this.viewDraftInitial = false;
    }
    if (this.lastPaneView === "tui" && view === "gui") {
      if (!this.viewDraftPending) {
        const uncertain = this.viewDraftTouched || this.input.value() !== "";
        this.viewDraftPending = { baseline: uncertain ? undefined : "", uncertain, minEpoch: this.lastGuiEpoch, instance: this.lastGuiInstance };
      }
    }
    if (view === "gui" && this.lastPaneView === "gui" && !this.viewDraftPending && state.view === "gui" &&
        this.lastGuiEpoch >= 0 && state.viewInstance === this.lastGuiInstance && state.viewEpoch >= this.lastGuiEpoch + 2) {
      this.viewDraftPending = { baseline: this.lastGuiDraft, uncertain: this.lastGuiDraft === undefined, minEpoch: this.lastGuiEpoch, instance: this.lastGuiInstance };
    }
    this.lastPaneView = view;
    if (view === "tui" && this.viewDraftPending) return;
    if (view === "gui" && !this.viewDraftPending && state.view === "gui") {
      this.lastGuiEpoch = state.viewEpoch ?? -1;
      this.lastGuiInstance = state.viewInstance;
      if (typeof state.editorText === "string" && this.input.value() === state.editorText) this.lastGuiDraft = state.editorText;
    }
    if (this.pendingNativeEdit || state.nativeEdit || this.viewDraftConflict !== null) return;
    if (view === "gui" && state.view === "tui") return;
    const pending = this.viewDraftPending;
    if (!pending && !this.viewDraftInitial) return;
    const outcome = viewDraftOutcome({ current: this.input.value(), touched: this.viewDraftTouched, state, ...pending });
    if (outcome.kind === "wait") return;
    if (outcome.kind === "retained") {
      if (!this.viewDraftRetained) {
        this.viewDraftRetained = true;
        this.error = "The draft is too large for the composer. Switch to TUI to recover it.";
        cx.notify();
      }
      return;
    }
    this.viewDraftRetained = false;
    this.viewDraftInitial = false;
    if (outcome.kind === "conflict") {
      this.viewDraftConflict = outcome.text;
      this.error = "Both drafts are retained. Keep both to continue.";
    } else if (outcome.kind === "apply") {
      this.draftWanted = outcome.text;
      this.draftSent = outcome.text;
      this.draftSentSeq = state.draftSeq ?? 0;
      this.input.set_value(outcome.text);
      this.input.set_selected_range({ start: outcome.text.length, end: outcome.text.length });
    }
    this.viewDraftPending = null;
    if (view === "gui" && state.view === "gui") {
      this.lastGuiEpoch = state.viewEpoch ?? -1;
      this.lastGuiInstance = state.viewInstance;
      if (typeof state.editorText === "string" && this.input.value() === state.editorText) this.lastGuiDraft = state.editorText;
    }
    cx.notify();
  }

  keepViewDraftConflict(cx) {
    if (this.viewDraftConflict === null) return;
    const text = mergeNativeEditConflict(this.viewDraftConflict, this.input.value());
    this.viewDraftConflict = null;
    this.input.set_value(text);
    this.input.set_selected_range({ start: text.length, end: text.length });
    this.error = null;
    this.mirror();
    cx.notify();
  }

  keepBothDrafts(cx) {
    if (this.pendingNativeEdit?.conflict) this.keepNativeEditConflict(cx);
    else this.keepViewDraftConflict(cx);
  }

  /** Read the App snapshot (no core request). Only changed labels are decoded. */
  syncComposerState(cx) {
    const address = this.terminal();
    const currentFocus = focused();
    const allPanes = panes();
    const pane = allPanes.find((item) => item.pane === props()?.pane);
    const eligible = composerReaderVisible(pane, allPanes, currentFocus?.tab, herdr.window?.()?.visible, props()?.streamView);
    const terminal = eligible && terminals().find((item) => item.address === address);
    const visible = Boolean(terminal && runsPi(terminal.foreground));
    const wasVisible = this.composerVisible;
    this.composerVisible = visible;
    if (!visible) {
      this.stateReader.setVisible(false);
      return;
    }
    const connected = this.stateReader.connected(address);
    const changed = this.stateReader.update(terminal?.address, terminal?.labels?.[STATE_LABEL]);
    this.stateReader.setVisible(true);
    if (!wasVisible || (connected && !this.stateReader.connected(address))) this.beat();
    if (changed) this.composerStateChanged(cx);
  }

  composerStateChanged(cx) {
    this.syncPaneView(cx);
    this.acceptNativeEdit(this.state(), cx);
    cx.notify();
  }

  /** Only a complete, current snapshot can drive editor recovery and acknowledgements. */
  state() {
    const state = this.rpc ? { ...EMPTY_STATE, ...this.rpc.state() } : this.stateReader?.state(this.terminal()) ?? EMPTY_STATE;
    if (this.mode !== "gui-v2" || this.picker !== "model") return state;
    const catalogue = this.modelCatalogue;
    if (!catalogue || catalogue.sessionId !== state.sessionId || catalogue.status !== "ready") {
      return { ...state, models: [], modelScopeStatus: catalogue?.sessionId === state.sessionId && catalogue?.status === "error" ? "error" : "loading" };
    }
    return { ...state, models: catalogue.models, modelScopeStatus: catalogue.scope === "scoped" && !catalogue.models.length ? "scoped-empty" : "ready" };
  }

  /**
   * The box is as high as its content (the field's auto-grow, the chips row, an error line); ask the app
   * for a footer that high. The layout's own `height` is the minimum. An app without the command keeps the
   * layout's height, and the field then scrolls inside its first row.
   */
  fit(boxHeight, cx) {
    // `on_size_change` reports window px, `pane.header_height` takes layout px: with a zoom other than 1 the
    // raw figure made the footer that much too tall, a gap between the chat and the box.
    const zoom = Number(settings().zoom) > 0 ? Number(settings().zoom) : 1;
    this.setFooterHeight(Math.ceil(boxHeight / zoom + FOOTER_PAD_TOP + FOOTER_PAD_BOTTOM), cx);
  }

  /** Whether the program in the pane is Pi: the composer is drawn only then (the footer shrinks to nothing otherwise). */
  piRunning() {
    const address = this.terminal();
    return runsPi(terminals().find((t) => t.address === address)?.foreground);
  }

  /** Ask the app for a footer `px` high (see fit()). */
  setFooterHeight(px, cx) {
    if (!this.growable) return;
    // The request lives in the app and is dropped by anything that asks for the header height without `px`
    // (`herdr-app do pane.header_height`), so the same figure is sent again every few seconds.
    const now = Date.now();
    if (px === this.requestedHeight && now - (this.requestedAt ?? 0) < FOOTER_REASSERT_MS) return;
    this.requestedHeight = px;
    this.requestedAt = now;
    const pane = props()?.pane;
    const failed = () => {
      this.growable = false;
      this.input.set_auto_grow(1, 1);
      cx.notify();
    };
    try {
      const result = run("pane.header_height", { pane, px });
      if (result && typeof result.catch === "function") result.catch(failed);
    } catch {
      failed();
    }
  }

  /** Warm the clipboard worker only for the composer with the keyboard in the active window. */
  clipboardIntent(focus = false) {
    if (this.rpc) return;
    const terminal = this.terminal();
    if (!terminal || !this.piShown || focused()?.terminal !== terminal ||
        !window.is_window_active?.() || this.state().clipboardWarm !== true) return;
    const now = Date.now();
    if (!focus && now - (this.clipboardIntentAt ?? 0) < CLIPBOARD_INTENT_INTERVAL_MS) return;
    this.clipboardIntentAt = now;
    hc(["label", terminal, `${CLIPBOARD_INTENT_LABEL}=${now}`]).catch(() => {});
  }

  /** Tell the Pi extension that this composer is alive. */
  beat() {
    const terminal = this.terminal();
    if (!terminal || !this.composerVisible) return;
    this.beatChain = (this.beatChain ?? Promise.resolve()).then(() => {
      if (!this.composerVisible || terminal !== this.terminal()) return;
      // Old Pi versions parse the value as a number. Only a working stream adds the capability marker.
      const marker = this.stateReader?.connected(terminal) ? ".25" : "";
      return hc(["label", terminal, `${COMPOSER_LABEL}=${Date.now()}${marker}`]);
    }).catch(() => {});
  }

  /**
   * Hand a control request to Pi: through the request label when the extension follows it (about 10 ms, in
   * order), else pasted with `hc send` (about 200 ms).
   */
  sendRequest(request) {
    if (this.rpc) return this.rpc.request("control", { request });
    const terminal = this.terminal();
    if (!terminal) return Promise.resolve();
    if (this.state().requestLabel === true) {
      this.requestId += 1;
      const value = requestLabel(`${Date.now()}-${this.requestId}`, request);
      if (value !== undefined) {
        const written = this.labelChain.then(() => hc(["label", terminal, `${REQUEST_LABEL}=${value}`]));
        this.labelChain = written.catch(() => {});
        return written;
      }
    }
    if (this.hiddenTerminal()) return Promise.reject(new Error("Pi's composer bridge is not ready. Switch to TUI or try again."));
    return hc(["send", terminal, control(request)]);
  }

  /** Paste a control request into Pi. */
  request(request, cx) {
    this.sendRequest(request).catch((e) => {
      this.error = String(e?.message ?? e);
      cx.notify();
    });
  }

  completionSnapshot() {
    const text = this.input.value();
    const range = this.input.selected_range();
    if (range.start !== range.end) return null;
    return { text, cursor: range.end, key: JSON.stringify([text, range.end]) };
  }

  askCompletion(explicit = false) {
    if (this.pendingNativeEdit) return;
    if (!this.state().providerCompletion) {
      const prefix = atPrefix(this.input.value());
      if (prefix === null || prefix === this.completionAsked) return;
      this.completionAsked = prefix;
      this.sendRequest({ action: "complete", id: prefix, prefix }).catch(() => {});
      return;
    }
    const snapshot = this.completionSnapshot();
    if (!snapshot || (!explicit && snapshot.key === this.completionAsked)) return;
    this.completionAsked = snapshot.key;
    this.completionId = `${Date.now()}-${++this.requestId}`;
    const before = snapshot.text.slice(0, snapshot.cursor);
    const slashName = !before.includes("\n") && /^\s*\/[^\s]*$/.test(before);
    const force = explicit && !slashName;
    const request = { action: "complete", id: this.completionId, text: snapshot.text, cursor: snapshot.cursor, force };
    const terminal = this.terminal();
    const label = providerRequestLabel(this.state().requestLabel === true, this.completionId, request);
    if (!terminal || label === undefined) {
      this.completionAutoAccept = null;
      if (explicit) this.error = "Completion is unavailable for this draft; shorten it and try again.";
      return;
    }
    this.completionAutoAccept = force ? { id: this.completionId, key: snapshot.key } : null;
    this.labelChain = this.labelChain.then(() => hc(["label", terminal, `${REQUEST_LABEL}=${label}`])).catch(() => {});
  }

  /** The GUI v2 broker can complete paths while Pi is blocked. Send only the path prefix, never the draft. */
  async answerComplete(prefix) {
    const response = await this.rpc?.request("control", { request: { action: "complete-files", prefix } });
    return Array.isArray(response?.items) ? response.items.filter(item => typeof item === "string") : [];
  }

  /** The answer route of this composer (see answer-editor.js), or undefined: then nothing here changes. */
  answerRoute() {
    return this.rpc?.answer;
  }

  /** An editor is open for this pane's form, whether it is shown here, in a window or suspended by Alt+Q. */
  answerable() {
    return Boolean(this.answerRoute()?.editor.active());
  }

  /** The answer is typed in this composer's field now (not in the floating window, not suspended). */
  answering() {
    const route = this.answerRoute();
    return Boolean(route && route.editor.active() && !route.editor.suspended && !route.windowOpen?.());
  }

  /** The field that takes keys, pastes and focus: the answer's while answering, else the message's. */
  editInput() {
    return this.answering() ? this.answerRoute().editor.input : this.input;
  }

  /** Save the answer in the form; never a message. */
  async saveAnswer({ advance = false } = {}, cx) {
    const route = this.answerRoute();
    if (!route) return;
    await route.save({ advance });
    cx.notify();
    // The editor is gone: the message box is back and gets the keyboard.
    if (!route.editor.active()) this.input.focus();
  }

  /** Esc, Restore, focus loss and the like: the text stays in the answer draft, the editor closes. */
  async leaveAnswer(reason, cx) {
    const route = this.answerRoute();
    if (!route) return;
    const result = await route.leave(reason);
    cx.notify();
    if (result.closed) this.input.focus();
  }

  /** The open menu's rows, or null when no menu is open. */
  menuItems() {
    if (this.answering()) return this.answerRoute().editor.menuItems();
    if (this.menuDismissed || this.picker) return null;
    const value = this.input.value();
    const state = this.state();
    const snapshot = this.completionSnapshot();
    if (snapshot && snapshot.key === this.completionAsked && state.completion?.id === this.completionId) {
      const commandName = /^\/[^\s/]*$/.test(value.slice(0, snapshot.cursor));
      return state.completion.items.filter((item) => typeof item === "object" && item !== null)
        .map((item) => ({ ...item, label: commandName ? `/${item.label}` : item.label, insert: value.slice(0, item.start) + item.insert + value.slice(item.end) }));
    }
    const prefix = atPrefix(value);
    if (!state.providerCompletion && prefix !== null && state.completion?.id === prefix) {
      const head = value.slice(0, value.length - prefix.length);
      return state.completion.items.map((path) => ({ label: path, hint: "", insert: `${head}${path}${path.endsWith("/") ? "" : " "}` }));
    }
    // Older extensions and the interval before the provider answers retain the command menu.
    const slash = slashMatches(value, state.commands);
    if (slash) return slash.map((c) => ({ label: `/${c.name}`, hint: c.description ?? "", insert: `/${c.name} `, interactive: c.interactive }));
    return null;
  }

  pickMenuItem(item, cx) {
    if (this.answering()) {
      this.answerRoute().editor.pickMenuItem(item);
      cx.notify();
      return;
    }
    this.input.set_selected_range({ start: 0, end: this.input.value().length });
    this.input.replace(item.insert);
    const cursor = item.cursor ?? item.insert.length;
    this.input.set_selected_range({ start: cursor, end: cursor });
    this.mirror();
    this.menuIndex = 0;
    cx.notify();
  }

  /** Stage files (the picker, a drop): the extension reads them on Pi's machine and converts Windows paths. */
  addFiles(paths, cx) {
    if (paths.length === 0 || (this.rpc && (!this.state().attachments || !this.rpc.writable()))) return;
    this.stage({ action: "stage", text: paths.map((path) => `"${path}"`).join("\n") }, cx);
  }

  pick(cx) {
    cx.spawn(async (cx) => {
      try {
        const picked = await pickFiles({ prompt: "Attach", multiple: true });
        if (picked) this.addFiles(picked, cx);
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  /** Take Pi's native editor result only if the field still holds the draft that was handed over. */
  acceptNativeEdit(state, cx) {
    const result = state.nativeEdit;
    this.pendingNativeEdit = recoverNativeEdit(this.pendingNativeEdit, result, this.lastNativeEditAck);
    const pending = this.pendingNativeEdit;
    if (!pending) return;
    if (nativeEditAcknowledged(pending, state)) {
      this.lastNativeEditAck = pending.id;
      this.pendingNativeEdit = null;
      this.nativeEditConflict = null;
      this.mirror();
      cx.notify();
      return;
    }
    if (pending.acking || (pending.ackRetryAt && Date.now() < pending.ackRetryAt)) return;
    const outcome = pending.applied ? { kind: "ack" } : nativeEditOutcome(pending, result, this.input.value());
    if (outcome.kind === "wait") return;
    if (pending.external && !pending.focusReturned) {
      pending.focusReturned = true;
      if (focused()?.terminal === this.terminal() && !this.fieldFocused) this.input.focus();
    }
    if (outcome.kind === "retained") {
      if (!pending.retained) {
        pending.retained = true;
        this.error = outcome.error;
        cx.notify();
      }
      return;
    }
    if (outcome.kind === "conflict") {
      this.nativeEditConflict = outcome.text;
      if (!pending.conflict) {
        pending.conflict = true;
        this.error = "Both drafts are retained. Keep both to continue.";
        cx.notify();
      }
      return;
    }
    if (outcome.kind === "error") {
      this.error = outcome.error;
    } else if (outcome.kind === "apply") {
      this.viewDraftInitial = false;
      this.input.set_value(outcome.text);
      this.input.set_selected_range({ start: outcome.text.length, end: outcome.text.length });
      this.draftWanted = outcome.text;
      this.draftSent = outcome.text;
      this.draftSentSeq = 0;
      this.historyAt = -1;
      this.error = null;
    }
    if (!pending.applied) pending.resultRev = state.rev;
    pending.applied = true;
    pending.original = this.input.value();
    pending.acking = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const sent = await this.enqueue(() => this.sendRequest({ action: "native-edit-ack", id: pending.id }));
        if (sent?.code !== 0) throw new Error((sent?.stderr || sent?.stdout || "Could not acknowledge the editor result").trim());
        if (this.pendingNativeEdit !== pending) return;
        pending.ackSent = true;
        pending.acking = false;
        pending.ackRetryAt = Date.now() + 1000;
        cx.notify();
      } catch (error) {
        if (this.pendingNativeEdit !== pending) return;
        pending.acking = false;
        pending.ackRetryAt = Date.now() + 1000;
        this.error = String(error?.message ?? error);
        cx.notify();
      }
    });
  }

  /** Keep both versions after the field changed while Pi was editing. */
  keepNativeEditConflict(cx) {
    const pending = this.pendingNativeEdit;
    const state = this.state();
    if (!pending?.conflict || typeof this.nativeEditConflict !== "string" || state.nativeEdit?.id !== pending.id) return;
    const text = mergeNativeEditConflict(this.nativeEditConflict, this.input.value());
    this.input.set_value(text);
    this.input.set_selected_range({ start: text.length, end: text.length });
    pending.conflict = false;
    pending.applied = true;
    pending.resultRev = state.rev;
    pending.original = text;
    this.nativeEditConflict = null;
    this.error = null;
    this.acceptNativeEdit(state, cx);
    cx.notify();
  }

  /** Retry the same operation id after uncertain delivery; Pi runs each id at most once. */
  sendNativeEdit(pending, terminal, cx) {
    if (!terminal || pending.sending || this.pendingNativeEdit !== pending) return;
    pending.sending = true;
    cx.spawn(async (cx) => {
      try {
        await this.labelChain;
        await this.sendChain;
        if (this.pendingNativeEdit !== pending) return;
        if (!pending.request) {
          this.draftSeq = Math.max(this.draftSeq, this.state().draftSeq ?? 0);
          pending.request = { action: "native-edit", id: pending.id, key: pending.key, text: pending.original, seq: this.draftSeq };
        }
        const envelopeId = `${Date.now()}-${++this.requestId}`;
        const label = nativeEditRequestLabel(this.state().requestLabel === true, envelopeId, pending.request);
        if (label === undefined) {
          if (pending.attempted) throw new Error("The editor request channel is unavailable.");
          this.pendingNativeEdit = null;
          if (pending.external && focused()?.terminal === terminal && !this.fieldFocused) this.input.focus();
          this.error = "The editor action is unavailable for this draft. Shorten it or try again when Pi reconnects.";
          this.mirror();
          cx.notify();
          return;
        }
        pending.attempted = true;
        const sent = await this.enqueue(() => {
          const written = this.labelChain.then(() => hc(["label", terminal, `${REQUEST_LABEL}=${label}`]));
          this.labelChain = written.catch(() => {});
          return written;
        });
        if (sent?.code !== 0) throw new Error((sent?.stderr || sent?.stdout || "Could not start the editor action").trim());
        pending.requestFailed = false;
        pending.retryAt = Date.now() + 3000;
      } catch (error) {
        if (this.pendingNativeEdit !== pending) return;
        pending.requestFailed = true;
        pending.retryAt = Date.now() + 1000;
        this.error = `Could not confirm the editor action; retrying: ${String(error?.message ?? error)}`;
        cx.notify();
      } finally {
        pending.sending = false;
      }
    });
  }

  /** Give the current field to Pi before invoking its configured native editor action. */
  startNativeEdit(key, terminal, cx, external = false) {
    if (this.pendingNativeEdit) {
      this.error = "Wait for the current editor action to finish.";
      cx.notify();
      return;
    }
    const requestId = `${Date.now()}-${++this.requestId}`;
    const text = this.input.value();
    const pending = { id: requestId, key, original: text, acking: false, conflict: false, external };
    this.pendingNativeEdit = pending;
    this.nativeEditConflict = null;
    cx.notify();
    if (external) run("pane.focus", { terminal });
    this.sendNativeEdit(pending, terminal, cx);
  }

  /**
   * A Pi shortcut reached the field: forward the key to the pane, as Pi's own input line would act on it.
   * A key the field itself needs stays with it (`cx.propagate()`): Ctrl+C with a selection copies, Ctrl+D
   * in a field with text deletes forward.
   */
  piKey(id, key, cx) {
    if (this.answering()) return cx.propagate();
    const value = this.input.value();
    const range = this.input.selected_range();
    const terminal = this.terminal();
    if (!terminal) return;
    if (id === "app.clear" && range.start !== range.end) return cx.propagate();
    const viewAction = this.hiddenTerminal() && viewActionForPiKey(id);
    if (viewAction) {
      const command = composerViewCommand(props()?.pane, viewAction);
      if (command) run(command);
      return;
    }
    if (this.hiddenTerminal() && id === "app.interrupt") {
      this.stop(cx);
      return;
    }
    if (this.hiddenTerminal() && id !== "app.message.dequeue") {
      this.error = "This shortcut is unavailable in GUI mode. Switch to TUI to use it.";
      cx.notify();
      return;
    }
    if (this.pendingNativeEdit) {
      if (id === "app.clear") {
        this.input.set_value("");
        cx.notify();
      } else if (!this.pendingNativeEdit.conflict && !this.pendingNativeEdit.retained) {
        this.error = "Wait for the editor action to finish.";
        cx.notify();
      }
      return;
    }
    if (id === "app.interrupt") {
      this.onKey("escape", cx);
      return;
    }
    if (id === "app.exit" && value !== "") return cx.propagate();
    if (id === "app.message.dequeue" || id === "app.editor.external") {
      this.startNativeEdit(key, terminal, cx, id === "app.editor.external");
      return;
    }
    if (id === "app.message.followUp") {
      if (value.trim() !== "") this.send(cx, piKeyToHc(key));
      return;
    }
    hc(["keys", terminal, piKeyToHc(key)]).catch(() => {});
    // Ctrl+C clears Pi's editor; the field it mirrors is cleared too.
    if (id === "app.clear" && value !== "") {
      this.input.set_value("");
      cx.notify();
    }
  }

  /** Stop the turn Pi is working on, as Esc does in Pi. */
  stop(cx) {
    if (this.rpc) return this.requestRpcStop(cx);
    const terminal = this.terminal();
    if (terminal && this.hiddenTerminal()) this.request({ action: "interrupt" }, cx);
    else if (terminal) hc(["keys", terminal, "esc"]).catch(() => {});
    cx.notify();
  }

  /** Run an `hc` call after the ones queued before it: drafts and messages reach Pi in the order they were made. */
  enqueue(task) {
    this.inflight += 1;
    const run = this.sendChain.then(task);
    this.sendChain = run.catch(() => {}).finally(() => {
      this.inflight -= 1;
    });
    return run;
  }

  /**
   * Keep Pi's editor equal to the field: the text goes over as a `draft` request whenever it changed, the
   * latest text only (requests that pile up while one is on its way collapse into one). Commands are not
   * mirrored: a delayed label could otherwise restore a command after it has been submitted.
   */
  mirror() {
    if (this.rpc) return;
    if (this.sending > 0 || this.pendingNativeEdit || this.viewDraftPending || this.viewDraftRetained || this.viewDraftConflict !== null || (this.hiddenTerminal() && this.state().editorFocused === false)) return;
    const terminal = this.terminal();
    const value = this.input.value();
    const wanted = this.state().draftBarrier === true ? value : /^[/!]/.test(value.trimStart()) ? "" : value;
    // An extension that predates the mirror does not know the request: it would paste it as text. Its state has no draftSeq.
    if (!terminal || this.state().draftSeq === undefined || wanted === this.draftWanted) return;
    this.draftWanted = wanted;
    // The extension follows a label: writing it takes about 10 ms, pasting a request about 200. Labels are
    // written one after another, never overtaking each other; a field too long for a label goes the slow way.
    const viaLabel = this.state().draftLabel === true;
    if (viaLabel) {
      const text = wanted;
      this.draftSeq = Math.max(this.draftSeq, this.state().draftSeq ?? 0);
      const seq = this.draftSeq + 1;
      const labelValue = draftLabel(seq, text);
      if (labelValue !== undefined) {
        this.draftSeq = seq;
        this.draftSent = text;
        this.draftSentSeq = seq;
        this.labelChain = this.labelChain
          .then(() => hc(["label", terminal, `${DRAFT_LABEL}=${labelValue}`]))
          .catch(() => {});
        return;
      }
    }
    if (this.draftQueued) return;
    this.draftQueued = true;
    this.enqueue(async () => {
      this.draftQueued = false;
      const text = this.draftWanted;
      if (text === this.draftSent) return;
      this.draftSeq = Math.max(this.draftSeq, this.state().draftSeq ?? 0);
      this.draftSeq += 1;
      this.draftSent = text;
      this.draftSentSeq = this.draftSeq;
      await hc(["send", terminal, control({ action: "draft", seq: this.draftSeq, text })]);
    }).catch(() => {});
  }

  send(cx, key = "enter") {
    // In answer mode every route to a send ends in saving the answer: the agent is not told anything.
    if (submitRoute({ answering: this.answering(), hasText: this.input.value().trim() !== "" }) === "commit-answer") {
      return this.saveAnswer({ advance: true }, cx);
    }
    if (this.rpc) return this.sendRpc(cx);
    if (this.hiddenTerminal() && this.state().editorFocused === false) {
      this.error = "Pi has a dialog open. Switch to TUI to use it.";
      cx.notify();
      return;
    }
    if (this.viewDraftPending || this.viewDraftRetained || this.viewDraftConflict !== null) {
      this.error = this.viewDraftRetained ? "The draft is too large for the composer. Switch to TUI to recover it." : this.viewDraftConflict !== null ? "Both drafts are retained. Keep both to continue." : "Wait for the editor draft to return.";
      cx.notify();
      return;
    }
    if (this.pendingNativeEdit) {
      if (!this.pendingNativeEdit.conflict && !this.pendingNativeEdit.retained) this.error = "Wait for the editor action to finish before sending.";
      cx.notify();
      return;
    }
    const raw = this.input.value();
    const text = raw.trim();
    const terminal = this.terminal();
    const state = this.state();
    const staged = this.stagedShown(state);
    if (!terminal || (!text && staged.length === 0)) return;
    this.sending += 1;
    // A slash command or a shell line takes no attachments (the extension keeps staged ones for later).
    const command = /^[/!]/.test(text);
    // The attachments leave the box with the message, not when the extension has taken them (that takes a moment).
    const leaving = command ? [] : staged.map((s) => s.id);
    for (const id of leaving) this.stagedSent.add(id);
    // The staged attachments ride with the message in an envelope; its text is exactly what was typed.
    // Always in an envelope: a plain paste would land in Pi's editor on top of the mirrored draft.
    let barrier;
    if (state.draftBarrier === true) {
      this.draftSeq = Math.max(this.draftSeq, state.draftSeq ?? 0) + 1;
      barrier = this.draftSeq;
    }
    const payload = envelope(text, [], !command, barrier);
    // Pi's editor already holds this text and the extension has said so: Enter is one key press, as in Pi.
    const fast =
      state.draftBarrier !== true && !this.hiddenTerminal() && !command && text !== "" && this.inflight === 0 && this.draftSentSeq > 0 && this.draftSent === raw && state.draftSeq === this.draftSentSeq;
    // Either way Pi's editor is empty after the message (a submit clears it, an envelope replaces it).
    this.draftWanted = "";
    this.draftSent = "";
    const opens = /^\/(\S+)/.exec(text);
    const interactive = opens ? state.commands.find((c) => c.name === opens[1])?.interactive : false;
    // The message leaves the field at once; `hc send` can take seconds, and a selector that Pi opens
    // holds it until it closes. A failed send puts the message back.
    this.input.set_value("");
    this.error = null;
    this.historyAt = -1;
    cx.notify();
    // The timer hands the pane the keyboard once Pi reports the dialog; until then the field must not take it back.
    if (interactive) this.dialogExpectedUntil = Date.now() + 3000;
    cx.spawn(async (cx) => {
      try {
        const result = fast ? await hc(["keys", terminal, key]) : await this.enqueue(() => hc(["send", terminal, payload]));
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || "send failed").trim().split("\n")[0]);
      } catch (e) {
        this.error = String(e?.message ?? e);
        if (this.input.value() === "") this.input.set_value(text);
        // The message did not go: its attachments come back.
        for (const id of leaving) this.stagedSent.delete(id);
      }
      this.sending -= 1;
      this.mirror();
      cx.notify();
    });
  }

  /** Walk the message history: -1 steps toward older, +1 toward newer. */
  walkHistory(step, cx) {
    const history = this.state().history;
    const next = historyStep(history, this.historyAt, step);
    // At the oldest message, Up still belongs to the history; with no history it belongs to the text field.
    if (next === null) return step < 0 && history.length > 0;
    if (this.historyAt === -1) this.historyDraft = this.input.value();
    this.historyAt = next;
    const text = this.historyAt === -1 ? this.historyDraft : history[this.historyAt];
    this.input.set_value(text);
    this.input.set_selected_range({ start: text.length, end: text.length });
    cx.notify();
    return true;
  }

  /**
   * The key-context flags the composer's key bindings (see BINDINGS) test. A bound key reaches the
   * composer only when its flag is set; every other key stays with the text field, which binds
   * Up, Down, Tab, Enter and Escape itself and runs before any key listener.
   */
  keyContext() {
    const state = this.state();
    const menu = this.menuItems();
    const flags = ["ChatComposer"];
    // An answer in the field: only its own keys apply. History, attachment removal and Pi's shortcuts belong to the message.
    if (this.answering()) {
      flags.push("answering", "answerable");
      const answerMenu = this.menuItems();
      if (answerMenu && answerMenu.length > 0) flags.push("menu", "pick");
      return flags.join(" ");
    }
    if (this.answerable()) flags.push("answerable");
    if (this.hiddenTerminal()) flags.push("gui");
    if (this.pendingNativeEdit?.conflict || this.viewDraftConflict !== null) flags.push("conflict");
    if (this.rpc) flags.push("RpcComposer");
    if (this.rpcSendMenuIndex !== null && this.canShowRpcSendMenu()) return [...flags, "rpcSendMenu"].join(" ");
    if (this.busySend && this.rpc.writable()) {
      for (const key of this.rpcFollowUpKeys) flags.push(followUpFlag(piKeyToKeystroke(key)));
    }
    if (this.picker) flags.push("picker");
    if (this.picker && this.rpc) flags.push("rpcPicker");
    if (this.mode === "gui-v2" && this.picker === "model" && !this.modelSearch.value().trim()) flags.push("rpcModelNavigate");
    if (menu && menu.length > 0) {
      flags.push("menu");
      // Enter on a command that is already complete sends it, as in Pi.
      if (this.input.value() !== menu[Math.min(this.menuIndex, menu.length - 1)].label) flags.push("pick");
    }
    if (state.busy) flags.push("busy");
    if (state.history.length > 0 && (this.input.value() === "" || this.historyAt !== -1)) flags.push("history");
    if (this.historyAt !== -1) flags.push("walking");
    if (this.input.value() === "" && this.stagedShown(state).length > 0) flags.push("unstage");
    return flags.join(" ");
  }

  /** Keep an attachment visible if Pi rejects its removal. */
  removeStaged(id, cx) {
    if (!this.rpc) {
      this.stagedSent.add(id);
      this.request({ action: "unstage", id }, cx);
      cx.notify();
      return;
    }
    this.sendRequest({ action: "unstage", id }).then(() => {
      this.stagedSent.add(id);
      cx.notify();
    }).catch(error => {
      this.error = String(error?.message ?? error);
      cx.notify();
    });
  }

  /** Backspace in an empty field removes its last attachment. */
  dropLastStaged(cx) {
    const shown = this.stagedShown(this.state());
    const last = shown[shown.length - 1];
    if (last) this.removeStaged(last.id, cx);
  }

  /**
   * Ctrl+V (Cmd+V): text goes into the field at the caret; a clipboard with no text (an image, files
   * copied in the file manager) is read by the Pi extension on Pi's machine and staged as chips.
   */
  paste(cx) {
    if (this.answering()) {
      // An answer: the text goes into the answer's field, an image goes to the answer's own images. Never staged for a message.
      const editor = this.answerRoute().editor;
      const answerText = cx.read_from_clipboard();
      if (answerText) editor.input.replace(answerText);
      else editor.attachClipboard();
      cx.notify();
      return;
    }
    const text = cx.read_from_clipboard();
    if (text) {
      this.input.replace(text);
      // Files and URLs in the pasted text are staged as well; the text stays in the field as pasted.
      if ((!this.rpc || this.state().attachments) && stageable(text)) this.stage({ action: "stage", text }, cx);
    } else if (!this.rpc || this.state().attachments) this.attach(cx);
    cx.notify();
  }

  /** A bound key: the menu, the picker, the history or the running turn wants it. */
  onKey(key, cx) {
    const menu = this.menuItems();
    if (this.answering()) {
      // Only the @ menu has keys in an answer; Tab leaves the field as in the message box.
      const editor = this.answerRoute().editor;
      if (menu && menu.length > 0) {
        const last = Math.min(menu.length, MENU_ROWS * 6) - 1;
        if (key === "down") editor.menu.index = Math.min(last, editor.menu.index + 1);
        else if (key === "up") editor.menu.index = Math.max(0, editor.menu.index - 1);
        else if (key === "tab" || key === "enter") this.pickMenuItem(menu[Math.min(editor.menu.index, menu.length - 1)], cx);
        else if (key === "escape") editor.menu.dismissed = true;
      } else if (key === "tab") globalThis.window.focus_next();
      cx.notify();
      return;
    }
    if (this.picker) {
      if (key === "escape") this.picker = null;
    } else if (menu && menu.length > 0) {
      const last = Math.min(menu.length, MENU_ROWS * 6) - 1;
      if (key === "down") this.menuIndex = Math.min(last, this.menuIndex + 1);
      else if (key === "up") this.menuIndex = Math.max(0, this.menuIndex - 1);
      else if (key === "tab" || key === "enter") this.pickMenuItem(menu[Math.min(this.menuIndex, menu.length - 1)], cx);
      else if (key === "escape") this.menuDismissed = true;
    } else if (key === "tab") {
      if (this.rpc) { globalThis.window.focus_next(); return; }
      this.menuDismissed = false;
      this.askCompletion(true);
    } else if (key === "escape") {
      if (!this.busySend || !this.hasRpcDraft()) this.stop(cx);
    } else if (key === "up") {
      this.walkHistory(-1, cx);
    } else if (key === "down") {
      this.walkHistory(1, cx);
    }
    cx.notify();
  }

  /** Anchor the hint above the shell; the native text tooltip has no placement option. */
  withControlTip(button, id, label, onHover) {
    if (this.busySend && id === "composer-attach") return onHover ? button.on_hover(onHover) : button;
    if (this.mode !== "gui-v2") return button.tooltip(label);
    return button.on_hover((entered, cx) => {
      onHover?.(entered, cx);
      if (!entered) {
        this.dismissControlTip(id, cx);
        return;
      }
      this.dismissControlTip(this.controlTip?.id, cx);
      this.controlTip = { id, label, visible: false };
      this.controlTipTimer = cx.timer.after(RPC_TOOLTIP_HOVER_MS, next => {
        this.controlTipTimer = null;
        if (this.controlTip?.id !== id) return;
        this.controlTip.visible = true;
        next.notify();
      });
    }).on_mouse_down("left", (_e, cx) => this.dismissControlTip(id, cx));
  }

  dismissControlTip(id, cx) {
    if (!this.controlTip || this.controlTip.id !== id) return;
    this.controlTipTimer?.cancel();
    this.controlTipTimer = null;
    const { visible } = this.controlTip;
    this.controlTip = null;
    if (visible) cx.notify();
  }

  hasRpcDraft(state = this.state()) {
    return this.input.value().trim() !== "" || this.stagedShown(state).length > 0;
  }

  canShowRpcSendMenu() {
    return this.state().busy && this.rpc.writable() && !this.answering() &&
      !this.sending && !this.pendingCount() && this.hasRpcDraft();
  }

  closeRpcSendMenu(cx) {
    if (this.rpcSendMenuIndex === null) return;
    this.rpcSendMenuIndex = null;
    cx.notify();
  }

  toggleRpcSendMenu(cx) {
    if (this.rpcSendMenuIndex !== null) return this.closeRpcSendMenu(cx);
    if (!this.canShowRpcSendMenu()) return;
    this.closeBubbles();
    this.menuDismissed = true;
    this.rpcSendMenuIndex = 0;
    this.input.focus();
    cx.notify();
  }

  rpcSendMenuKey(key, cx) {
    if (this.rpcSendMenuIndex === null) return;
    if (key === "escape" || key === "tab") {
      this.closeRpcSendMenu(cx);
      if (key === "tab") globalThis.window.focus_next();
    } else if (key === "enter") {
      this.chooseRpcSend(RPC_SEND_OPTIONS[this.rpcSendMenuIndex].mode, cx);
    } else {
      this.rpcSendMenuIndex = key === "up" ? 0 : 1;
      cx.notify();
    }
  }

  chooseRpcSend(mode, cx) {
    if (!this.canShowRpcSendMenu()) return this.closeRpcSendMenu(cx);
    this.sendRpc(cx, mode);
  }

  rpcSendMenu(t) {
    const width = Math.min(RPC_SEND_MENU_WIDTH, Math.max(RPC_SEND_HEIGHT, this.rpcWidth() - 2 * RPC_SHELL_PAD));
    return v_flex().id("rpc-send-options-menu").role("menu").accessibility_label("Send options")
      .pb(6).child(v_flex().id("rpc-send-options-content").w(width).p(4).rounded(10)
        .border_1().border_color(t.border).bg(t.popover ?? t.raised ?? t.surface).shadow_lg()
        .on_mouse_down_out((e, cx) => {
          const b = this.rpcSendTriggerBounds;
          const { x, y } = e.position;
          // The trigger owns toggle, including the press that closes an open menu.
          if (b && x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height) return;
          this.closeRpcSendMenu(cx);
        })
        .children(RPC_SEND_OPTIONS.map(({ mode, icon, title, description }, index) => {
          const selected = this.rpcSendMenuIndex === index;
          const shortcut = mode === "steer" ? "Enter" : this.rpcFollowUpKeys.map(keyHint).join(" / ");
          return Button.new(`rpc-send-${mode}`).role("menu_item").aria_selected(selected)
            .accessibility_label(title).w_full().px(8).py(6).rounded(6).cursor_pointer()
            .when(selected, el => el.bg(t.hover).aria_active_descendant())
            .hover(s => s.bg(t.hover)).on_click((_e, cx) => this.chooseRpcSend(mode, cx))
            .child(h_flex().w_full().gap(8).items_start()
              .child(div().w(14).h(18).flex_none().flex().items_center().justify_center().text_color(t.muted).child(this.icon(icon, 14)))
              .child(v_flex().min_w(0).flex_1().gap(2).when(true, el => this.text(el))
                .child(h_flex().w_full().flex_wrap().justify_between().gap(4)
                  .child(div().text_color(t.foreground).child(title))
                  .when(!!shortcut, el => el.child(div().text_color(t.dim).child(shortcut))))
                .child(div().text_color(t.dim).child(description))));
        })));
  }

  rpcSendControl(t, { busy, writable, available, hasInput }) {
    const active = hasInput && available && !this.pendingCount();
    const stop = busy && writable && !hasInput;
    const split = busy && !stop;
    const color = t.foreground;
    const ink = t.background;
    const radius = RPC_SEND_HEIGHT / 2;
    const primary = Button.new(stop ? "composer-stop" : "composer-send").role("button")
      .accessibility_label(stop ? "Stop" : busy ? "Steer" : "Send").disabled(stop ? !!this.stopping : !active)
      .w(stop ? RPC_SEND_HEIGHT + RPC_SEND_CHEVRON : RPC_SEND_HEIGHT).h(RPC_SEND_HEIGHT).flex_none()
      .flex().items_center().justify_center().rounded_tl(radius).rounded_bl(radius)
      .when(!split, el => el.rounded_tr(radius).rounded_br(radius))
      .when(stop ? !this.stopping : active, el => el.cursor_pointer()
        .hover(s => s.bg(composerTint(color, ink, 0.14)))
        .focus(s => s.border_2().border_color(t.accent))
        .on_click((_e, cx) => stop ? this.stop(cx) : this.send(cx)))
      .child(this.sending > 0 && !stop ? "…" : this.icon(stop ? "rpc-stop" : "rpc-arrow-up", 14));
    const trigger = h_flex().id("rpc-send-control").h(RPC_SEND_HEIGHT).flex_none().items_center().rounded(radius)
      .bg(color).text_color(ink).opacity(stop || active ? 1 : 0.3).child(primary);
    if (!split) return trigger;
    const open = this.rpcSendMenuIndex !== null && active;
    trigger.on_mouse_move(e => { this.rpcSendTriggerBounds = e.bounds; })
      .on_mouse_down("right", (_e, cx) => {
        if (!active) return;
        cx.stop_propagation();
        this.toggleRpcSendMenu(cx);
      })
      .child(Button.new("composer-send-options").role("button").disabled(!active)
        .accessibility_label(open ? "Send options, expanded" : "Send options").w(RPC_SEND_CHEVRON).h_full().flex_none()
        .border_l_1().border_color(composerTint(color, ink, 0.25)).rounded_tr(radius).rounded_br(radius)
        .flex().items_center().justify_center()
        .when(active, el => el.cursor_pointer().hover(s => s.bg(composerTint(color, ink, 0.14)))
          .focus(s => s.border_2().border_color(t.accent)).on_click((_e, cx) => this.toggleRpcSendMenu(cx)))
        .child(this.icon("rpc-chevron-down", 12)));
    return Popup.new("rpc-send-options-popup", trigger).anchor("bottom_right")
      .when(open, el => el.content(this.rpcSendMenu(t)));
  }

  rpcSendErrorLine(t) {
    const ink = t.danger ?? t.error ?? t.ansi1 ?? t.foreground;
    return h_flex().id("rpc-send-error").role("alert").mx(4).mt(4).px(10).py(6).gap(6).rounded(10)
      .items_start().bg(composerTint(t.background, ink, 0.1)).text_color(ink).when(true, el => this.text(el))
      .child(div().pt(1).child(this.icon("rpc-warning", 14)))
      .child(div().min_w(0).flex_1().child(
        rpcSendBanner(this.rpcSendError, this.hasRpcDraft())))
      .child(Button.new("rpc-send-dismiss").role("button").accessibility_label("Dismiss send error").size(20).flex_none().rounded(4)
        .flex().items_center().justify_center().hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => { this.rpcSendError = null; cx.notify(); }).child(this.icon("rpc-dismiss", 12)));
  }

  /** The round button: send or stop. */
  circle(t, id, label, onClick, disabled = false, palette = undefined) {
    return (this.rpc ? Button.new(id) : div().id(id))
      .w(BUTTON)
      .h(BUTTON)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(BUTTON / 2)
      .when(true, el => this.text(el))
      .bg(disabled ? palette?.fill ?? t.raised : t.solid)
      .text_color(disabled ? palette?.disabled ?? t.dim : t.solid_foreground)
      .when(!disabled, (el) => el.cursor_pointer()
        .hover((s) => this.rpc ? s.border_1().border_color(t.dim) : s.opacity(0.82))
        .on_click((_e, cx) => onClick(cx)))
      .when(!!this.rpc, el => {
        const name = id === "composer-stop" ? "Stop" : "Send";
        const hint = disabled ? (this.sending ? "Sending…" : "Enter a message to send") : name === "Stop" ? "Stop (Esc)" : "Send (Enter)";
        return this.withControlTip(el.accessibility_label(name).disabled(disabled)
          .focus(s => s.border_2().border_color(t.accent)), id, hint);
      })
      .child(label);
  }

  secondaryIcon(t, id, name, size, enabled = true) {
    const glyph = this.icon(name, size);
    const color = this.rpc?.secondaryIconColor;
    return color ? glyph.text_color(color(t, enabled && this.secondaryHovered === id)) : glyph;
  }

  setSecondaryHover(id, hovered, cx) {
    // The SVG resolves its ink before the enclosing button's native hover styling.
    if (hovered === (this.secondaryHovered === id)) return;
    this.secondaryHovered = hovered ? id : undefined;
    cx.notify();
  }

  watchSecondaryIcon(button, id) {
    return button.on_hover((hovered, cx) => this.setSecondaryHover(id, hovered, cx));
  }

  /** A quiet attachment button. Keep the legacy composer's plus glyph. */
  attachButton(t, palette) {
    const id = "composer-attach";
    const enabled = !this.rpc || this.state().attachments === true && this.rpc.writable();
    const glyph = palette
      ? this.icon("paperclip", 16).text_color(!enabled ? palette.disabled
        : this.secondaryHovered === id ? palette.attachHover : palette.attach)
      : this.secondaryIcon(t, id, this.rpc ? "paperclip" : "plus", 16, enabled);
    return (this.rpc ? Button.new(id) : div().id(id))
      .w(BUTTON)
      .h(BUTTON)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(BUTTON / 2)
      .text_color(this.rpc ? t.dim : enabled ? t.muted : t.dim)
      .when(enabled, el => el.cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.pick(cx)))
      .when(!palette && !!this.rpc?.secondaryIconColor && enabled, el => this.watchSecondaryIcon(el, id))
      .when(!!this.rpc, el => this.withControlTip(el.accessibility_label("Attach files").disabled(!enabled)
        .focus(s => s.border_2().border_color(t.accent).text_color(t.foreground)), id,
        enabled ? "Attach files" : "The Pi paste extension is unavailable",
        palette && enabled ? (hovered, cx) => this.setSecondaryHover(id, hovered, cx) : undefined))
      .child(glyph);
  }

  /**
   * A provider's mark: its vector file in `providers/`, or a generic icon with the provider's name in the tooltip.
   */
  providerMark(t, provider, size, color) {
    const file = providerIcon(provider);
    if (file) return svg(`${this.rpc ? `${this.rpc.assetRoot}/providers` : PROVIDER_DIR}/${file}.svg`).w(size).h(size).flex_none().text_color(color);
    return svg(`${this.rpc?.assetRoot ?? ICON_DIR}/provider-generic.svg`).w(size).h(size).flex_none()
      .text_color(color).tooltip(provider || "Unknown provider");
  }

  /** The pointer enters or leaves the trigger of a bubble: it opens after a short rest and closes a moment after both are left. */
  bubbleOver(kind, hovered) {
    const h = this.hovers[kind];
    if (!h) return;
    h.over = hovered;
    if (hovered) h.since = Date.now();
    else h.left = Date.now();
  }

  /** The pointer enters or leaves an open bubble (with the strip between it and its trigger). */
  bubbleHover(kind, hovered) {
    const h = this.hovers[kind];
    if (!h) return;
    h.onBubble = hovered;
    if (!hovered) h.left = Date.now();
  }

  /** Close every bubble (a list is opening). */
  closeBubbles() {
    for (const h of Object.values(this.hovers)) {
      h.open = false;
      h.onBubble = false;
    }
  }

  /** The bubble over the context figure in the line under the box: what this session has used. Null with nothing to show. */
  sessionBubble(t, state, kind = "session") {
    const rows = sessionRows(state.session);
    if (rows.length === 0) return null;
    if (this.rpc) {
      const column = items => v_flex().flex_1().min_w(0)
        .children(items.map(([label, value]) => this.bubbleLine(t, label, value, undefined, RPC_USAGE_ROW)));
      return this.bubbleBox(t, `composer-${kind}-bubble`, [
        div().h(RPC_USAGE_ROW).when(true, el => this.text(el, "section")).text_color(t.foreground).child("This session"),
        h_flex().gap(RPC_USAGE_COLUMN_GAP).child(column(rows.slice(0, 4))).child(column(rows.slice(4))),
      ]).p(RPC_USAGE_PAD).gap(RPC_USAGE_GAP).when(true, el => this.text(el, "meta")).rounded(STATS_RADIUS);
    }
    return this.bubbleBox(t, `composer-${kind}-bubble`, [
      v_flex()
        .gap(BUBBLE_TIGHT)
        .child(div().h(BUBBLE_ROW).flex().items_center().text_color(t.foreground).when(true, el => this.text(el, "section")).child("This session"))
        .children(rows.map(([label, value]) => this.bubbleLine(t, label, value))),
    ]);
  }

  /** A row of a bubble: its label on the left, its value on the right. */
  bubbleLine(t, left, right, rightColor, height = BUBBLE_ROW) {
    return h_flex()
      .h(height)
      .items_center()
      .justify_between()
      .gap(this.rpc ? RPC_USAGE_GAP : 12)
      .child(div().whitespace_nowrap().text_color(t.dim)
        .when(this.rpc, el => el.min_w(0).truncate().tooltip(left)).when(!this.rpc, el => el.flex_none()).child(left))
      .child(div().min_w(0).truncate().when(this.rpc, el => el.flex_none()).text_color(rightColor ?? t.foreground).child(right));
  }

  /**
   * A bubble opening above its trigger. A little air between them: an unpainted strip under the bubble that counts
   * as part of it for the pointer, so the pointer crosses from the trigger to the bubble.
   */
  bubblePopup(kind, trigger, bubble, anchor = "bottom_left") {
    return Popup.new(`composer-${kind}-bubble-popup`, trigger)
      .anchor(anchor)
      .flex_none()
      .when(bubble !== null, (el) =>
        el.content(
          div()
            .id(`composer-${kind}-bubble-content`)
            .pb(POPUP_GAP)
            .on_hover((hovered) => this.bubbleHover(kind, hovered))
            .child(bubble),
        ),
      );
  }

  /** The box of a bubble around its sections. */
  bubbleBox(t, id, sections) {
    return v_flex()
      .id(id)
      .font_family(this.roles.body.family)
      .w(this.rpc ? Math.min(BUBBLE_WIDTH, this.rpcWidth()) : BUBBLE_WIDTH)
      .flex_none()
      .p(BUBBLE_PAD)
      .gap(BUBBLE_GAP)
      .rounded(RADIUS)
      .border_1()
      .border_color(t.border)
      .bg(t.popover)
      .when(true, el => this.text(el))
      .children(sections);
  }

  rpcWidth() { return this.rpc.viewportWidth?.() || this.rpc.width; }

  rpcCompact() { return this.rpc && this.rpcWidth() < RPC_COMPACT_WIDTH; }
  rpcStacked() { return this.rpc && this.rpcWidth() < RPC_STACKED_WIDTH; }

  canSelectModel(state = this.state()) {
    return !this.rpc || this.rpc.writable() && (this.mode === "gui-v2" || !state.busy);
  }

  /** One button of the model control: its own round hover background, so the control reads as one selector with two parts. */
  segment(t, id, children, onClick, padLeft, padRight, shrinks = false) {
    const enabled = this.canSelectModel();
    const model = id === "composer-model";
    const active = this.rpc && this.picker === (model ? "model" : "thinking");
    const compact = this.rpcCompact();
    return (this.rpc ? Button.new(id) : div().id(id))
      .pl(compact ? RPC_COMPACT_PAD : padLeft)
      .pr(compact ? RPC_COMPACT_PAD : padRight)
      .h(BUTTON)
      // In a narrow pane the model's name gives way (it truncates); the other buttons stay whole.
      .when(shrinks, (el) => el.min_w(0).overflow_hidden())
      .when(!shrinks, (el) => el.flex_none())
      .flex()
      .items_center()
      .gap(compact ? RPC_COMPACT_PAD : 6)
      .rounded(BUTTON / 2)
      .when(true, el => this.text(el))
      .whitespace_nowrap()
      .text_color(!enabled ? t.dim : this.rpc && model ? t.foreground : t.muted)
      .when(active, el => el.bg(t.selected))
      .when(enabled, el => el.cursor_pointer()
        .hover(s => {
          s.bg(active ? t.selected : t.hover);
          if (this.rpc) s.text_color(t.foreground);
        })
        .on_click((_e, cx) => onClick(cx)))
      .when(!!this.rpc, el => {
        const state = this.state();
        const current = model ? state.models.find(item => item.id === state.model)?.name ?? state.model : state.thinking;
        const name = model ? "Choose model" : "Choose reasoning level";
        const prefix = current && this.mode !== "gui-v2" ? `${current} · ` : "";
        const hint = enabled ? `${prefix}${name} (${model ? "Ctrl+L" : "Shift+Tab"})` : "Available when Pi is idle";
        return this.withControlTip(el.accessibility_label(current ? `${name}: ${current}` : name)
          .disabled(!enabled).focus(s => s.border_2().border_color(t.accent).text_color(t.foreground)),
        id, hint);
      })
      .children(children);
  }

  /**
   * The model control has a provider-marked model selector and a reasoning-level selector.
   * Each list opens above its own button.
   */
  modelControl(t, state, side) {
    const modelName = state.models.find((m) => m.id === state.model)?.name ?? state.model ?? "Model";
    const provider = () => this.providerMark(t, providerOf(state.model ?? ""), PILL_MARK, this.rpc && this.canSelectModel(state) ? t.foreground : t.muted);
    const model = this.segment(
      t,
      "composer-model",
      [...(this.rpcCompact() ? [] : [provider()]), div().min_w(0).truncate().child(modelName)],
      (cx) => this.togglePicker("model", cx),
      SEGMENT_PAD_OUTER,
      SEGMENT_PAD_INNER,
      true,
    );
    const thinking = this.segment(
      t,
      "composer-thinking",
      [div().when(true, el => this.text(el, "meta"))
        .text_color(this.rpc && this.canSelectModel(state) ? t.foreground : t.dim).child(state.thinking),
        ...(!this.rpcCompact() ? [this.icon(this.rpc ? "rpc-chevron-down" : "chevron-down", 12)] : [])],
      (cx) => this.togglePicker("thinking", cx),
      SEGMENT_PAD_INNER,
      SEGMENT_PAD_OUTER,
    );
    if (this.rpc) {
      const opening = (kind, trigger) => this.mode !== "gui-v2" ? trigger :
        Popup.new(`composer-${kind}-popup`, trigger).anchor("bottom_right")
          .when(this.picker === kind && this.canSelectModel(state), el =>
            el.content(div().pb(POPUP_GAP).child(this.rpcPicker(t, state))));
      if (side === "model") return opening("model", model.w_full().justify_start().when(true, el => this.text(el, "meta")));
      if (side === "thinking") return opening("thinking", thinking);
      return h_flex().min_w(0).items_center().child(opening("model", model))
        .child(div().flex_none().when(true, el => this.text(el, "meta")).text_color(t.dim).child("·"))
        .child(opening("thinking", thinking));
    }
    // A button's list opens above that button.
    const opening = (kind, trigger, anchor, shrinks = false) => {
      const list = this.picker === kind ? this.pickerList(t, kind, state) : null;
      const content = list;
      // A little air between the button and what opens above it: an unpainted strip under the content.
      return Popup.new(`composer-${kind}-popup`, trigger)
        .anchor(anchor)
        .when(shrinks, (el) => el.min_w(0))
        .when(!shrinks, (el) => el.flex_none())
        .when(content !== null, (el) =>
          el.content(
            div()
              .id(`composer-${kind}-content`)
              .pb(POPUP_GAP)
              .child(content),
          ),
        );
    };
    return h_flex()
      .min_w(0)
      .items_center()
      .child(opening("model", model, "bottom_left", true))
      .child(div().flex_none().when(true, el => this.text(el, "meta")).text_color(t.dim).child("·"))
      .child(opening("thinking", thinking, "bottom_right"));
  }

  /** Fetch a complete snapshot before exposing any selectable models. */
  loadModelCatalogue(cx) {
    const epoch = ++this.modelCatalogueEpoch;
    const sessionId = this.rpc.state()?.sessionId;
    this.modelCatalogue = { status: "loading", sessionId };
    if (!sessionId) return;
    cx.spawn(async next => {
      try {
        let cursor = 0;
        let generation;
        let scope;
        const models = [];
        const ids = new Set();
        do {
          const page = await this.rpc.request("model-catalogue", {
            session: sessionId, ...(cursor ? { cursor, generation } : {}),
          });
          if (epoch !== this.modelCatalogueEpoch || this.picker !== "model" || this.rpc.state()?.sessionId !== sessionId) return;
          if (!page || page.error || page.sessionId !== sessionId || typeof page.generation !== "string" || !page.generation ||
              !["all", "scoped"].includes(page.scope) || !Array.isArray(page.models) ||
              (generation && (page.generation !== generation || page.scope !== scope))) throw new Error("Invalid model catalogue page");
          generation = page.generation;
          scope = page.scope;
          for (const model of page.models) {
            if (!model || typeof model.id !== "string" || !model.id || typeof model.name !== "string" || ids.has(model.id)) {
              throw new Error("Invalid model catalogue entry");
            }
            ids.add(model.id);
            models.push(model);
          }
          if (page.nextCursor !== null && (!Number.isSafeInteger(page.nextCursor) || page.nextCursor <= cursor || !page.models.length)) {
            throw new Error("Invalid model catalogue cursor");
          }
          cursor = page.nextCursor;
        } while (cursor !== null);
        this.modelCatalogue = { status: "ready", sessionId, generation, scope, models };
        if (scope === "scoped" && !models.length && this.modelSearchFocused) this.pickerFocus.focus();
        this.revealRpcPickerItem(this.state());
      } catch {
        if (epoch !== this.modelCatalogueEpoch || this.picker !== "model" || this.rpc.state()?.sessionId !== sessionId) return;
        this.modelCatalogue = { status: "error", sessionId };
      }
      next.notify();
    });
  }

  togglePicker(kind, cx) {
    this.closeBubbles();
    // The press that closed this list (a press outside it, on its own pill) must not open it again.
    if (this.pickerClosedKind === kind && Date.now() - this.pickerClosedAt < PICKER_REPRESS_MS) return;
    if (!this.canSelectModel()) return;
    this.picker = this.picker === kind ? null : kind;
    this.modelProvider = null;
    if (this.rpc) {
      this.rpcPickerIndex = undefined;
      this.modelSearch?.set_value("");
      if (this.picker === "model" && this.mode === "gui-v2") {
        const model = this.state().model;
        if (model) this.recentModels = [model, ...this.recentModels.filter(id => id !== model)];
        this.loadModelCatalogue(cx);
        this.pendingModelSearchFocus = this.modelCatalogueEpoch;
      } else {
        this.modelCatalogueEpoch++;
        this.modelCatalogue = null;
      }
      if (this.picker) this.revealRpcPickerItem(this.state());
      if (this.mode === "gui-v2" && this.picker) {
        // Take focus off the draft before the popup's search field can mount.
        this.pickerFocus.focus();
      } else this.input.focus();
    }
    cx.notify();
  }

  closePicker(cx) {
    if (!this.picker) return;
    this.pickerClosedKind = this.picker;
    this.pickerClosedAt = Date.now();
    this.picker = null;
    this.modelCatalogueEpoch++;
    this.modelCatalogue = null;
    if (this.modelSearchFocused || this.pickerFocus?.is_focused()) this.input.focus();
    cx.notify();
  }

  /** Route picker navigation from the focused input. */
  rpcPickerKey(key, cx) {
    if (key === "model" || key === "thinking") {
      this.togglePicker(key, cx);
      return;
    }
    if (!this.picker) return;
    const state = this.state();
    if (key === "escape" || !this.canSelectModel(state)) return this.closePicker(cx);
    if (this.mode === "gui-v2" && this.picker === "model" && state.modelScopeStatus === "scoped-empty") {
      if (key === "enter") this.openProviderSettings(cx);
      return;
    }
    const items = this.rpcPickerItems(state);
    if (!items.length) return;
    const current = this.rpcPickerActive(state, items);
    if (key === "enter") {
      const item = items[current];
      if (this.picker === "thinking") {
        this.request({ action: "thinking", level: item }, cx);
        this.closePicker(cx);
      } else this.selectRpcModel(item, this.modelCatalogue?.generation, cx);
    } else {
      const page = (this.mode === "gui-v2" && this.picker === "model" ? RPC_MODEL_PICKER_ROWS : RPC_PICKER_ROWS) * this.rpcPickerColumns();
      const direction = { up: -1, down: 1, pageup: -page, pagedown: page }[key] ?? 0;
      this.rpcPickerIndex = Math.max(0, Math.min(items.length - 1, key === "home" ? 0 : key === "end" ? items.length - 1 : current + direction));
      this.revealRpcPickerItem(state);
    }
    cx.notify();
  }

  selectRpcModel(item, generation, cx) {
    if (this.mode === "gui-v2") {
      const catalogue = this.modelCatalogue;
      if (this.picker !== "model" || !this.canSelectModel() || catalogue?.status !== "ready" ||
          catalogue.sessionId !== this.rpc.state()?.sessionId || catalogue.generation !== generation ||
          !catalogue.models.some(model => model.id === item.id)) return;
      this.request({ action: "scoped-model", model: item.id, sessionId: catalogue.sessionId, generation }, cx);
    } else this.request({ action: "model", model: item.id }, cx);
    this.closePicker(cx);
  }

  openProviderSettings(cx) {
    this.closePicker(cx);
    run("app.settings", { section: "account:models" });
  }

  rpcPickerItems(state) {
    if (this.picker === "thinking") return state.levels;
    if (this.mode !== "gui-v2") return state.models;
    const query = this.modelSearch.value().trim().toLowerCase();
    const models = state.models.filter(model => `${model.name} ${model.id}`.toLowerCase().includes(query));
    const items = [];
    if (!query) {
      for (const id of this.recentModels) {
        const model = models.find(item => item.id === id);
        if (model) items.push({ ...model, pickerGroup: "Recent" });
      }
    }
    for (const { name } of providersOf(models)) {
      for (const model of models.filter(item => providerOf(item.id) === name)) {
        items.push({ ...model, pickerGroup: name });
      }
    }
    return items;
  }

  rpcPickerActive(state, items) {
    const selected = items.findLastIndex(item => this.picker === "thinking" ? item === state.thinking : item.id === state.model);
    return Math.min(items.length - 1, this.rpcPickerIndex ?? Math.max(0, selected));
  }

  rpcPickerWidth() {
    const limit = this.picker === "thinking" ? RPC_REASONING_PICKER_WIDTH : RPC_MODEL_PICKER_WIDTH;
    return Math.min(limit, Math.max(0, this.rpcWidth() - 2 * RPC_PICKER_INSET));
  }

  rpcPickerColumns() {
    return this.picker === "thinking" && this.mode !== "gui-v2"
      ? Math.max(1, Math.min(RPC_REASONING_COLUMNS, Math.floor(this.rpcPickerWidth() / RPC_REASONING_CELL_WIDTH)))
      : 1;
  }

  revealRpcPickerItem(state) {
    const items = this.rpcPickerItems(state);
    if (!items.length) return;
    const active = this.rpcPickerActive(state, items);
    let row = Math.floor(active / this.rpcPickerColumns());
    if (this.mode === "gui-v2" && this.picker === "model") {
      for (let i = 0; i <= active; i++) {
        if (i === 0 || items[i].pickerGroup !== items[i - 1].pickerGroup) row++;
      }
    }
    this.rpcPickerScroll.scroll_to_item(row);
  }

  modelContextLabel(value) {
    const million = MODEL_CONTEXT_UNIT * MODEL_CONTEXT_UNIT;
    if (value >= million) return `${Number((value / million).toFixed(1))}M`;
    if (value >= MODEL_CONTEXT_UNIT) return `${Math.round(value / MODEL_CONTEXT_UNIT)}k`;
    return String(value);
  }

  rpcPickerOption(t, item, index, state, active, thinking, selectedModelIndex) {
    const label = thinking ? item : item.name;
    const modelV2 = this.mode === "gui-v2" && !thinking;
    const hint = thinking ? "" : providerOf(item.id);
    const selected = thinking ? item === state.thinking : modelV2 ? index === selectedModelIndex : item.id === state.model;
    const generation = this.modelCatalogue?.generation;
    return h_flex().id(`rpc-composer-option-${index}`).role("list_box_option")
      .accessibility_label(hint ? `${label} (${hint})` : label)
      .aria_selected(selected).when(active, el => el.aria_active_descendant())
      .flex_1().min_w(0).h(RPC_PICKER_ROW).items_center().px(RPC_PICKER_LABEL_PAD)
      .gap(RPC_PICKER_LABEL_PAD).bg(active ? t.selected : t.popover).text_color(t.foreground)
      .cursor_pointer().tooltip(hint ? `${label} (${hint})` : label)
      .on_mouse_move((_e, cx) => {
        if (!active && this.rpcPickerIndex !== index) { this.rpcPickerIndex = index; cx.notify(); }
      })
      .on_click((_e, cx) => {
        if (thinking) {
          this.request({ action: "thinking", level: item }, cx);
          this.closePicker(cx);
        } else this.selectRpcModel(item, generation, cx);
      })
      .when(modelV2, el => el.child(this.providerMark(t, hint, RPC_MODEL_MARK, t.dim)))
      .child(div().min_w(0).flex_1().truncate().child(label))
      .when(modelV2 && Number.isFinite(item.contextWindow) && item.contextWindow > 0, el => el.child(
        this.text(div().text_color(t.dim), "meta").child(this.modelContextLabel(item.contextWindow))))
      .when(this.mode === "gui-v2" && selected, el => el.child(div().text_color(t.accent).child("✓")))
      .when(!modelV2 && !!hint, el => el.child(div().max_w("36%").truncate().text_color(t.dim).child(hint)));
  }

  /** Render the RPC model or reasoning choices. */
  rpcPicker(t, state) {
    const thinking = this.picker === "thinking";
    const items = this.rpcPickerItems(state);
    const active = this.rpcPickerActive(state, items);
    const columns = this.rpcPickerColumns();
    const modelV2 = this.mode === "gui-v2" && !thinking;
    // Only the authoritative catalogue status may establish an empty scope; the legacy list is capped.
    const scopedEmpty = modelV2 && state.modelScopeStatus === "scoped-empty";
    const searchEpoch = this.modelCatalogueEpoch;
    const rows = [];
    const selectedModelIndex = modelV2 ? items.findIndex(item => item.id === state.model) : -1;
    for (let first = 0; first < items.length; first += columns) {
      if (modelV2 && (first === 0 || items[first].pickerGroup !== items[first - 1].pickerGroup)) {
        rows.push(this.text(div().id(`rpc-composer-group-${first}`).w_full().h(RPC_PICKER_ROW).flex_none()
          .px(RPC_PICKER_LABEL_PAD).when(first > 0, el => el.pt(RPC_PICKER_LABEL_PAD))
          .text_color(t.dim), "meta").child(items[first].pickerGroup));
      }
      rows.push(h_flex().id(`rpc-composer-option-row-${first}`).w_full().h(RPC_PICKER_ROW).flex_none()
        .children(Array.from({ length: columns }, (_, column) => {
          const index = first + column;
          return index < items.length ? this.rpcPickerOption(t, items[index], index, state, index === active, thinking, selectedModelIndex) : div().flex_1();
        })));
    }
    const visibleRows = this.mode === "gui-v2" ? RPC_MODEL_PICKER_ROWS : RPC_PICKER_ROWS;
    // Reserve room for headings as well as the first eight model choices.
    const headerRows = modelV2 ? items.slice(0, visibleRows).filter((item, index) =>
      index === 0 || item.pickerGroup !== items[index - 1].pickerGroup).length : 0;
    const heightRows = Math.min(rows.length, visibleRows + headerRows);
    const scrolling = rows.length > heightRows;
    const viewport = v_flex().id("rpc-composer-picker-list").w_full().flex_none()
      .h(RPC_PICKER_ROW * Math.max(1, heightRows))
      .when(scrolling, el => el.overflow_y_scrollbar().mode("always").pr(RPC_PICKER_SCROLLBAR_PAD).track_scroll(this.rpcPickerScroll)
        .on_size_change((_size, cx) => { this.revealRpcPickerItem(this.state()); cx.notify(); }))
      .when(!!rows.length, el => el.children(rows))
      .when(!rows.length, el => el.child(div().px(RPC_PICKER_LABEL_PAD).text_color(t.dim)
        .child(thinking ? "No reasoning levels" : modelV2 && state.modelScopeStatus === "loading" ? "Loading models…" :
          modelV2 && state.modelScopeStatus === "error" ? "Could not load models. Close and reopen to retry." : "No models")));
    return v_flex().id("rpc-composer-picker")
      .when(this.mode !== "gui-v2", el => el.absolute().top(RPC_PICKER_TOP).right(RPC_PICKER_INSET))
      .when(this.mode === "gui-v2", el => el.flex_none().shadow_lg())
      .w(this.rpcPickerWidth()).role("list_box").accessibility_label(thinking ? "Reasoning levels" : "Models")
      .rounded(STATS_RADIUS).border_1().border_color(t.border).bg(t.popover)
      .on_mouse_down_out((_e, cx) => this.closePicker(cx))
      // The size callback is deferred until after Search's first prepaint; a timer may run before it mounts.
      .when(modelV2 && !scopedEmpty, el => el.child(div().id(`rpc-model-search-mount-${searchEpoch}`).w_full()
        .on_size_change(() => {
          if (this.pendingModelSearchFocus !== searchEpoch) return;
          this.pendingModelSearchFocus = undefined;
          if (this.picker === "model" && this.modelCatalogueEpoch === searchEpoch &&
              this.state().modelScopeStatus !== "scoped-empty" && this.pickerFocus.is_focused()) this.modelSearch.focus();
        })
        .child(this.text(Textarea.new(this.modelSearch).w_full()).px(RPC_PICKER_LABEL_PAD))))
      .when(!scopedEmpty, el => el.child(viewport))
      .when(scopedEmpty, el => el.child(v_flex().px(RPC_PICKER_LABEL_PAD).gap(RPC_PICKER_LABEL_PAD)
        .child(div().child("None of your scoped models are available"))
        .child(div().id("rpc-composer-provider-settings").role("button").cursor_pointer().text_color(t.accent)
          .on_click((_e, cx) => this.openProviderSettings(cx)).child("Open provider settings"))
        .child(this.text(div().text_color(t.dim), "meta").child("To change your scoped models, run /scoped-models in TUI."))))
      .when(this.mode === "gui-v2", el => el.child(this.text(div().px(RPC_PICKER_LABEL_PAD).text_color(t.dim), "meta")
        .child(scopedEmpty ? "Enter open settings   Esc close" : "↑↓ move   Enter pick   Esc close")));
  }

  pickerSelection(index, fallback) {
    return this.rpc && this.rpcPickerIndex !== undefined ? this.rpcPickerIndex === index : fallback;
  }

  /** The rows of the model or reasoning list. */
  pickerList(t, kind, state) {
    if (kind === "thinking") {
      return this.list(
        t,
        state.levels.map((level, i) =>
          this.row(t, `composer-think-${i}`, this.pickerSelection(i, level === state.thinking), level, "", (cx) => {
            this.picker = null;
            this.request({ action: "thinking", level }, cx);
            cx.notify();
          }),
        ),
        160,
        (cx) => this.closePicker(cx),
        this.roles.body.family,
      );
    }
    // One provider: its models directly, each with the provider in parentheses as Pi shows it. Several:
    // a cascading menu, the providers with an arrow, and beside the hovered one its models.
    const providers = providersOf(state.models);
    const pickModel = (m) => (cx) => {
      this.picker = null;
      this.request({ action: "model", model: m.id }, cx);
      cx.notify();
    };
    if (providers.length <= 1) {
      return this.list(
        t,
        state.models.map((m, i) => this.row(t, `composer-model-${i}`, this.pickerSelection(i, m.id === state.model), m.name, `(${providerOf(m.id)})`, pickModel(m))),
        420,
        (cx) => this.closePicker(cx),
        this.roles.body.family,
      );
    }
    const rows = providers.map((p, i) => {
      const open = this.modelProvider === p.name;
      const row = this.row(t, `composer-provider-${i}`, this.modelProvider ? open : this.pickerSelection(i, false), p.name, "", (cx) => this.openProvider(p.name, cx), true)
        .w_full()
        .on_hover((hovered, cx) => {
          if (hovered) this.openProvider(p.name, cx);
        });
      const models = open
        ? this.list(
            t,
            state.models.filter((m) => providerOf(m.id) === p.name).map((m, j) => this.row(t, `composer-model-${i}-${j}`, this.pickerSelection(j, m.id === state.model), m.name, "", pickModel(m))),
            300,
            // A press outside the submenu is the main list's to handle (it may land on another provider).
            () => {},
            this.roles.body.family,
          ).on_hover((hovered) => {
            this.submenuHovered = hovered;
          })
        : null;
      return Popup.new(`composer-provider-${i}-popup`, row)
        .anchor(SUBMENU_ANCHOR)
        .w_full()
        .when(models !== null, (el) => el.content(models));
    });
    return this.list(
      t,
      rows,
      240,
      // A press inside the open submenu is outside this list's box, but not outside the menu.
      (cx) => {
        if (!this.submenuHovered) this.closePicker(cx);
      },
      this.roles.body.family,
    );
  }

  /** Open the models of a provider beside its row. */
  openProvider(name, cx) {
    if (this.modelProvider === name) return;
    this.modelProvider = name;
    this.submenuHovered = false;
    cx.notify();
  }

  chip(t, label, i, onRemove, onOpen, tooltip) {
    const removeId = `composer-chip-x-${i}`;
    return h_flex()
      .id(`composer-chip-${i}`)
      .gap(6)
      .px(8)
      .h(BUTTON)
      .items_center()
      .rounded(RADIUS)
      .bg(t.raised)
      .when(true, el => this.text(el))
      .text_color(t.foreground)
      .tooltip(`${tooltip}: ${label}`)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => onOpen(cx))
      .child(div().truncate().max_w(200).child(label))
      .child(
        (this.rpc ? Button.new(removeId) : div().id(removeId))
          .when(!!this.rpc?.secondaryIconColor, el => this.watchSecondaryIcon(el, removeId))
          .cursor_pointer()
          .text_color(this.rpc ? t.muted : t.dim)
          .hover((s) => s.text_color(t.foreground))
          .when(!!this.rpc, el => el.flex_none().flex().items_center().justify_center()
            .accessibility_label(`Remove ${label}`).focus(s => this.rpc.secondaryIconColor
              ? s.bg(t.hover).border_color(t.accent).border_1() : s.text_color(t.foreground)))
          // Removing the attachment must not also open it.
          .on_click((_e, cx) => {
            cx.stop_propagation();
            onRemove(cx);
          })
          .child(this.rpc ? this.secondaryIcon(t, removeId, "rpc-remove", 10) : this.icon("rpc-remove", 10)),
      );
  }

  /** An image attachment: its thumbnail with a remove mark in the corner. */
  thumb(t, id, src, label, onRemove, onOpen) {
    const removeId = `${id}-x`;
    return div()
      .id(id)
      .relative()
      .cursor_pointer()
      .on_click((_e, cx) => onOpen(cx))
      .w(THUMB)
      .h(THUMB)
      .flex_none()
      .overflow_hidden()
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      .tooltip(label)
      .child(image(src).w(THUMB).h(THUMB))
      .child(
        (this.rpc ? Button.new(removeId) : div().id(removeId))
          .when(!!this.rpc?.secondaryIconColor, el => this.watchSecondaryIcon(el, removeId))
          .absolute()
          .top(2)
          .right(2)
          .w(16)
          .h(16)
          .flex()
          .items_center()
          .justify_center()
          .rounded(8)
          .bg(t.surface)
          .text_color(this.rpc ? t.muted : t.foreground)
          .cursor_pointer()
          .when(!!this.rpc, el => el.accessibility_label(`Remove ${label}`)
            .hover(s => s.text_color(t.foreground))
            .focus(s => this.rpc.secondaryIconColor ? s.border_1().border_color(t.accent) : s.text_color(t.foreground)))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            onRemove(cx);
          })
          .child(this.rpc ? this.secondaryIcon(t, removeId, "rpc-remove", 10) : this.icon("rpc-remove", 10)),
      );
  }

  /** The tile of an attachment the extension is still reading from the clipboard. */
  loadingTile(t, key) {
    return div()
      .id(`composer-loading-${key}`)
      .w(THUMB)
      .h(THUMB)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      .text_color(t.muted)
      .tooltip("Attaching…")
      .child(this.icon("attachment-loading", ATTACHMENT_LOADING_ICON).spin(LOADING_SPIN_MS));
  }

  /** The staged attachments still in the box: those of a message just sent are gone at once, before the extension says so. */
  stagedShown(state) {
    if (!this.rpc) return state.staged.filter((s) => !this.stagedSent.has(s.id));
    if ((state.sessionId && this.stagedSession !== state.sessionId) ||
        (state.attachmentEpoch && this.stagedEpoch !== state.attachmentEpoch)) {
      if (state.sessionId) this.stagedSession = state.sessionId;
      if (state.attachmentEpoch) this.stagedEpoch = state.attachmentEpoch;
      this.stagedRetained = [];
      this.stagedSent.clear();
    }
    if (this.pendingCount() > 0) {
      // Older broker snapshots can briefly omit existing attachments while a
      // new clipboard read is running. Keep their slots until it settles.
      const items = new Map((this.stagedRetained ?? []).map(item => [item.id, item]));
      for (const item of state.staged) items.set(item.id, item);
      this.stagedRetained = [...items.values()];
    } else this.stagedRetained = state.staged;
    return this.stagedRetained.filter((s) => !this.stagedSent.has(s.id));
  }

  /** The attachments above the field: thumbnails for images, chips for other files, tiles for what is loading. */
  attachments(t, state) {
    const items = [];
    // An image shows as its thumbnail once the copy is in place, a loading tile until then, a chip if it failed.
    const tile = (id, source, label, remove, open, chip) => {
      const shown = source ? this.preview(source) : { state: this.pendingCount() > 0 ? "loading" : "failed" };
      if (shown.state === "ready") return this.thumb(t, id, shown.rel, label, remove, open);
      if (shown.state === "loading") return this.loadingTile(t, id);
      return chip();
    };
    // Every staged attachment rides with the next message and not in its text: × drops it from the message
    // only, a click on it opens the file (or the URL) on Pi's machine.
    for (const s of this.stagedShown(state)) {
      const remove = (cx) => this.removeStaged(s.id, cx);
      const open = (cx) => this.request({ action: "open", id: s.id }, cx);
      const name = s.name || s.label.replace(/^\[|\]$/g, "");
      const chip = () => this.chip(t, name, `s${s.id}`, remove, open, s.kind === "url" ? "Open in the browser" : "Open");
      items.push(s.kind === "image" ? tile(`composer-staged-${s.id}`, s.preview, name, remove, open, chip) : chip());
    }
    // In GUI v2 a clipboard read may produce zero or many files: show its
    // pending indicator in the fixed status line until real slots are known.
    if (this.mode !== "gui-v2") for (let i = 0; i < this.pendingCount(); i += 1) items.push(this.loadingTile(t, `pending-${i}`));
    return items;
  }

  /** A list drawn above its trigger; a press outside it closes it. */
  list(t, rows, width, onOutside, font) {
    return v_flex()
      .when(font !== undefined, (el) => el.font_family(font))
      .id("composer-list")
      .w(this.rpc ? Math.min(width, Math.max(BUTTON, this.rpcWidth() - 2 * RPC_SHELL_PAD - 4)) : width)
      .max_h(MENU_ROWS * 30 + 8)
      .overflow_y_scroll()
      .p(4)
      .rounded(RADIUS)
      .border_1()
      .border_color(t.border)
      .bg(t.popover)
      .on_mouse_down_out((_e, cx) => onOutside(cx))
      .children(rows);
  }

  /** A row of a list; `submenu` draws an arrow at its end, for a row that opens a list beside it. */
  row(t, id, selected, label, hint, onClick, submenu = false) {
    const stacked = this.rpcCompact() && !!hint;
    return (stacked ? v_flex().justify_center() : h_flex().items_center())
      .id(id)
      .when(stacked, el => el.min_h(36).py(3))
      .when(!stacked, el => el.h(28))
      .px(stacked ? 5 : 10)
      .gap(stacked ? 1 : 12)
      .rounded(RADIUS)
      .cursor_pointer()
      .bg(selected ? t.selected : t.popover)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => onClick(cx))
      .child(div().when(stacked, el => el.w_full())
        .when(!!this.rpc && !stacked, el => el.min_w(0).truncate()).when(!this.rpc, el => el.flex_none())
        .when(true, el => this.text(el)).text_color(t.foreground).child(label))
      .child(div().when(!stacked, el => el.flex_1()).truncate().when(stacked, el => this.text(el, "meta"))
        .text_color(this.rpc && !stacked ? t.foreground : t.dim).child(hint))
      .when(!!stacked, el => el.tooltip(label))
      .when(submenu, (el) => el.child(div().flex_none().text_color(t.muted).child(this.icon("chevron-right", 12))));
  }

  /**
   * The line under the box, in two zones: on the left the values of `agentPaste.footer` (project, session,
   * usage) separated by dots, on the right those of `footerRight` (the speed), ending under the send button.
   * Dim and small. The project may shrink with an ellipsis; the rest keeps its size.
   */
  footerLine(t, state) {
    const left = this.rpc ? this.rpcFooterItems(t, state.footer) : state.footer ?? [];
    const right = this.rpc ? this.rpcFooterItems(t, state.footerRight) : state.footerRight ?? [];
    const working = state.busy === true || Boolean(state.workingMessage);
    if (left.length === 0 && right.length === 0 && !working && !(this.rpc && this.mode === "gui-v2")) return null;
    // An extension's status keeps the colours it gave its parts, as Pi draws them.
    const value = (item) => {
      const color = item.level ? t.accent : t.dim;
      if (item.runs) {
        const runs = (list) => list.map((run) => div().flex_none().whitespace_nowrap().text_color(run.color ?? t.dim).child(run.text));
        const segments = statusSegments(item.runs);
        // Label words with an icon (`eff`, `ttft`) become that icon in front of their value, with a tooltip.
        if (segments.some((segment) => segment.icon)) {
          return h_flex()
            .flex_none()
            .items_center()
            .gap(STATUS_SEGMENT_GAP)
            .children(
              segments.map((segment, i) =>
                h_flex()
                  .id(`composer-status-${item.key ?? item.id}-${i}`)
                  .flex_none()
                  .items_center()
                  .gap(4)
                  .whitespace_nowrap()
                  .when(segment.tooltip !== undefined, (el) => el.tooltip(segment.tooltip))
                  .when(segment.icon !== undefined, (el) =>
                    el.child(this.icon(segment.icon, STATUS_ICON).relative().top(STATUS_ICON_NUDGE).text_color(segment.color ?? t.dim)),
                  )
                  // The runs sit in a box of their own: the gap above is only between the icon and the value.
                  .child(h_flex().flex_none().items_center().whitespace_nowrap().children(runs(segment.runs))),
              ),
            );
        }
        return h_flex().flex_none().whitespace_nowrap().children(runs(item.runs));
      }
      // The git branch has its mark in front: a vector icon, not a glyph that a font may lack.
      if (item.id === "branch") {
        return h_flex()
          .when(!!this.rpc, (el) => el.min_w(0).max_w_full().tooltip(item.text))
          .when(!this.rpc, (el) => el.flex_none())
          .items_center()
          .gap(4)
          .whitespace_nowrap()
          .text_color(color)
          .child(this.icon("git-branch", BRANCH_ICON).relative().top(STATUS_ICON_NUDGE))
          .child(div().when(!!this.rpc, (el) => el.min_w(0).truncate()).when(!this.rpc, (el) => el.flex_none()).child(item.text));
      }
      if (item.id === "context") {
        const ring = contextRing(state.context);
        const ringDir = this.rpc ? `${this.rpc.assetRoot}/rings` : RING_DIR;
        const arc = ring && `${ringDir}/arc-${String(ring.step).padStart(3, "0")}.svg`;
        const ringColor = ring?.level === "error" ? t.ansi1 : ring?.level === "warning" ? t.ansi3 : this.rpc ? t.foreground : t.dim;
        return h_flex()
          .flex_none()
          .items_center()
          .gap(RING_GAP)
          .whitespace_nowrap()
          .text_color(this.rpc ? t.foreground : t.dim)
          .when(ring !== null, (el) => el.child(
            div().relative().size(RING_SIZE).flex_none()
              .child(svg(`${ringDir}/track.svg`).absolute().size(RING_SIZE).text_color(this.rpc ? t.dim : t.border))
              .when(ring.step > 0, (track) => track.child(svg(arc).absolute().size(RING_SIZE).text_color(ringColor))),
          ))
          .child(item.text);
      }
      return item.id === "cwd" || !!this.rpc && item.id === "session"
        ? div().min_w(0).truncate().text_color(color).when(!!this.rpc, el => el.tooltip(item.text)).child(item.text)
        : div().flex_none().whitespace_nowrap().text_color(color).child(item.text);
    };
    if (this.rpc) return this.rpcFooterLine(t, state, left, right, working, value);
    const zone = (items) =>
      items.flatMap((item, i) => (i > 0 ? [div().flex_none().whitespace_nowrap().px(6).child("·"), value(item)] : [value(item)]));
    const statsIds = new Set(["tokens", "cache", "cost", "context"]);
    const firstStats = left.findIndex((item) => statsIds.has(item.id));
    const lastStats = left.findLastIndex((item) => statsIds.has(item.id));
    const summary = firstStats < 0 ? null : this.bubblePopup("session", h_flex()
      .id("composer-context")
      .flex_none().items_center().px(STATS_PAD_X).mx(-STATS_PAD_X).rounded(STATS_RADIUS)
      .hover(s => s.bg(t.hover))
      .on_hover(hovered => this.bubbleOver("session", hovered))
      .children(zone(left.slice(firstStats, lastStats + 1))),
    this.hovers.session.open ? this.sessionBubble(t, state) : null);
    const leftChildren = !summary ? zone(left) : [
          ...zone(left.slice(0, firstStats)),
          ...(firstStats > 0 ? [div().flex_none().child("·").px(6)] : []),
          summary,
          ...(lastStats + 1 < left.length ? [div().flex_none().child("·").px(6), ...zone(left.slice(lastStats + 1))] : []),
        ];
    return h_flex()
      .id("composer-footer")
      .w_full()
      .items_center()
      .pt(FOOTER_LINE_GAP)
      .pl(FOOTER_LINE_PAD_LEFT)
      .pr(FOOTER_LINE_PAD_RIGHT)
      .gap(12)
      .overflow_hidden()
      .when(true, el => this.text(el, "meta"))
      .text_color(t.dim)
      .child(h_flex().id("composer-footer-left").flex_1().min_w(0).items_center().gap(8).overflow_hidden().children(leftChildren)
        .when(working && state.workingMessage, (row) => row.child(div().id("composer-working-message").min_w(0).truncate().tooltip(state.workingMessage).child(state.workingMessage))))
      .when(right.length > 0 || working, (el) =>
        el.child(
          h_flex()
            .id("composer-footer-right")
            .flex_none()
            .items_center()
            .justify_end()
            .gap(FOOTER_SPINNER_GAP)
            // Pi's "Working" row is hidden under the composer: its spinner turns here, in front of the speed.
            .when(working, (row) =>
              row.child(this.workingIndicator(t)),
            )
            .children(zone(right)),
        ),
      );
  }

  workingIndicator(t) {
    return div().id("composer-working").flex_none().text_color(t.accent).tooltip("Working…")
      .child(this.icon("attachment-loading", FOOTER_SPINNER_WIDTH).spin(LOADING_SPIN_MS));
  }

  rpcFooterItems(t, items = []) {
    // RPC's standard ANSI codes refer to terminal colors, not fixed RGB values. Use the app's
    // palette and prefer the normal shade if its bright variant cannot be read in this theme.
    const palette = Array.from({ length: 16 }, (_, i) => [t[`ansi${i}`], t[`ansi${i % 8}`]]
      .find(color => (contrastRatio(color ?? "", t.background) ?? 0) >= TEXT_CONTRAST) ?? t.dim);
    return items.flatMap((item) => {
      if (typeof item.rawStatus !== "string") return [item];
      const text = plainStatus(item.rawStatus);
      if (!text) return [];
      let runs = statusRuns(item.rawStatus, palette);
      // Keep the speed labels separate even without ANSI colors or when two shades map to one.
      if (item.id === "status:tps") {
        runs = runs.flatMap(run => run.text.split(/(\\beff\\b|\\bttft\\b)/g).filter(Boolean).map(text => ({ ...run, text })));
      }
      return [{ id: item.id, text, runs: runs.some((run) => run.color) || item.id === "status:tps" ? runs : undefined }];
    });
  }

  /** Render each zone in order; a stats item opens the same popup on either side. */
  rpcFooterLine(t, state, left, right, working, value) {
    const stats = new Set(["tokens", "cache", "cost", "context"]);
    const activeHovers = new Set();
    const fixedLine = this.mode === "gui-v2";
    const stacked = !fixedLine && this.rpcWidth() < RPC_FOOTER_STACKED_WIDTH && left.length > 0 && (right.length > 0 || working);
    const rawMessage = fixedLine ? (this.error || (this.rpcSendError && rpcSendBanner(this.rpcSendError, this.hasRpcDraft(state))) ||
      (this.pendingCount() > 0 ? "Attaching…" : composerWorkingMessage(state.workingMessage))) : working ? state.workingMessage : undefined;
    const message = fixedLine && rawMessage ? rawMessage.replace(/[\r\n]+/g, " ") : rawMessage;
    const error = fixedLine && Boolean(this.error || this.rpcSendError);
    const zone = (items, side) => items.map((item, i) => {
      const key = `${side}-${i}-${item.id}`;
      const body = value({ ...item, key }).when(stacked && item.id === "cwd" && items.length > 1,
        el => el.max_w(this.rpcWidth() * RPC_FOOTER_PROJECT_SHARE));
      let field = body;
      if (state.session && stats.has(item.id)) {
        const kind = `session-${key}`;
        activeHovers.add(kind);
        const info = this.hovers[kind] ??= footerHover();
        field = h_flex().id(`composer-${key}`).flex_none().items_center()
          .px(STATS_PAD_X).mx(-STATS_PAD_X).rounded(STATS_RADIUS).hover(s => s.bg(t.hover))
          .on_mouse_move(e => { info.triggerBounds = e.bounds; })
          .on_hover(hovered => this.bubbleOver(kind, hovered)).child(body);
      }
      // When the zones stack and wrap, spacing separates items without leaving dots at row starts.
      return h_flex().min_w(0).max_w_full().items_center().gap(RPC_FOOTER_ITEM_GAP)
        .when(!stacked && i > 0, el => el.child(div().flex_none().child("·")))
        .child(field);
    });
    const leftChildren = zone(left, "left");
    const rightChildren = zone(right, "right");
    for (const kind of Object.keys(this.hovers)) {
      if (kind.startsWith("session-") && !activeHovers.has(kind)) delete this.hovers[kind];
    }
    const open = [...activeHovers].filter(key => this.hovers[key].open);
    const kind = open.find(key => this.hovers[key].over || this.hovers[key].onBubble) ?? open[0];
    const bubble = kind ? this.rpcUsageOverlay(t, state, kind) : null;
    return (stacked ? v_flex() : h_flex())
      .id("composer-footer").relative().w_full().items_center().pt(FOOTER_LINE_GAP)
      .when(fixedLine, el => el.h(FOOTER_LINE_GAP + Math.max(FOOTER_SPINNER_WIDTH, this.roles.meta.lineHeightDip ?? this.roles.meta.sizeDip)))
      .on_mouse_move(e => { this.rpcFooterBounds = e.bounds; })
      .pl(FOOTER_LINE_PAD_LEFT).pr(FOOTER_LINE_PAD_RIGHT)
      .gap(stacked ? 4 : 12).when(true, el => this.text(el, "meta")).text_color(t.dim)
      .when(fixedLine || leftChildren.length > 0 || message, el => el.child(
        h_flex().id("composer-footer-left").min_w(0).items_center().when(!fixedLine, row => row.flex_wrap())
          .gap_x(stacked ? RPC_FOOTER_WRAPPED_ITEM_GAP : RPC_FOOTER_ITEM_GAP).gap_y(RPC_FOOTER_WRAP_ROW_GAP)
          .when(stacked, row => row.w_full()).when(!stacked, row => row.flex_1())
          .children(leftChildren)
          .when(!fixedLine && !!message, row => row.child(
            div().id("composer-working-message").min_w(0).flex_1().truncate().tooltip(message)
              .when(error, status => status.role("alert").text_color(t.accent)).child(message),
          )),
      ))
      .when(fixedLine, el => el.child(
        h_flex().id("composer-footer-status").w(Math.min(140, this.rpcWidth() * 0.28)).flex_none().min_w(0).items_center()
          .when(!!message, row => row.child(div().id("composer-working-message").min_w(0).flex_1().truncate().tooltip(message)
            .when(error, status => status.role("alert").text_color(t.accent)).child(message)))
          .when(error && !!this.rpcSendError, row => row.child(Button.new("rpc-send-dismiss").role("button")
            .accessibility_label("Dismiss send error").size(FOOTER_SPINNER_WIDTH).flex_none()
            .cursor_pointer().tooltip("Dismiss send error").hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { this.rpcSendError = null; cx.notify(); })
            .child(this.icon("rpc-dismiss", FOOTER_SPINNER_WIDTH)))),
      ))
      .when(fixedLine || rightChildren.length > 0 || working, el => el.child(
        h_flex().id("composer-footer-right").min_w(0).when(!fixedLine, row => row.flex_wrap()).items_center().justify_end()
          .gap_x(stacked ? RPC_FOOTER_WRAPPED_ITEM_GAP : RPC_FOOTER_ITEM_GAP).gap_y(RPC_FOOTER_WRAP_ROW_GAP)
          .when(stacked, row => row.w_full()).when(!stacked, row => row.ml_auto())
          .when(fixedLine, row => row.child(div().w(FOOTER_SPINNER_WIDTH).flex_none().when(working, slot => slot.child(this.workingIndicator(t)))))
          .when(!fixedLine && working, row => row.child(this.workingIndicator(t)))
          .children(rightChildren),
      ))
      .when(bubble !== null, el => el.child(bubble));
  }

  /** Keep the whole bubble inside the composer, including when a right-zone item wraps left. */
  rpcUsageOverlay(t, state, kind) {
    const bubble = this.sessionBubble(t, state, kind);
    if (!bubble) return null;
    const trigger = this.hovers[kind].triggerBounds;
    const footer = this.rpcFooterBounds;
    const zoom = settings().zoom || 1;
    const width = Math.min(BUBBLE_WIDTH, this.rpcWidth());
    const center = trigger && footer ? (trigger.x + trigger.width / 2 - footer.x) / zoom : this.rpcWidth() / 2;
    const left = Math.max(0, Math.min(this.rpcWidth() - width, center - width / 2));
    const top = trigger && footer ? Math.max(0, (trigger.y - footer.y) / zoom) : FOOTER_LINE_GAP;
    return div().absolute().left(left).top(top).w(width).h(0)
      .child(div().id(`composer-${kind}-bubble-content`).absolute().bottom_full().w_full().pb(POPUP_GAP)
        .on_hover(hovered => this.bubbleHover(kind, hovered))
        .on_mouse_down_out((_e, cx) => { this.closeBubbles(); cx.notify(); })
        .child(bubble));
  }

  /** The slash or @ menu above the box, or null. */
  menuView(t) {
    const items = this.menuItems();
    if (!items || items.length === 0) return null;
    const first = Math.max(0, Math.min(this.menuIndex - MENU_ROWS + 1, items.length - MENU_ROWS));
    return this.list(
      t,
      items.slice(first, first + MENU_ROWS * 6).map((item, i) =>
        this.row(t, `composer-menu-${first + i}`, first + i === this.menuIndex, item.label, item.hint, (cx) => this.pickMenuItem(item, cx)),
      ),
      560,
      (cx) => {
        this.menuDismissed = true;
        cx.notify();
      },
    );
  }

  /** A pill button of the answer panel. */
  answerButton(t, id, label, { primary = false, tip, onClick }) {
    const palette = this.answerRoute()?.palette?.(t);
    return Button.new(id)
      .h(BUTTON).px(12).flex_none().flex().items_center().justify_center().rounded(BUTTON / 2)
      .when(true, el => this.text(el)).whitespace_nowrap()
      .bg(primary ? palette?.solid ?? t.solid : t.hover).text_color(primary ? palette?.solidText ?? t.solid_foreground : t.foreground)
      .cursor_pointer().hover((s) => s.bg(primary ? palette?.solidHover ?? t.hover : t.hover))
      .accessibility_label(tip ?? label)
      .focus_visible((s) => s.border_2().border_color(palette?.focus ?? t.accent))
      .on_click((_e, cx) => onClick(cx))
      .child(label);
  }

  /** A small icon button (enlarge, add image). */
  answerIconButton(t, id, iconName, tip, onClick, enabled = true) {
    return this.withControlTip(Button.new(id)
      .w(BUTTON).h(BUTTON).flex_none().flex().items_center().justify_center().rounded(BUTTON / 2)
      .text_color(t.muted)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => onClick(cx)))
      .accessibility_label(tip).disabled(!enabled)
      .focus_visible((s) => s.border_2().border_color(this.answerRoute()?.palette?.(t)?.focus ?? t.accent))
      .child(this.icon(iconName, 14)), id, tip);
  }

  /** F's "@ File": start a file reference at the caret, which opens the same `@` menu as typing `@`. */
  answerFileButton(t, enabled) {
    const editor = this.answerRoute().editor;
    return this.withControlTip(Button.new("answer-file")
      .h(BUTTON).px(8).flex_none().flex().items_center().justify_center().rounded(BUTTON / 2)
      .when(true, el => this.text(el)).whitespace_nowrap().text_color(t.muted)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => {
        editor.insertFileReference();
        cx.notify();
      }))
      .accessibility_label("Reference a file").disabled(!enabled)
      .focus_visible((s) => s.border_2().border_color(this.answerRoute()?.palette?.(t)?.focus ?? t.accent))
      .child("@ File"), "answer-file", "Reference a file");
  }

  /**
   * The composer while an answer is typed in it (F "Mix"): the pin names what is written and the whole question, the field is
   * the answer's, and the buttons save the answer. The message box, its attachments and its send button are not drawn: they are
   * kept untouched behind this panel and come back as they were.
   */
  answerPanel(t, writable, palette) {
    const route = this.answerRoute();
    const editor = route.editor;
    const spec = editor.client.spec;
    const pin = editor.pin();
    const state = this.state();
    const kept = this.input.value().trim() !== "" || this.stagedShown(state).length > 0;
    const kind = spec.target.kind;
    const menu = editor.menuItems();
    const pinRow = h_flex().id("answer-pin").w_full().gap(8).items_start().px(FIELD_PAD_LEFT - 8).pt(2)
      .child(div().flex_none().pt(2).text_color(t.muted).child(this.icon("answer-reply", 14)))
      .child(v_flex().id("answer-pin-text").flex_1().min_w(0).max_h(150).overflow_y_scroll().gap(1)
        .child(div().when(true, el => this.text(el, "section")).text_color(t.foreground).child(pin.subject))
        .child(div().when(true, el => this.text(el, "answerMeta")).text_color(t.dim).child(pin.where))
        .when(pin.prompt !== undefined, (el) => el.child(div().text_color(t.foreground).child(pin.prompt)))
        .when(pin.option !== undefined, (el) => el.child(h_flex().gap(6).child(div().text_color(t.dim).child("Option")).child(div().min_w(0).text_color(t.foreground).child(pin.option)))))
      .child(h_flex().flex_none().gap(6).items_center()
        .when(kept, (el) => el.child(div().text_color(t.dim).when(true, el => this.text(el, "answerMeta")).child("Your message is kept")))
        .child(this.answerIconButton(t, "answer-enlarge", "answer-expand", "Open in a window", (cx) => { route.openWindow(); cx.notify(); }, writable)));
    // F: the answer's field is an inset surface of the page colour inside the composer, and its text starts where the pin's
    // icon does (mockup `.editor.composer textarea { padding: 6px }` under `.mix-pin { padding-left: 4px }`).
    const field = this.text(div().id("answer-field")).min_w(0).min_h(ANSWER_EDITOR_HEIGHT).flex().items_start().overflow_hidden()
      .rounded(RPC_EDITOR_RADIUS).bg(t.background).text_color(t.foreground).px(RPC_FIELD_PAD).py(RPC_FIELD_PAD + RPC_EDITOR_FRAME)
      .child(!writable
        ? div().min_w(0).truncate().text_color(t.muted).child(editor.client.text || "Connecting to Pi…")
        : this.text(Textarea.new(editor.input).flex_1()));
    const images = route.renderImages ? route.renderImages(t) : spec.images.length > 0
      ? h_flex().flex_none().flex_wrap().gap(6).px(FIELD_PAD_LEFT).children(spec.images.map((image, i) =>
        this.chip(t, image.name ?? `image ${i + 1}`, `a${image.id}`, () => editor.removeImage(image.id), () => {}, "Image")))
      : null;
    const note = editor.message ?? editor.client.notice;
    const words = editor.client.text.trim() ? editor.client.text.trim().split(/\s+/).length : 0;
    const buttons = kind === "custom"
      ? [this.answerButton(t, "answer-save", "Save draft", { tip: "Save the answer", onClick: (cx) => this.saveAnswer({ advance: false }, cx) }),
        this.answerButton(t, "answer-save-next", "Save & continue", { primary: true, tip: "Save the answer and go to the next question", onClick: (cx) => this.saveAnswer({ advance: true }, cx) })]
      : [this.answerButton(t, "answer-save", kind === "review-note" ? "Save note" : "Save", { primary: true, tip: "Save the note", onClick: (cx) => this.saveAnswer({ advance: false }, cx) })];
    return [
      pinRow,
      field,
      ...(images ? [images] : []),
      ...(menu?.length ? [answerCompletionMenu({ t, editor, items: menu, role: this.roles.code, focus: route.palette?.(t)?.focus,
        onPick: (item, cx) => this.pickMenuItem(item, cx) })] : []),
      ...(note ? [div().id("answer-note").flex_none().px(FIELD_PAD_LEFT).when(true, el => this.text(el)).text_color(t.accent).child(note)] : []),
      ...(editor.client.conflict ? [h_flex().px(FIELD_PAD_LEFT).child(this.answerButton(t, "answer-keep-both", "Keep both", { tip: "Keep both versions", onClick: (cx) => { editor.keepBoth(); cx.notify(); } }))] : []),
      h_flex().w_full().gap(6).items_center()
        .when(spec.allow.images, (el) => el.child(this.answerIconButton(t, "answer-attach", "paperclip", "Paste an image", () => editor.attachClipboard(), writable)))
        .when(spec.allow.completion, (el) => el.child(this.answerFileButton(t, writable)))
        .child(div().flex_1())
        .child(div().text_color(t.dim).when(true, el => this.text(el, "answerMeta")).child(words ? `${words} ${words === 1 ? "word" : "words"}` : ""))
        .children(buttons),
    ];
  }

  render() {
    if (this.capabilityOnly) return div();
    // Secondary text (`dim`) must read at 4.5:1 on what the composer draws on, in every theme (LPT-1930).
    const t = readableTheme(theme());
    // Nothing to type into when Pi is not running in the pane.
    if (!this.piShown) return div().id(`composer-${this.terminal()}`).size_full().bg(t.background);
    this.roles = composerRoles(herdr.typography(), this.mode);
    const state = this.state();
    const busy = state.busy;
    const writable = !this.rpc || this.rpc.writable();
    const queue = visibleQueue(state);
    const available = writable && !this.sending;
    const hasInput = this.hasRpcDraft(state);
    const attached = this.attachments(t, state);
    const projectedDialog = this.hiddenTerminal() && state.editorFocused === false;
    const unifiedEditorSurface = this.mode === "gui-v2";
    const answering = this.answering();
    const reply = replyRequiredCopy(this.rpc?.replyRequired?.(), this.input.value(), answering);
    // The muted input border marks focus on the shell without introducing
    // a second frame or changing the space available to the draft.
    const palette = unifiedEditorSurface ? rpcComposerPalette(t, writable && (answering ? this.answerRoute().editor.focused : this.fieldFocused)) : undefined;

    const field = this.text(div().id("composer-field"))
      .relative()
      .min_w(0)
      .min_h(BUTTON)
      .flex()
      .items_center()
      .overflow_hidden()
      .text_color(t.foreground)
      .when(!this.rpc, el => el.pl(FIELD_PAD_LEFT).mr(-FIELD_OUTSET_RIGHT))
      .when(!!this.rpc, el => el.min_h(RPC_EDITOR_HEIGHT))
      .when(unifiedEditorSurface, el => el.p(RPC_FIELD_PAD + RPC_EDITOR_FRAME))
      .when(!!this.rpc && !unifiedEditorSurface, el => el.p(RPC_FIELD_PAD)
        .rounded(RPC_EDITOR_RADIUS).bg(t.background).border_2().border_color(this.fieldFocused ? t.accent : t.background))
      .child(!writable ? div().min_w(0).truncate().text_color(t.muted).child(this.input.value() || (state.reconnecting
        ? (busy ? "Steer the agent…" : "Message Pi…")
        : state.sessionId ? "Another view is editing this session." : "Connecting to Pi…"))
        : reply?.placeholder ? div().flex_1().text_color(t.dim).accessibility_label(reply.placeholder).child(reply.placeholder)
        : projectedDialog ? div().flex_1().text_color(t.dim).on_click(() => {
            const command = composerViewCommand(props()?.pane, "dialog-focus");
            if (command) run(command);
          }).child(this.input.value() || "Message Pi…")
        : this.text(Textarea.new(this.input).flex_1(), this.inputRole()))
      .when(this.busySend && writable && !projectedDialog && !reply?.placeholder && this.input.value() === "", el => el.child(
        div().absolute().top_0().bottom_0().left(RPC_FIELD_PAD + RPC_EDITOR_FRAME).flex().items_center()
          .when(true, el => this.text(el)).text_color(t.dim)
          .child(busy ? "Steer the agent…" : "Message Pi…")));
    // The model control takes the room between the plus and the send button and gives way first: its name truncates.
    const narrow = this.rpcStacked();
    const trailing = () => [
      h_flex().flex_1().min_w(0).justify_end().child(reply
        ? div().text_color(t.muted).accessibility_label(reply.status).child(reply.status)
        : this.modelControl(t, state, narrow ? "thinking" : undefined)),
      this.busySend ? this.rpcSendControl(t, { busy, writable, available, hasInput })
        : busy && (this.rpc ? writable && !hasInput : this.input.value().trim() === "")
        ? this.circle(t, "composer-stop", this.icon(this.rpc ? "rpc-stop" : "stop", 14), (cx) => this.stop(cx))
        : this.circle(t, "composer-send", this.sending > 0 ? "…" : this.icon(this.rpc ? "rpc-arrow-up" : "arrow-up", 14), (cx) => this.send(cx),
          !hasInput || (!!this.rpc && (!available || this.pendingCount() > 0)), palette),
    ];

    // Two rows: the field across the box, and below it the controls (attach on the left; model, reasoning
    // and send on the right). The field grows with its text; the controls stay at the bottom edge.
    const controls = h_flex().w_full().gap(this.rpcCompact() ? RPC_COMPACT_PAD : 6)
      .items_center().child(this.attachButton(t, palette)).children(trailing());
    const body = answering ? this.answerPanel(t, writable, palette) : [
      field,
      narrow && !reply ? v_flex().w_full().child(this.modelControl(t, state, "model")).child(controls) : controls,
    ];

    // The box is as high as its content; its measured height sets the footer (fit()).
    const box = this.text(v_flex().id("composer-box"))
      .w_full()
      .flex_none()
      .gap(4)
      .px(this.rpc ? RPC_SHELL_PAD : BOX_PAD_X)
      .py(this.rpc ? RPC_SHELL_PAD : 5)
      .rounded(this.rpc ? RPC_SHELL_RADIUS : RADIUS)
      .border_1()
      .border_color(palette?.border ?? t.border)
      .bg(palette?.fill ?? (this.rpc ? t.raised ?? t.surface : t.surface))
      .when(!this.busySend && !answering && (queue.items.length > 0 || queue.more > 0), (el) => el.child(v_flex().id("composer-queued").min_w(0).gap(2).px(FIELD_PAD_LEFT)
        .children(queue.items.map((item) => div().min_w(0).truncate().when(true, el => this.text(el)).text_color(t.dim).tooltip(item.text).child(`${item.mode === "steering" ? "Steering" : "Follow-up"}: ${item.text}`)))
        .when(queue.more > 0, (row) => row.child(div().when(true, el => this.text(el)).text_color(t.dim).child(`+${queue.more} more`)))))
      .when(!answering && attached.length > 0, (el) => el.child(h_flex().flex_none().flex_wrap().gap(6).px(FIELD_PAD_LEFT).children(attached)))
      .when(this.error && !unifiedEditorSurface, (el) => el.child(div().flex_none().px(FIELD_PAD_LEFT).when(true, el => this.text(el)).text_color(t.accent).child(this.error)))
      .when(this.pendingNativeEdit?.conflict || this.viewDraftConflict !== null, (el) => el.child(h_flex().px(FIELD_PAD_LEFT).child(h_flex().h(BUTTON).px(6).items_center().cursor_pointer().text_color(t.foreground).hover((s) => s.bg(t.raised)).tooltip("Keep both drafts (Ctrl+Alt+R)").on_click((_e, cx) => this.keepBothDrafts(cx)).child("Keep both"))))
      .children(body)
      .when(!!this.rpc && this.picker !== null && writable && !busy && this.mode !== "gui-v2", el =>
        el.relative().child(this.rpcPicker(t, state)));

    const footer = this.footerLine(t, state);
    const menu = answering ? null : this.menuView(t);
    // Only the shadow is faded; the editor surface keeps the theme's full contrast.
    const shell = this.rpc ? v_flex().relative().w_full()
      .child(div().absolute().inset_0().rounded(RPC_SHELL_RADIUS).shadow_2xl().opacity(RPC_SHELL_HALO_OPACITY))
      .child(box) : box;
    const tip = !menu && this.picker === null && this.controlTip?.visible ? this.controlTip : null;
    const hinted = unifiedEditorSurface ? Popup.new("composer-control-tip", shell)
      .w_full().anchor(tip?.id === "composer-attach" ? "bottom_left" : "bottom_right")
      .when(tip !== null, el => el.content(div().pb(RPC_TOOLTIP_GAP).child(
        div().role("tooltip").px(RPC_TOOLTIP_PAD_X).py(RPC_TOOLTIP_PAD_Y)
          .rounded(STATS_RADIUS).border_1().border_color(t.border).bg(t.surface)
          .when(true, el => this.text(el, "meta")).text_color(t.foreground)
          .child(tip.label),
      ))) : shell;
    const anchored = Popup.new("composer-menu", hinted).anchor("bottom_left").when(menu !== null, (el) => el.content(menu));

    return h_flex()
      .id(`composer-${this.terminal()}`)
      .when(!!this.pickerFocus, el => el.track_focus(this.pickerFocus).on_key_down((event, cx) => {
        if (!this.picker || !this.pickerFocus.is_focused()) return;
        if (["up", "down", "pageup", "pagedown", "home", "end", "enter", "escape"].includes(event.key)) {
          this.rpcPickerKey(event.key, cx);
        } else if (this.picker === "model" && this.state().modelScopeStatus !== "scoped-empty" && event.key_char) {
          // Search may not have mounted yet. Deliver the actual typed character through
          // the textarea's selection-aware API rather than dropping it or editing the draft.
          this.modelSearch.replace(event.key_char);
          this.rpcPickerIndex = 0;
          this.revealRpcPickerItem(this.state());
          cx.notify();
        }
        cx.stop_propagation();
      }))
      .when(!this.rpc, el => el.size_full())
      .when(!!this.rpc, el => el.w_full().flex_none())
      .justify_center()
      .items_end()
      .px(this.rpc ? this.rpc.inset : FOOTER_PAD_X)
      .pt(FOOTER_PAD_TOP)
      .pb(FOOTER_PAD_BOTTOM)
      .bg(t.background)
      .on_drop((e, cx) => { if (!this.answering()) this.addFiles(e.paths, cx); cx.notify(); })
      .key_context(this.keyContext())
      .on_action("composer_up", (_e, cx) => this.onKey("up", cx))
      .on_action("composer_down", (_e, cx) => this.onKey("down", cx))
      .on_action("composer_tab", (_e, cx) => this.onKey("tab", cx))
      .on_action("composer_enter", (_e, cx) => this.onKey("enter", cx))
      .on_action("composer_send", (_e, cx) => this.send(cx))
      .on_action("composer_escape", (_e, cx) => this.onKey("escape", cx))
      .on_action("composer_backspace", (_e, cx) => this.dropLastStaged(cx))
      .on_action("composer_keep_both", (_e, cx) => this.keepBothDrafts(cx))
      .on_action("composer_answer_escape", (_e, cx) => {
        // Esc closes the @ menu first; then it leaves the editor and keeps the text.
        if (this.menuItems()?.length) this.onKey("escape", cx);
        else this.leaveAnswer("esc", cx);
      })
      .on_action("composer_answer_swap", (_e, cx) => {
        const route = this.answerRoute();
        if (!route) return;
        route.editor.toggleSuspended();
        cx.notify();
      })
      .on_action("composer_paste", (_e, cx) => this.paste(cx))
      .when(!!this.rpc, el => {
        for (const [, action] of RPC_PICKER_KEYS) el = el.on_action(`rpc-picker:${action}`, (_e, cx) => this.rpcPickerKey(action, cx));
        return el;
      })
      .when(this.busySend, el => {
        for (const key of RPC_SEND_MENU_KEYS) el = el.on_action(`rpc-send-menu:${key}`, (_e, cx) => this.rpcSendMenuKey(key, cx));
        return el.on_action("rpc-send-follow-up", (_e, cx) => this.sendRpc(cx, "followUp"));
      })
      .when(true, (el) => {
        for (const key of ["pageup", "pagedown", "home", "end", "ctrl-f"]) {
          el = el.on_action(`composer_view_${key}`, () => {
            const command = composerViewCommand(props()?.pane, key === "ctrl-f" ? "search" : key);
            if (command) run(command);
          });
        }
        return el;
      })
      .when(true, (el) => {
        for (const [id, list] of Object.entries(state.keys ?? {})) {
          list.forEach((key, i) => {
            el = el.on_action(`pi:${id}:${i}`, (_e, cx) => this.piKey(id, key, cx));
          });
        }
        return el;
      })
      .child(
        // The box and the line under it are measured together: their height sets the footer (fit()).
        v_flex()
          .id("composer-column")
          .font_family(this.roles.body.family)
          .when(unifiedEditorSurface, layout => this.text(layout))
          .w_full()
          .when(!!this.rpc, el => el.max_w(this.rpc.width))
          .when(!this.rpc, el => el.on_size_change((size, cx) => this.fit(size.height, cx)))
          .child(anchored.flex_none())
          .when(!!this.rpcSendError && !answering && !unifiedEditorSurface, el => el.child(this.rpcSendErrorLine(t)))
          .when(footer !== null, (el) => el.child(footer)),
      );
  }
}
