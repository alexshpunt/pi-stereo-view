import { callDisclosureLabel, callLabelHeight, paintCallLabel } from "./tool-renderers/call-label.js";
import { DETAIL_DISCLOSURE_GAP, detailActionEnd } from "./tool-renderers/detail-group.js";
import { fitImage, toolCardSurface, toolHoverSurface } from "./tool-renderers/presentation.js";
import { openAskImage, openToolImage } from "./tool-renderers/image-dialog.js";
import { PANEL_INSET } from "./tool-renderers/render.js";
import { ToolOverflowScrolls } from "./tool-renderers/overflow-scrolls.js";
import { ToolDetailState } from "./tool-renderers/detail-state.js";
import { ToolImageFocus } from "./tool-renderers/image-focus.js";
import { Background, PathBuilder, div, image, svg } from "gpui-kit";
import { AnsiRows, Button, h_flex, Scrollbar, ScrollHandle, TextareaState, TextView, v_flex, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import * as gpuiBase from "gpui-base";
import { agents, checking, closeOverlay, exec, focused, layoutOptions, panes, props, run, setShared, shared, terminals, theme, typography, window as appWindow } from "herdr";
import { RpcPreviewClient } from "./rpc-preview-client.js";
import { isRpcPeek } from "./view-placement.js";
import { PeekFit } from "./rpc-peek-fit.js";
import { RpcDialogView } from "./rpc-dialog-view.js";
import { DockHost } from "./rpc-dock-host.js";
import { AskStore } from "./rpc-ask-store.js";
import { AskFormController } from "./rpc-ask-form-model.js";
import { AskImages } from "./rpc-ask-image-transport.js";
import { REVIEW_IMAGE_KEY } from "./rpc-ask-form-image-strip.js";
import { ContextLoader } from "./rpc-ask-context.js";
import { closeContextIfGone, defineContextWindow, isShown as contextShown } from "./rpc-ask-context-window.js";
import { AskFormOccupant, askFocusKeys, askPalette } from "./rpc-ask-form.js";
import { ASK_EDITOR_TAB_BINDINGS, askEditorSendBindings, openerId } from "./rpc-ask-form-question.js";
import { QUEUE_FOCUS_KEYS } from "./rpc-ask-queue.js";
import { AskResumeStrip } from "./rpc-ask-resume.js";
import { renderAskCard } from "./rpc-ask-card.js";
import { openAskNavigation, includeCurrentAsk, adjacentAsk, askAfterClose } from "./rpc-ask-navigation.js";
import { AskAnswerBridge } from "./rpc-ask-answer.js";
import { answerImagesOf } from "./rpc-ask-answer-images.js";
import { createWindowKit, FormBox } from "./rpc-window-kit.js";
import { OVERLAY_CHAT_MAX_WIDTH, OVERLAY_INSET } from "./rpc-ask-page.js";
import { TerminalStore } from "./rpc-terminal-store.js";
import { shownRow, shownRowKey } from "./rpc-terminal-rows.js";
import { bashTerminalAddress } from "./bash-terminal-link.js";
import { paintActivityToolBody, plainHtml, renderToolBody as renderTypedToolBody } from "./rpc-preview-tools.js";
import { createChatZoomHost, chatBlockNeedsZoom, chatToolNeedsZoom } from "./chat-overflow-zoom.js";
import { ChatWorkCopy, WORK_COPY_CONTROL_HEIGHT, WORK_COPY_TEXT_RESERVE } from "./chat-work-copy.js";
import { formatToolCopy, toolCopyFormats, toolCopyParts } from "./chat-work-copy-model.js";
import { reconcilePreviewRows } from "./rpc-preview-rows.js";
import { collapseErrorRows, errorTitle, isErrorRow } from "./rpc-error-bubble.js";
import { FOLD_MAJOR as TOOL_FOLD_MAJOR, rpcFold } from "./rpc-fold.js";
import { RpcStartupView } from "./rpc-startup-view.js";
import { estimateNotice, renderNotice } from "./rpc-f-notice.js";
import { ToolDetailsCache } from "./tool-renderers/cache.js";
import { createReplyRenderer, renderInertMarkdown } from "./reply-renderer.js";
import { replyParts } from "./rich-replies.js";
import { ChatReplyBlockActions } from "./chat-reply-block-actions.js";
import { ReplyDiagrams, diagramFonts } from "./reply-diagrams.js";
import { ReplyLivePages } from "./reply-live-pages.js";
import { collectImage, publishImage } from "./publish-image.js";
import { copyMessageText, COPY_FEEDBACK_MS } from "./copy-message.js";
import { deliveryPreviewText, displayedText, messageClock } from "./rpc-message-text.js";
import { DEFAULT_ACTIVITY_GAP, fitActivityGap } from "./activity-preferences.js";
import { guiTypography, paintRole, textTypography } from "./rpc-typography.js";
import { activityMetricBudget, fitThoughtUsage, SummaryFit, thoughtUsageLabels } from "./rpc-summary-fit.js";
import { thoughtMarkdown } from "./rpc-thought-markdown.js";
import { rpcCounterpart } from "./rpc-counterpart.js";
import { rpcJumpLayout } from "./rpc-jump-layout.js";
import { DIVIDER_WIDTH, readRpcSplitState, rpcSplitLayout, saveRpcSplitState } from "./rpc-split-layout.js";
import { rpcTurnStripeGeometry, rpcTurnStripeSpans, rpcTurnStripeWidth } from "./rpc-turn-stripe.js";
import { collectToolCopy } from "./tool-renderers/copy.js";
import { RpcActivityKeyboardFocus, RpcTurnHover } from "./rpc-turn-hover.js";
import { RpcGuiHistory } from "./rpc-gui-history.js";
import { chatWorkGroups } from "./chat-work-groups.js";
import { WorkWindow, renderWorkWindow } from "./chat-work-window.js";
import { WorkStripView, renderWorkStrip } from "./chat-work-strip-render.js";
import { APP_SCROLLBAR_GUTTER, LOGICAL_SCROLLBAR_GUTTER } from "./scrollbar-gutter.js";
import { renderWorkLine, workLinePresentation, WorkDigitMetrics, WORK_BODY_INSET } from "./chat-work-line.js";
import { plannotatorSubject, renderCommunicationLine } from "./chat-communication-line.js";
import { WorkLineClock } from "./chat-work-line-model.js";
import { ReasoningGlide, renderChatReasoning } from "./chat-reasoning.js";
import { HistoryAll } from "./rpc-history-all.js";
import { paintLogicalScrollbar, scrollbarGesture } from "./rpc-logical-scroll.js";
import { createSearchBar } from "./search-bar.js";
import { activityClockParts, activityClockSample, CLOCK_FOCUS_OFFSET, CLOCK_INK_PAD, CLOCK_OUTSET, CLOCK_TO_FOLD_GAP, renderActivityClock } from "./rpc-activity-clock.js";
import { rpcActionColor, rpcActionLayers, rpcActivityBandSurface, rpcCardSurface, rpcClockLayers, rpcDividerColor, rpcFoldChevronColor,
  rpcBubbleSurface, rpcMarkdownCodeSurface, rpcPlatedActionColor, rpcReasoningColor, rpcReplySurface, rpcSignalColor, rpcStatusColor, rpcToolErrorSurface, rpcTurnColors } from "./rpc-turn-colors.js";

// Tab window placement persists across view remounts for the App session.
// A transient peek has its own memory and cannot overwrite the tab placement.
const tabWindowMemory = {};

const TRANSCRIPT_LIST = "rpc-preview-history";
const ACTIVITY_LIST = "rpc-preview-activity";
const PREVIEW_TAB_CONTEXT = "StereoPreviewFocus";
const NEXT_CONTROL = "stereo_preview_focus_next";
const PREVIOUS_CONTROL = "stereo_preview_focus_previous";
const SPLIT_TOGGLE = "rpc-activity-toggle";
const DIVIDER_RULE = 1;
const HISTORY_COMPOSER_GAP = 14;
const COMPOSER_FADE_HEIGHT = 18;
const SHARED_HISTORY_FADE_HEIGHT = 56;
const TOP_HISTORY_FADE_HEIGHT = 14; // Soften the first partially visible line.
const DIVIDER_DOUBLE_GAP = 1.5; // About two native pixels at 150% display scale.
const DIVIDER_BAR_WIDTH = 3.5; // About five native pixels at 150%.
const DIVIDER_SHADOW_WIDTH = (DIVIDER_WIDTH - DIVIDER_BAR_WIDTH) / 2;
const GRADIENT_RIGHT = 90;
const GRADIENT_LEFT = 270;
const SKELETON_HEIGHT = 8, SKELETON_RADIUS = 3, SKELETON_OPACITY = 0.35;
const SKELETON_CLOCK_WIDTH = 56, SKELETON_USAGE_WIDTH = 96, SKELETON_BODY_WIDTH = 180, SKELETON_TOOL_WIDTH = 64;
const GAP = 20; // Space between messages; adjacent tool rows have their own compact rhythm.
const WORK_WINDOW_BODY_MAX_HEIGHT = 220; // Maximum height of the scrollable body, excluding the header.
const STICKY_WORK_CONTROL_HEIGHT = 24; // Segmented controls include their border.
const STICKY_WORK_HEADER_PADDING = 12; // Header's two vertical insets.
const PART_GAP = 6;
const TURN_SEPARATOR_THICKNESS = 2; // Guarantees a full-coverage core at fractional display scales.
const TURN_BLOCK_PAD = 8;
const CHAT_INSIDE_TURN = 6;
const ACTIVITY_INSIDE_TURN = 3;
const TURN_JOIN_OVERLAP = 1; // Cover subpixel raster seams between virtual rows of the same turn.

const CLOCK_BUTTON_HEIGHT = 24;
const CLOCK_APPROXIMATE_WIDTH = 6;
const RICH_PART_GAP = 14;
const BLOCK_INSET = 6; // Inset content inside the highlight, not the stripe gap.
const ACTIVITY_DIVIDER_GAP = 8;
const ACTIVITY_SCROLL_GUTTER = LOGICAL_SCROLLBAR_GUTTER; // Reserve the entire interactive track.
const INSET = 20; // Shared side gutter for history and the composer.
const CARD_INSET = 12;
const TOOL_HEADER_RING_GUTTER = 4; // Two-DIP stroke and two-DIP clearance before the time pill.
const NARROW_ACTIVITY_BODY_MIN = 160; // Use the full card when alignment with its label would crowd the body.
const TOOL_HEADER_FOCUS_INSET = 2; // Leave room between the focus stroke and header paint.
const MAX_TRANSCRIPT_WIDTH = 760; // Startup and dialog fallback before the pane is measured.
const BUBBLE_RADIUS = 8; // Shared radius for user and assistant chat bubbles, in DIP.
const BUBBLE_MAX_FRACTION = 0.8;
const CHAT_COLUMN_FRACTION = 0.8;
const CHAT_COLUMN_MIN_WIDTH = 600;
const BUBBLE_MIN_WIDTH = 48;
const USER_IMAGE_WIDTH = 200; // Maximum thumbnail extent inside a message bubble.
const USER_IMAGE_HEIGHT = 140;
const USER_IMAGE_GAP = 6;
const USER_IMAGE_RADIUS = 6;
const USER_FILE_HEIGHT = 28; // A compact, single-line attachment chip.
const USER_FILE_INSET = 8;
const USER_FILE_RADIUS = 6;
const AVERAGE_GLYPH_RATIO = 0.56; // Estimate the width of short bubbles; the text view wraps normally.
const TOOL_INSET = 18;
const ACTIVITY_ACTION_FADE = 7; // Blend the text into the action wells.
const TOOL_RADIUS = 6;
const TOOL_HEIGHT = 26;
const TOOL_VERTICAL_ROOM = 3; // Keep action rows in the same rhythm as thought and usage lines.
const LEGACY_TOOL_VERTICAL_ROOM = 12;
const TOOL_SECTION_GAP = 12; // Separate payload sections more tightly than messages.
const TOOL_STATUS_GAP = 4; // Join the state marker to its tool name.
const TOOL_LABEL_GAP = 8; // Between the fold and body, and between tool labels.
const TOOL_LIGHT_SIZE = 10; // Status halo; the solid centre remains smaller.
const MIN_ACTIVITY_HEADER_BODY = 196; // Keep configured side gaps from stealing the header's text budget.
const BAR_HEIGHT = 32;
const ACTION_HEIGHT = 24;
// Controls occupy their own lane between Chat's scrollbar and the divider.
const TOGGLE_LANE_WIDTH = ACTION_HEIGHT + 2 * PART_GAP;
const CHAT_SIDE_INSET = Math.max(LOGICAL_SCROLLBAR_GUTTER, ACTION_HEIGHT + 5 - BLOCK_INSET);
const NESTED_HOVER_INSET = 4;
const NESTED_ROW_BLEED = 6;
const ACTIVITY_ROW_EXTRA_BLEED = 3; // Shared side inset for Activity bands and cards; leaves room around the clock.
const ROW_VERTICAL_BLEED = TURN_BLOCK_PAD - NESTED_ROW_BLEED;
const TOOL_BODY_END_INSET = CARD_INSET - ROW_VERTICAL_BLEED;
const ACTIVITY_BAND_RISE = 1; // Align the paint with the pill, rather than the virtual-row pitch.
const DELIVERY_BODY_TOP_PAD = 3; // Keep a 6-DIP text gap below the hovered delivery header.
const REVIEW_FILE_LIMIT = 5; // Show the first files before expanding the target list.
const REVIEW_FILE_INDENT = 14; // Nest file names under their relative folder.
const REVIEW_RULE_HEIGHT = 1; // Separate targets from the review body.
const REPLY_ACTION_GLYPH_OUTSET = 4; // Preserve a 2-DIP gutter from the reply layer to the action focus ring.
const DELIVERY_ACTION_GLYPH_OUTSET = 6; // Align visible ink with the expanded delivery body.
const JUMP_HEIGHT = 26; // A compact pill, outside both scrolling lists.
const JUMP_GUTTER = 4;
const JUMP_COMPOSER_GAP = 8;
const MESSAGE_HEADER_HEIGHT = 18;
const MESSAGE_HEADER_VERTICAL_ROOM = 4; // Keep time and usage above the message without moving the bubble or Copy.
const ICON = 14;
const HISTORY_FADE_HEIGHT = 32; // About one and a half body lines; separate from the composer shadow.
const HISTORY_FADE_ANGLE = 180;
const HISTORY_FADE_START = 0.125; // Leave the upper edge untouched before approaching the composer.
const TAIL_SPACE = HISTORY_FADE_HEIGHT + PART_GAP;
// Adjust for the final row's line box and action controls relative to visible ink.
const CHAT_TAIL_INK_CLEARANCE = 6;
const ACTIVITY_TAIL_INK_CLEARANCE = 6;
const RECT_SHAPE = PathBuilder.fill().move_to(0, 0).line_to("100%", 0)
  .line_to("100%", "100%").line_to(0, "100%").close().build();
const MAX_IN_FLIGHT = 4;
const SUMMARY_WIDTH_VARIANTS = 4;
// The supervisor checks both identity fields and holds the writer fence before returning to TUI.
const RETURN_TUI_CLIENT = `const net=require('node:net');
const socket=process.argv[1], request=process.argv[2];
if(!/^\\/tmp\\/pi-rpc-preview-[A-Za-z0-9]{6}\\/e$/.test(socket)||Buffer.byteLength(request)>1024)process.exit(2);
let reply='',done=false;const c=net.createConnection(socket);
const fail=()=>{if(!done){done=true;c.destroy();process.exitCode=1}};
c.setEncoding('utf8');c.setTimeout(3000,fail);c.on('error',fail);c.on('connect',()=>c.write(request+'\\n'));
c.on('data',part=>{reply+=part;if(reply.length>1024)return fail();if(reply.includes('\\n')&&!done){done=true;process.stdout.write(reply.slice(0,reply.indexOf('\\n')));c.end();}});c.on('end',()=>{if(!done)fail()});`;
const TICK_MS = 100;
/** The dock stack never takes more than this share of its pane, so a short pane keeps its history. */
const DOCK_MAX_SHARE = 0.5;
/** Variant F's natural history minimum: clamp(72px, 48dvh - 200px, 154px). */
const ASK_FEED_MIN = 72;
const ASK_FEED_MAX = 154;
const ASK_FEED_SHARE = 0.48;
const ASK_FEED_INSET = 200;
/** The maximized ask form leaves this much of its pane's height around it. */
const OVERLAY_VERTICAL = OVERLAY_INSET.top + OVERLAY_INSET.bottom;
const RETRY_MS = 1500;
// Leave time to report an unresolved warm start before the App's 8 s handoff deadline.
const RETURN_WARM_WAIT_MS = 5_000;
const END_SLOP = 4;
const GO_TO_HIGHLIGHT_MS = 1500;


function paintOverflowFade(color, start, axis = "x", from = color + "00", to = color) {
  return window.paint_path(RECT_SHAPE, Background.linear_gradient(
    axis === "y" ? (start ? 0 : 180) : (start ? GRADIENT_LEFT : GRADIENT_RIGHT), from, to));
}

function paintTopScrollFade(color, height = TOP_HISTORY_FADE_HEIGHT) {
  const transparent = `${color.slice(0, 7)}00`;
  return window.paint_path(RECT_SHAPE, Background.linear_gradient(HISTORY_FADE_ANGLE, color, transparent))
    .absolute().top_0().left_0().w_full().h(Math.min(TOP_HISTORY_FADE_HEIGHT, height));
}

function nearEnd(scroll) {
  return scroll.offset().y + scroll.viewport_size().height >= scroll.content_size().height - END_SLOP;
}

// Layout changes can move the native offset without a reader gesture.
function historyScrollDirection(previous, current, programmatic) {
  if (programmatic || !previous || previous.height !== current.height || previous.extent !== current.extent) return null;
  if (current.offset < previous.offset) return "earlier";
  if (current.offset > previous.offset) return "newer";
  return null;
}

function historyColumn(id) {
  return {
    id, width: 0, scroll: VirtualListScrollHandle.new(), follow: true, pendingScroll: false,
    atEnd: true, pastTop: false, anchor: undefined,
    rows: [], index: new Map(), sizes: new Float64Array(), measured: new Float64Array(), starts: new Float64Array(1),
  };
}

/** Load the same embedded composer for the App preflight and the live preview. */
export async function loadRpcComposer() {
  const composer = await import("./paste-composer/main.js");
  if (typeof composer.createRpcComposer !== "function") throw new Error("Missing Stereo RPC composer factory");
  return composer;
}

function queuedPreviewHeight(shown, width) {
  return shown?.state === "ready" ? Math.min(USER_IMAGE_HEIGHT, width * BUBBLE_MAX_FRACTION - 2 * CARD_INSET) : USER_FILE_HEIGHT;
}

/** One opt-in conversation. The broker owns the only Pi process and the session file. */
export class RpcPreviewView {
  constructor(cx, spawnStream, assets, shown) {
    this.cx = cx;
    this.spawnStream = spawnStream;
    this.assets = assets;
    this.shown = shown;
    this.chat = historyColumn(TRANSCRIPT_LIST);
    const placement = props();
    this.activity = placement?.view === "gui-v2" ? historyColumn(ACTIVITY_LIST) : null;
    if (this.activity) { this.chat.initialLanding = true; this.activity.initialLanding = true; }
    this.peek = isRpcPeek(placement);
    this.askPeek = placement?.peekView === "ask" && typeof placement.flowId === "string";
    this.askPeekId = this.askPeek ? placement.flowId : undefined;
    this.peekFit = this.askPeek ? new PeekFit(
      (height, width) => run("terminal.peek.fit", {
        terminal: placement.terminal, flowId: this.askPeekId, height,
        ...(width === undefined ? {} : { width }),
      }),
      () => this.wake(false),
    ) : undefined;
    this.askCards = new Map();
    this.historyOnly = this.peek && placement.rpcReadOnly === true;
    this.splitPane = this.peek ? undefined : placement?.pane;
    // A rebuilt tab restores the split by pane, independent of the RPC route.
    // Peek ids identify a mount, not a pane preference.
    this.splitStorage = { getItem: shared, setItem: setShared };
    this.startup = this.activity ? new RpcStartupView(cx, this.splitPane, () => this.wake(),
      session => this.client?.request("startup-catalogue", { session }) ?? Promise.resolve({ error: "Pi is disconnected." }),
      session => this.client?.request("startup-context", { session }) ?? Promise.resolve({ error: "Pi is disconnected." }),
      () => {
        // Opening a startup section grows above the history. Like a fold toggle,
        // keep its control in place instead of following the tail during reflow.
        this.chat.anchor = undefined;
        this.chat.follow = false;
        this.chat.pendingScroll = true;
      }) : undefined;
    this.splitState = readRpcSplitState(this.splitStorage, this.splitPane);
    this.panelKey = undefined;
    this.panelFolded = false;
    this.panelAutoOpen = false;
    this.splitToggleFocus = this.activity ? cx.focus_handle() : undefined;
    this.questionsToggleFocus = this.activity ? cx.focus_handle() : undefined;
    if (this.activity) cx.bind_keys([
      { keystroke: "tab", action: NEXT_CONTROL, context: PREVIEW_TAB_CONTEXT },
      { keystroke: "shift-tab", action: PREVIOUS_CONTROL, context: PREVIEW_TAB_CONTEXT },
      ...ASK_EDITOR_TAB_BINDINGS,
    ]);
    this.type = typography();
    this.columns = this.activity ? [this.chat, this.activity] : [this.chat];
    this.historyRows = [];
    this.receivedTools = new Map();
    this.projectedRows = [];
    this.guiHistory = this.activity ? new RpcGuiHistory() : undefined;
    this.copies = new Map();
    this.turnHover = new RpcTurnHover();
    this.expanded = new Set();
    this.errorDetails = new Map();
    this.closedReasoning = new Set();
    this.workStates = new Map();
    this.workWindows = new Map();
    this.workStrips = new Map();
    const reportCopyError = (error, cx) => {
      this.copyError = error?.message ?? "Could not copy this item.";
      this.wake();
      cx.timer.after(COPY_FEEDBACK_MS, () => { this.copyError = null; this.wake(); });
    };
    this.chatZoom = createChatZoomHost(reportCopyError);
    this.chatControlsRevision = 0;
    this.workCopy = new ChatWorkCopy(() => this.client, () => { this.chatControlsRevision++; this.wake(); }, reportCopyError);
    this.replyBlockActions = new ChatReplyBlockActions(gpuiBase.TextViewBlockActionsHandle, this.workCopy, this.chatZoom,
      callback => this.cx.timer.after(0, callback));
    this.chatBlockHeights = new Map();
    this.chatBlockSnapshots = new Map();
    this.chatBlockHover = undefined;
    this.chatToolWidths = new Map();
    this.chatTerminalWidths = new Map();
    this.workHover = undefined;
    this.workFocus = new Map();
    this.reasoningGlides = new Map();
    this.workMetrics = new WorkDigitMetrics(() => { this.workRevision++; this.wake(); });
    this.workRevision = 0;
    this.workClock = new WorkLineClock({ after: (ms, task) => this.cx.timer.after(ms, task), wake: () => { this.workRevision++; this.wake(); } });
    /** @type {Map<string, number>} */
    /** @type {WeakMap<object, Map<string, {fit: SummaryFit, key: number}>>} */
    this.summaryFits = new WeakMap();
    this.summaryFitSequence = 0;
    /** @type {WeakMap<object, {font: string, full: SummaryFit, numbers: SummaryFit, key: number}>} */
    this.metricFits = new WeakMap();
    /** @type {WeakMap<object, {font: string, key: number, labels: string[], widths: Map<string, number>, preview: string, previewWidth: number | undefined}>} */
    this.thoughtMetricFits = new WeakMap();
    /** @type {Map<string, number>} */
    this.activityMetricGutters = new Map();
    this.activityLabels = false;
    this.pointerFocusedTool = null; // Only the old host needs this input-modality fallback.
    /** @type {Map<string, import("gpui-kit").FocusHandle>} */
    this.clockFocus = new Map();
    this.activityControlFocus = new Map();
    this.activityKeyboardFocus = new RpcActivityKeyboardFocus();
    this.copyPending = new Set();
    this.replies = new Map();
    this.replyPartHeights = new Map();
    // Measured Chat part heights locate a work group inside a virtual message row.
    this.workPartHeights = new Map();
    this.workStickyHeaderHeight = 0;
    this.tools = new ToolDetailsCache();
    this.toolScrolls = new ToolOverflowScrolls(() => ScrollHandle.new());
    this.detailState = new ToolDetailState();
    this.toolImageFocus = new ToolImageFocus(() => this.cx.focus_handle());
    this.images = new Map();
    this.userImages = new Map();
    this.height = 0;
    this.width = 0;
    this.generation = 0;
    this.rowVersions = new WeakMap();
    this.rowSequence = 0;
    this.sessionRevision = 0;
    this.richRevision = 0;
    this.imageRevision = 0;
    this.ready = false;
    this.loadingReturnFocus = cx.focus_handle();
    this.dialog = new RpcDialogView(cx, () => this.wake(), async (id, answer) => {
      this.clearNotice();
      const result = await this.client?.request("dialog", { id, answer });
      if (!result || result.error) throw new Error(result?.error ?? "Pi did not confirm the answer.");
    }, () => this.canFocusDialog(), () => this.composer?.input.focus());
    this.renderReply = createReplyRenderer({ div, h_flex, v_flex, TextView }, { liveBrowser: () => this.browser });
    // The pinned dock below Activity: the host stacks occupants, the terminals occupant reads the store the hub feeds.
    this.terminals = new TerminalStore({
      onChange: () => this.wake(false),
      onResync: () => this.client?.subscribeTerminals(),
    });
    // The ask_user forms of this Pi (ask bridge v1). The form controller keeps what the reader chose, the occupant draws it.
    this.asks = new AskStore({
      onChange: () => { this.askStoreChanged(); },
      onResync: () => this.client?.subscribeAsk(),
    });
    // The full context of a question (read in pages) and the images of an answer (staged in the extension), slice C of the ask form.
    const askCall = (call, fields) => this.client?.ask(call, fields) ?? Promise.resolve(null);
    this.askContexts = new ContextLoader({ call: askCall, wake: () => { this.windowKit.invalidate(); this.wake(false); } });
    this.askImages = new AskImages({
      call: askCall, wake: () => this.wake(false), publish: publishImage, collect: collectImage,
      after: (ms, task) => this.cx.timer.after(ms, task),
    });
    this.askForm = new AskFormController({
      store: this.asks,
      call: askCall,
      wake: () => { this.askAnswer?.sync(); this.syncPanel(); this.wake(false); },
      after: (ms, task) => this.cx.timer.after(ms, task),
      images: this.askImages,
      contexts: this.askContexts,
      selectedFlow: this.activity || this.askPeek ? () => this.askPeekId : undefined,
      writable: () => !this.switching && this.asks.owners.get(this.askForm?.flow()?.flowId)?.owned === true,
      // Only older embedded composers need the in-form editor. Do not fork field state or focus when answer mode is available.
      editorHost: {
        create: ({ text }) => {
          if (this.askAnswer?.available() && !this.askAnswer.inlineAnswer()) return undefined;
          // Keep the panel's Save row in view at a short dock height; longer text scrolls inside the input.
          const state = TextareaState.new({ value: text, placeholder: "Type your answer here", rows: 3 });
          this.cx.timer.after(50, () => {
            if (this.askForm.textarea !== state) return;
            state.focus();
            this.askOccupant.revealEditor();
            this.wake(false);
          });
          return state;
        },
      },
    });
    this.dockHost = new DockHost();
    /** Focus handles of the dock's occupants by key (the ask form's options, so arrow keys can move focus between them). */
    this.dockFocus = new Map();
    // Floating windows (window kit v1): this view is the host that places them; the occupant that owns a kind defines it.
    this.formBox = new FormBox();
    this.windowKit = createWindowKit({
      mod: "stereo-view",
      viewport: () => { const size = window.viewport_size(); return { w: size.width, h: size.height }; },
      form: () => this.formBox.box(),
      notify: () => this.wake(false),
      later: (ms, task) => this.cx.timer.after(ms, task),
    }, this.peek ? undefined : tabWindowMemory);
    defineContextWindow(this.windowKit, {
      flow: () => this.askForm.flow(), loader: this.askContexts, typography: () => this.type, wake: () => this.wake(false),
    });
    // Answers and notes are written in the message composer or, enlarged, in the floating answer window (LPT-2302).
    this.askAnswer = new AskAnswerBridge({
      controller: this.askForm, windows: this.windowKit, wake: () => this.wake(false),
      // While the sheet covers the message box, a note opens straight in a window beside it.
      preferWindow: () => this.windowKit.isOpen("sheet"),
      inlineAnswer: () => this.askPeek || (this.panelAvailable() && this.askOccupant?.size() === "dock"),
      windowOpener: () => this.sheetAnswerOpener(),
      images: answerImagesOf(() => this.askForm.images),
      renderImages: (t, tiles, remove) => this.askOccupant.renderAnswerImages(this.dockContext(this.dockPlacement(), t), tiles, remove),
      complete: prefix => this.composer?.answerComplete?.(prefix) ?? Promise.resolve([]),
    });
    Object.defineProperty(this.askForm, "answerInComposer", { configurable: true, get: () => this.askAnswer.available() && !this.askAnswer.inlineAnswer() });
    // `context` is what the occupant draws with outside the dock: the sheet lives in a window of the kit.
    this.askOccupant = new AskFormOccupant({ controller: this.askForm, context: () => this.dockContext(this.dockPlacement(), theme()) });
    this.askOccupant.inPanel = () => this.panelAvailable();
    if (!this.activity) this.dockHost.register(this.askOccupant);
    // The put-aside queue’s "Resume questions" strip (LPT-2300).
    const resumeStrip = new AskResumeStrip({ controller: this.askForm });
    const resumeVisible = resumeStrip.visible.bind(resumeStrip);
    resumeStrip.visible = () => (!this.panelAvailable() || !this.askForm.flow()) && resumeVisible();
    if (!this.activity) this.dockHost.register(resumeStrip);
    this.dockMeasured = 0;
    this.dockMeasuredChat = 0;
    this.dockWasShown = false;
    this.restoreReloadPicture();
    this.connect();
    if (!this.historyOnly && !this.askPeek) cx.spawn(async next => {
      try {
        const { createRpcComposer, RPC_COMPOSER_SEND_BINDINGS } = await loadRpcComposer();
        if (this.closed) return;
        // Older embedded composers still support chat; they do not expose answer send bindings.
        const sendBindings = Array.isArray(RPC_COMPOSER_SEND_BINDINGS) ? RPC_COMPOSER_SEND_BINDINGS : [];
        next.bind_keys(askEditorSendBindings(sendBindings));
        this.askSendKeys = sendBindings.map(binding => binding.keystroke);
        const sendKey = this.askSendKeys[0];
        this.askSendHint = sendKey ? `${sendKey.charAt(0).toUpperCase()}${sendKey.slice(1)} — Next` : "";
        // The composer's answer mode needs the answer route (an older embedded composer has none: then answers stay in the form).
        const answer = typeof this.askForm.setEditorText === "function" ? await this.askAnswer.install({
          assetRoot: "mods/stereo-view/paste-composer", mode: this.activity ? "gui-v2" : "gui-v1", palette: askPalette,
        }).catch(() => undefined) : undefined;
        if (this.closed) return;
        this.composer = createRpcComposer({
          ...(answer ? { answer } : {}),
          state: () => this.composerState && (this.retryAt || (this.composerClaimPending && !this.composerState.writable))
            ? { ...this.composerState, writable: false, sessionId: undefined, reconnecting: !!this.historyWindow } : this.composerState,
          replyRequired: () => {
            const flow = this.askForm.flow();
            return !!flow && !flow.background;
          },
          writable: () => !this.switching && this.ownsComposer(),
          draftKey: id => `stereo-rpc-draft:${props()?.rpcMachine ?? ""}:${id}`,
          width: MAX_TRANSCRIPT_WIDTH,
          viewportWidth: () => this.bodyWidth(this.activity && !this.composer?.answering?.() ? this.chat : undefined),
          inset: INSET,
          assetRoot: "mods/stereo-view/paste-composer",
          ...(this.activity ? { busySend: true, guiV2: true, secondaryIconColor: rpcActionColor } : {}),
          request: (op, fields) => this.requestComposer(op, fields),
        }, next);
        this.guardComposerSend(this.composer, next);
        // Staging is asynchronous: fence the broker before its request leaves,
        // not only when the next attachment snapshot arrives.
        const stage = this.composer.stage.bind(this.composer);
        this.composer.stage = (...args) => {
          this.reportComposerState(true);
          try { return stage(...args); }
          finally { this.reportComposerState(); }
        };
        this.composer.input.on("change", () => this.reportComposerState());
        this.composer.syncRpcDraft();
        this.composer.syncRpcFollowUpKeys?.(next);
        this.reportComposerState();
      } catch {
        this.composerMissing = true;
      }
      this.advancePendingReturn();
      this.wake();
    });
    cx.spawn(async next => {
      const browser = await import("herdr-browser").catch(() => undefined);
      if (this.closed || typeof browser?.LivePageState !== "function" || typeof browser.LivePage !== "function") return;
      this.browser = browser;
      this.livePages = this.client && new ReplyLivePages(this.client, browser, () => this.wakeRich());
      this.richRevision++;
      next.notify();
    });
    cx.timer.after(TICK_MS, () => this.tick());
  }

  diagnostic(context, error, rowId) {
    const message = String(error?.stack ?? error?.message ?? error);
    try {
      if (!this.client?.stream) throw new Error("Diagnostic relay is unavailable");
      this.client.stream.write(JSON.stringify({ op: "diagnostic", context, message, ...(rowId ? { rowId } : {}) }));
    } catch (relayError) {
      console.error("Stereo diagnostic relay failed", relayError, context, rowId, message);
    }
  }

  guardComposerSend(composer, cx) {
    if (typeof composer.sendRpc !== "function") return;
    const send = composer.sendRpc.bind(composer);
    composer.sendRpc = (...args) => {
      try { return send(...args); }
      catch (error) {
        this.diagnostic("send", error);
        const message = "Send failed. Check the conversation and draft before trying again.";
        if (composer.busySend) composer.rpcSendError = message;
        else composer.error = message;
        cx.notify();
      }
    };
  }
  async requestComposer(op, fields) {
    try {
      this.clearNotice();
      const composer = this.composer;
      const revision = composer?.rpcDraftRevision;
      const session = this.composerState?.sessionId;
      // Submitting our own message always returns to the live tail.
      if (op === "prompt") this.followTail(this.chat);
      const response = await this.client?.request(op, fields);
      if (response?.error) throw new Error(response.error);
      if (!response) throw new Error("Pi did not confirm the action. Check the conversation before trying it again.");
      if (op === "prompt" && typeof fields?.message === "string") {
        const draft = this.reconnectDraft;
        if (draft && draft.session === session && draft.text === fields.message && draft.revision === revision) {
          this.reconnectDraft = undefined;
        }
        if (composer && composer.rpcDraftRevision === revision &&
            (composer.rpcClosed || composer.input.value() === fields.message)) {
          if (!composer.rpcClosed) composer.input.set_value("");
          try {
            const key = `stereo-rpc-draft:${props()?.rpcMachine ?? ""}:${session}`;
            if (session && localStorage.getItem(key) === fields.message) localStorage.removeItem(key);
          } catch { /* The composer reports storage errors separately. */ }
        }
      }
      return response;
    } catch (error) {
      this.diagnostic("send", error);
      throw error; // The composer retains the draft and displays the failure.
    }
  }

  estimateQueuedPreview(row, preview, width) {
    try {
      const height = queuedPreviewHeight(this.composer?.preview(preview.source), width);
      this.previewEstimateErrors?.delete(row.id);
      return height;
    } catch (error) {
      this.previewEstimateErrors ??= new Set();
      if (!this.previewEstimateErrors.has(row.id)) {
        this.previewEstimateErrors.add(row.id);
        this.diagnostic("row-paint", error, row.id);
      }
      return USER_FILE_HEIGHT;
    }
  }
  safeRow(column, row, t) {
    try {
      const painted = this.row(column, row, t);
      this.rowPaintErrors?.delete(row.id);
      return painted;
    } catch (error) {
      this.rowPaintErrors ??= new Map();
      const message = String(error?.stack ?? error?.message ?? error);
      if (this.rowPaintErrors.get(row.id) !== message) {
        this.rowPaintErrors.set(row.id, message);
        this.diagnostic("row-paint", error, row.id);
      }
      return div().w_full().h(column.sizes[column.index.get(row.id)] ?? 0)
        .text_color(t.muted).child("Message could not be displayed.");
    }
  }
  wake(history = true) {
    if (this.closed) return;
    if (history && !this.activity) this.generation++;
    this.cx.notify();
    // What a floating window shows (the sheet) comes from this view's state: redraw the open ones with it.
    this.windowKit.invalidate();
  }

  wakeRich() {
    this.richRevision++;
    this.wake();
  }

  wakeRow(row) {
    if (row) this.rowVersions.set(row, ++this.rowSequence);
    this.wake();
  }

  rowVersion(row) {
    if (!row) return 0;
    let version = this.rowVersions.get(row);
    if (!version) this.rowVersions.set(row, version = ++this.rowSequence);
    return version;
  }

  clearNotice() {
    if (!this.notice) return;
    this.notice = undefined;
    this.wake();
  }

  reportComposerState(staging = false) {
    const composer = this.composer;
    if (!composer || !this.ownsComposer() || !Array.isArray(this.composerState?.staged)) return;
    const empty = composer.input.value() === "" && !composer.sending;
    const attachments = staging || this.composerState.staged.length > 0 || composer.pendingCount() > 0;
    const state = `${empty}:${attachments}`;
    if (this.reportedComposerState === state) return;
    try {
      this.client.stream.write(JSON.stringify({ op: "composer-state", empty, attachments }));
      this.reportedComposerState = state;
    } catch { this.reportedComposerState = undefined; }
  }

  stashReconnectDraft() {
    if (this.composer && !this.reconnectDraft) {
      this.reconnectDraft = { text: this.composer.input.value(), session: this.composerState?.sessionId,
        revision: this.composer.rpcDraftRevision };
    }
  }

  reportConnection(connected) {
    // Older Apps interpret this as an unknown command, so opt in only with the host's capability.
    if (!!this.reportedConnection === connected || checking() || props()?.rpcViewResults !== 3) return;
    this.reportedConnection = connected;
    run("pane.view_result", { outcome: "ready", connected });
  }

  reportMountedConnection() {
    // A previous connection's rows may still be on screen during reconnect.
    this.reportConnection(this.ownsComposer() && this.connectedClient === this.client
      && !this.failure && !!this.composer && !this.composerMissing
      && this.width > 0 && this.height > 0);
  }

  loading() {
    // A relay can publish a non-writable composer before its startup history is ready.
    return !!this.activity && !this.peek && !this.failure && !this.historyWindow;
  }

  loadingTarget() {
    const placement = props() ?? {};
    const pane = panes().find(item => item.pane === placement.pane);
    if (placement.rpcStartupActionOwner === "app") return undefined;
    const terminal = terminals().find(item => item.address === pane?.terminal);
    let route;
    try { route = JSON.parse(terminal?.labels?.["herdr.rpc"] ?? "null"); } catch { return undefined; }
    if (terminal?.state !== "live" || terminal.address !== placement.terminal || route?.owner !== terminal.pid ||
        route?.owner !== placement.rpcOwner || route?.session !== placement.rpcSession || route?.socket !== placement.rpcSocket ||
        typeof route?.session !== "string" || !/^\/tmp\/pi-rpc-preview-[A-Za-z0-9]{6}\/s$/.test(route.socket)) return undefined;
    return { terminal: terminal.address, machine: placement.rpcMachine, owner: route.owner, session: route.session, socket: route.socket };
  }

  openLoadingInTui(target) {
    if (props()?.rpcStartupActionOwner === "app" || this.loadingReturnPending || !target) return;
    if (JSON.stringify(this.loadingTarget()) !== JSON.stringify(target)) {
      this.loadingReturnError = "The Pi pane changed. No switch was sent.";
      this.wake();
      return;
    }
    this.loadingReturnPending = true;
    this.loadingReturnError = undefined;
    this.wake();
    const request = JSON.stringify({ op: "return-tui-if-open", owner: target.owner, session: target.session });
    this.cx.spawn(async () => {
      if (props()?.rpcStartupActionOwner === "app") {
        this.loadingReturnPending = false;
        this.wake();
        return;
      }
      try {
        const result = await exec("node", ["-e", RETURN_TUI_CLIENT, target.socket.slice(0, -1) + "e", request],
          { ...(target.machine ? { on: target.machine } : {}), timeout: 5000 });
        const reply = result.code === 0 ? JSON.parse(result.stdout) : undefined;
        if (reply?.outcome === "busy") {
          this.loadingReturnError = "A switch is already in progress.";
          this.wake();
          return;
        }
        if (reply?.outcome !== "switching") {
          console.warn("Loading return request was not confirmed", { code: result.code });
          throw new Error("Unconfirmed");
        }
        console.info("Loading return request accepted");
      } catch (error) {
        console.warn("Loading return request failed", String(error?.message ?? error));
        // The request may have been accepted; never send it twice on an unknown result.
        this.loadingReturnError = "Pi did not confirm the switch. Check the pane before trying again.";
      }
      this.wake();
    });
  }

  connect() {
    this.retryAt = undefined;
    this.reportedComposerState = undefined;
    // Keep previous rows visible without granting ownership to a stale relay.
    this.composerClaimPending = true;
    this.composerClaimTimerStarted = false;
    this.ready = false;
    this.loadingStartedAt = Date.now();
    this.loadingSecond = -1;
    // Preserve the last read-only picture while reconnecting; ownership still
    // requires a fresh writable snapshot from the current client.
    if (this.composerState) this.composerState = { ...this.composerState, writable: false };
    this.connectedClient = undefined;
    this.reportConnection(false);
    this.connectedHistory = false;
    this.failure = undefined;
    this.refreshFailure = undefined;
    const { rpcSocket: socket, rpcMachine: machine } = props() ?? {};
    try {
      const client = this.client = new RpcPreviewClient(this.spawnStream, this.cx, { socket, machine, writable: !this.historyOnly },
        (rows, busy, failure, composer, dialog, display, history, refreshFailure) => {
          if (this.client !== client) return;
          this.connectedClient = client;
          this.updateRows(rows, busy, failure, composer, dialog, display, history, refreshFailure);
          if (failure) this.reportConnection(false);
        }, note => {
          if (this.client !== client) return;
          this.stashReconnectDraft();
          this.reportConnection(false);
          this.terminals.reset();
          this.asks.reset();
          this.failure = note;
          this.retryAt = Date.now() + RETRY_MS;
          this.advancePendingReturn();
          this.wake();
        }, note => {
          this.notice = note;
          this.wake();
        }, this.activity ? record => this.terminals.receive(record) : undefined, record => this.asks.receive(record));
      // A new relay means a new picture: the hub sends the state and a snapshot when this client subscribes.
      this.terminals.reset();
      this.asks.reset();
      this.askClaimStarted = false;
      this.legacyClaim = undefined;
      this.sessionRevision++;
      this.diagrams = new ReplyDiagrams(this.client, () => this.wakeRich());
      this.livePages?.hide(true);
      this.livePages = this.browser && new ReplyLivePages(this.client, this.browser, () => this.wakeRich());
      this.replies.clear();
      // Cached expanded details are a read-only picture until the new relay
      // can refresh them; clearing here flashes a false fetch failure.
      if (!this.historyWindow) this.tools.clear();
      else for (const slot of this.tools.values()) { slot.key = undefined; slot.pending = false; }
      this.toolScrolls.clear();
      this.toolImageFocus.clear();
      this.images.clear();
      this.userImages.clear();
    } catch (error) {
      this.failure = error.message;
      this.wake();
    }
    // A click during the retry delay has not used a relay yet. Bind it once;
    // a later failure on that relay still settles the click without replaying it.
    const intent = this.pendingReturn;
    if (intent?.awaitingRelay) {
      intent.client = this.client;
      intent.awaitingRelay = false;
      this.advancePendingReturn();
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.peekFit?.close();
    this.pendingReturn = undefined;
    const cache = globalThis.__stereoReloadPictures;
    if (cache && cache.get(this.reloadKey)?.owner === this.reloadOwner) cache.delete(this.reloadKey);
    // The host may have disposed the relay before it calls this hook.
    try { this.client?.close(); }
    finally { this.disposeView(); }
  }

  disposeView() {
    this.dialog.close();
    this.askAnswer.close();
    this.composer?.closeRpc();
    this.askForm.close();
    this.askImages.close();
    this.askContexts.close();
    try {
      const search = this.historySearch;
      this.historySearch = undefined;
      try { search?.bar.dispose(); }
      finally { this.livePages?.hide(true); }
    } finally {
      this.workClock.dispose();
      this.chatZoom.dispose();
      this.replyBlockActions.dispose();
      this.workCopy.dispose();
      this.windowKit.dispose();
    }
    for (const state of this.workWindows.values()) state.dispose();
    for (const state of this.workStrips.values()) state.dispose();
    this.workWindows.clear();
    this.workStrips.clear();
    for (const column of this.columns) column.scroll.release();
    for (const handle of this.clockFocus.values()) handle.release();
    this.clockFocus.clear();
    for (const handle of this.activityControlFocus.values()) handle.release();
    this.activityControlFocus.clear();
    for (const handle of this.workFocus.values()) handle.release();
    this.workFocus.clear();
    for (const handle of this.dockFocus.values()) handle.release();
    this.dockFocus.clear();
    this.splitToggleFocus?.release();
    this.questionsToggleFocus?.release();
    this.startup?.close();
    this.toolScrolls.clear();
    this.toolImageFocus.clear();
  }

  askStoreChanged() {
    if (!this.asks.hubConnected) {
      this.askClaimStarted = false;
      this.legacyClaim = undefined;
      this.askPeekOwnerClaimed = undefined;
      this.askAwaitingSnapshot = this.asks.snapshotRevision ?? 0;
    }
    if (this.askAwaitingSnapshot !== undefined && (this.asks.snapshotRevision ?? 0) > this.askAwaitingSnapshot) this.askAwaitingSnapshot = undefined;
    if (this.asks.ready && this.askClaimEpoch !== this.asks.epoch) {
      this.askClaimStarted = false;
      this.legacyClaim = undefined;
      this.askPeekOwnerClaimed = undefined;
      this.askClaimEpoch = this.asks.epoch;
    }
    for (const flow of this.asks.open()) this.askCards.set(flow.flowId, flow);
    this.askForm?.storeChanged();
    this.askOccupant?.sync();
    this.ensureAskFocus();
    this.askContextChanged();
    this.askAnswer?.sync();
    this.syncPanel();
    if (this.askPeek && this.askAwaitingSnapshot === undefined && this.asks.hubConnected && !this.asks.stale && this.asks.get(this.askPeekId) && !this.askClaimStarted) {
      this.askClaimStarted = true;
      const client = this.client;
      void client?.ask("claim", { flowId: this.askPeekId }).then(result => {
        if (this.closed || this.client !== client) return;
        if (!result || result.error) {
          this.notice = "Could not open this form for answering. Close it and try again.";
          const form = this.askForm.form();
          if (form) form.notice = this.notice;
        }
        this.wake(false);
      });
    }
    const peekOwner = this.asks.owners.get(this.askPeekId);
    if (this.askPeek && this.askClaimStarted && this.askPeekOwnerClaimed === true && peekOwner?.claimed === false &&
        this.askAwaitingSnapshot === undefined && this.asks.hubConnected && !this.asks.stale && this.asks.get(this.askPeekId)) {
      void this.client?.ask("claim", { flowId: this.askPeekId, ifUnclaimed: true });
    }
    this.askPeekOwnerClaimed = peekOwner?.claimed;
    this.claimLegacyAsk();
    if (this.askPeek && this.askAwaitingSnapshot === undefined && this.asks.ready && this.asks.hubConnected && !this.asks.stale &&
        !this.asks.get(this.askPeekId) && !this.askLeaving) {
      this.askLeaving = true;
      const current = { terminal: props()?.terminal, flowId: this.askPeekId };
      const remaining = this.askNavigation().filter(item => item.terminal !== current.terminal || item.flowId !== current.flowId);
      const next = askAfterClose(this.askNavigationSnapshot ?? [], remaining, current) ?? remaining[0];
      if (next) this.openAsk(next);
      else closeOverlay(props()?.overlay);
    }
    this.wake(false);
  }

  claimLegacyAsk() {
    if (this.activity || this.askPeek || !this.asks.ready || !this.asks.hubConnected || this.askAwaitingSnapshot !== undefined || !this.ownsComposer()) return;
    const flow = this.askForm?.flow();
    if (!flow) return;
    const owner = this.asks.owners.get(flow.flowId);
    if (owner?.claimed === false && this.legacyOwnerClaimed === true) this.legacyClaim = undefined;
    this.legacyOwnerClaimed = owner?.claimed;
    if (this.legacyClaim === flow.flowId || owner?.claimed) return;
    this.legacyClaim = flow.flowId;
    void this.client?.ask("claim", { flowId: flow.flowId, ifUnclaimed: true });
  }

  askNavigation() {
    const terminal = props()?.terminal;
    const items = openAskNavigation(terminals(), terminal, shared("project-spaces.waiting-forms"));
    return this.askPeek ? includeCurrentAsk(items, { terminal, flowId: this.askPeekId }, this.asks.get(this.askPeekId)) : items;
  }

  openAsk(item) {
    run("terminal.peek", { terminal: item.terminal, view: "ask", flowId: item.flowId });
  }

  renderAskPeek(t) {
    const terminal = props()?.terminal;
    const current = { terminal, flowId: this.askPeekId };
    const items = this.askNavigation();
    if (items.some(item => item.terminal === terminal && item.flowId === this.askPeekId)) this.askNavigationSnapshot = items;
    const previous = adjacentAsk(items, current, -1), next = adjacentAsk(items, current, 1);
    const source = terminals().find(item => item.address === terminal);
    const name = source?.name || source?.labels?.["herdr.helper-name"] || terminal || "";
    const button = (id, label, text, action, enabled = true) => Button.new(id).h(ACTION_HEIGHT).px(PART_GAP)
      .when(enabled, el => el.tab_stop(true).cursor_pointer().hover(style => style.bg(t.hover)).on_click(action))
      .text_color(enabled ? t.foreground : t.dim).accessibility_label(label).tooltip(label).child(text);
    const bar = h_flex().w_full().h(BAR_HEIGHT).flex_none().items_center().gap(PART_GAP).px(INSET)
      .child(paintRole(div().flex_1().min_w(0).truncate(), this.metaRole()).text_color(t.foreground).child(name))
      .child(button("ask-peek-previous", "Previous form", "‹", () => this.openAsk(previous), !!previous))
      .child(paintRole(div(), this.metaRole()).text_color(t.muted).child(`${Math.max(0, items.findIndex(item => item.terminal === terminal && item.flowId === this.askPeekId) + 1)} / ${items.length}`))
      .child(button("ask-peek-next", "Next form", "›", () => this.openAsk(next), !!next))
      .child(button("ask-peek-chat", "Open chat", "Open chat", () => {
        if (panes().some(pane => pane.terminal === terminal)) run("pane.focus", { terminal });
        else run("terminal.keep", { terminal });
        closeOverlay(props()?.overlay);
      }));
    const root = this.paintBody(v_flex().size_full().min_h(0).bg(t.background).text_color(t.foreground))
      .role("group").accessibility_label("Question peek")
      .when(props()?.peekHeader !== "ask", el => el.child(bar));
    const app = typeof appWindow === "function" ? appWindow() : undefined;
    const sharedValue = app?.ask_peek_shared_width;
    const sharedWidth = typeof sharedValue === "number" && Number.isFinite(sharedValue) && sharedValue > 0 ? sharedValue : undefined;
    const widthCap = app?.ask_peek_max_form_width;
    const widthFit = sharedWidth === undefined && Number.isFinite(widthCap) && widthCap > 0;
    const body = h_flex().flex_1().min_h(0).w_full().justify_center().px(widthFit || sharedWidth !== undefined ? 0 : INSET).py(PART_GAP)
      .on_size_change(size => { this.width = size.width / this.type.zoom; this.height = size.height / this.type.zoom; });
    const flow = this.askForm.flow();
    if (flow) body.child(v_flex().w_full().h_full().min_h(0)
      .when(sharedWidth === undefined && !widthFit, el => el.max_w(OVERLAY_CHAT_MAX_WIDTH))
      .when(widthFit || sharedWidth !== undefined, el => el.items_center())
      .child(this.askOccupant.render("expanded", { ...this.dockContext("peek", t), width: sharedWidth ?? Math.min(this.width, OVERLAY_CHAT_MAX_WIDTH),
        fitHeight: (height, width) => this.peekFit?.measure(height + 2 * PART_GAP, sharedWidth === undefined ? width : undefined),
        peekWidthCap: widthFit ? widthCap : undefined,
        ...(sharedWidth === undefined ? {} : { peekAssignedWidth: sharedWidth }),
        escape: () => { if (this.askForm.form()?.jump) this.askForm.escape(); else closeOverlay(props()?.overlay); } })));
    else body.child(paintRole(div(), this.metaRole()).text_color(t.muted).child(this.notice ?? (this.failure || "Loading questions…")));
    return root.child(body);
  }

  ownsComposer() {
    return !this.closed && !this.historyOnly && !!this.client && !this.client.closed && this.composerState?.writable === true;
  }

  canFocusDialog() {
    if (!this.shown() || this.historyOnly) return false;
    const modal = appWindow()?.modal_overlay;
    return this.peek
      ? this.ownsComposer() && modal === props()?.overlay
      : !modal && focused()?.pane === props()?.pane;
  }

  takeFocus() {
    if (this.peek && !this.canFocusDialog()) return;
    if (this.loading()) {
      if (this.canFocusDialog() && this.loadingTarget() && !this.loadingReturnPending) this.loadingReturnFocus.focus();
      return;
    }
    if (this.dialog.dialog) (this.dialog.field ?? this.dialog.focus).focus();
    else if (!this.toolImageFocus.restore(id => {
      const column = this.activity ?? this.chat;
      return (this.expanded.has(id) && this.visibleRows(column).includes(id)) || this.visibleRows(this.chat).includes(id);
    })) (this.composer?.editInput?.() ?? this.composer?.input)?.focus();
  }

  returnTo(mode, report = () => {}, attempt = undefined) {
    if (this.peek || this.switching || this.pendingReturn) {
      if (attempt) report("refused", this.peek ? "unsupported-peek" : "switching");
      else report("refused");
      return;
    }
    const { rpcOwner: owner, rpcSession: session } = props() ?? {};
    const awaitingRelay = !this.closed && !this.composerMissing && this.retryAt !== undefined;
    const intent = { mode, report, owner, session, client: this.client, awaitingRelay, attempt };
    if (!awaitingRelay && !this.returnIsWarming()) { this.sendReturn(intent); return; }
    this.pendingReturn = intent;
    this.notice = "Waiting for Pi to connect before switching…";
    this.wake();
    this.cx.timer.after(RETURN_WARM_WAIT_MS, () => {
      if (this.pendingReturn !== intent) return;
      this.pendingReturn = undefined;
      this.notice = "Pi is still connecting. Try switching again after it connects.";
      this.wake();
      report("refused", "warming");
    });
  }

  returnIsWarming() {
    return !this.closed && !this.failure && this.client && !this.client.closed && !this.composerMissing
      && (!this.ready || !this.composer);
  }

  advancePendingReturn() {
    const intent = this.pendingReturn;
    if (!intent || intent.awaitingRelay || (intent.client === this.client && this.returnIsWarming())) return;
    this.pendingReturn = undefined;
    this.sendReturn(intent);
  }

  sendReturn({ mode, report, owner, session, client, attempt }) {
    const current = props() ?? {};
    if (current.rpcOwner !== owner || current.rpcSession !== session || this.client !== client) {
      this.notice = "Pi changed while switching. Try again from the current pane.";
      this.wake();
      if (attempt) report("refused", "session-changed"); else report("refused");
      return;
    }
    if (this.closed || this.failure || !client || client.closed || !this.composer || this.composerMissing) {
      this.notice = "Pi is not connected. Reconnect or use the pane’s recovery action.";
      this.wake();
      report("unavailable");
      return;
    }
    const blocker = this.composer.answerable?.() ? "dialog" : this.composer.input.value() ? "draft"
      : this.composer.sending || this.composer.pendingCount() ? "queued" : undefined;
    if (blocker) {
      this.notice = "Finish the current editor action or send or clear the GUI v2 draft before switching.";
      this.wake();
      if (attempt) report("refused", blocker); else report("refused");
      return;
    }
    this.switching = true;
    this.notice = "Returning to Pi…";
    this.wake();
    this.cx.spawn(async () => {
      try {
        const result = await client.request("handoff", { owner, session, mode, draft: false, ...(attempt && { attempt }) });
        if (result?.outcome === "switching") { report("switching"); return; }
        if (attempt && result?.outcome === "refused") {
          const current = props() ?? {};
          const reservation = !this.closed && !client.closed && this.client === client && current.rpcOwner === owner && current.rpcSession === session
            && typeof result.reservation === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(result.reservation)
            ? result.reservation : undefined;
          if (reservation) report("refused", result.code, reservation); else report("refused", result.code);
        } else if (attempt && result?.outcome === "failed") report("failed");
        else if (attempt && !result?.error) report("unknown");
        else report(result?.error && !result.unavailable ? "refused" : "unavailable");
        this.notice = result?.error ?? "Pi did not confirm the switch. Use the pane’s recovery action if the view remains unavailable.";
      } catch {
        report(attempt ? "unknown" : "unavailable");
        this.notice = attempt ? "The switch was not confirmed. Check the pane before retrying." : "Could not reach Pi to switch views.";
      }
      this.switching = false;
      this.wake();
    });
  }

  updateRows(rows, busy, failure, composer, dialog, display, history, refreshFailure) {
    const displayKey = JSON.stringify(display);
    const displayChanged = this.displayKey !== displayKey;
    if (this.display && this.display.openedWorkView !== display?.openedWorkView) {
      for (const state of this.workStates.values()) { state.override = undefined; state.backToStrip = false; }
    }
    this.display = display;
    this.displayKey = displayKey;
    const dialogChanged = this.dialog.update(this.historyOnly ? undefined : dialog);
    if (dialogChanged) this.syncPanel();
    let changed = false;
    const stateChanged = !this.ready || this.busy !== busy || this.failure !== failure || this.refreshFailure !== refreshFailure;
    const composerChanged = JSON.stringify(this.composerState) !== JSON.stringify(composer);
    if (this.composerState?.writable === true && composer?.writable !== true) this.stashReconnectDraft();
    this.composerState = composer;
    if (composer?.writable === true) this.composerClaimPending = false;
    else if (this.composerClaimPending && !this.composerClaimTimerStarted && composer?.sessionId) {
      this.composerClaimTimerStarted = true;
      const client = this.client;
      this.cx.timer.after(2000, () => {
        if (this.closed || this.client !== client) return;
        this.composerClaimPending = false;
        this.wake();
      });
    }
    if (composer?.writable === true && this.composer && this.reconnectDraft) {
      const draft = this.reconnectDraft;
      if (draft.session && draft.session === composer.sessionId && draft.text && !this.composer.input.value()) {
        this.composer.input.set_value(draft.text);
        this.composer.persistRpcDraft();
      }
      this.reconnectDraft = undefined;
    }
    this.startup?.sync(history?.sessionId, composer?.startup, composer?.model, this.splitStorage);
    this.composer?.syncRpcDraft();
    if (composerChanged) this.composer?.syncRpcFollowUpKeys?.(this.cx);
    this.reportComposerState();
    this.claimLegacyAsk();
    if (busy && !this.busy) {
      this.workStartedAt = this.ready ? Date.now() : undefined;
      this.observedWorkStart = this.workStartedAt;
    }
    if (!busy) this.workStartedAt = undefined;
    this.busy = busy;
    this.failure = failure;
    this.refreshFailure = refreshFailure;
    this.ready = true;
    const historyKey = history && JSON.stringify(history);
    if (history) this.connectedHistory = true;
    // A reconnect publishes composer state before its history head. Keep the
    // previous picture until the new head can replace it as one snapshot.
    if ((history || !this.historyWindow) && (this.historyRows !== rows || this.historyKey !== historyKey)) {
      for (const column of this.visibleColumns()) this.syncColumnScroll(column);
      const previousHistory = this.historyWindow;
      if (previousHistory && history && (previousHistory.sessionId !== history.sessionId || previousHistory.branch !== history.branch)) {
        this.tools.clear();
        this.workStates.clear();
        this.workPartHeights.clear();
        for (const state of this.workWindows.values()) state.dispose();
        for (const state of this.workStrips.values()) state.dispose();
        this.workWindows.clear();
        this.workStrips.clear();
        this.observedWorkStart = undefined;
        this.reasoningGlides.clear();
      }
      this.historyRows = rows;
      this.historyWindow = history;
      for (const [id, state] of this.workStates) {
        const saved = `work:${this.savedRowId(id.slice(5))}`;
        if (saved !== id) { this.workStates.delete(id); if (!this.workStates.has(saved)) this.workStates.set(saved, state); }
      }
      this.updateAllHistory(history, rows, previousHistory);
      for (const expanded of [this.expanded, this.closedReasoning]) for (const id of expanded) {
        const prefix = ["communication:", "plannotator-more:"].find(value => id.startsWith(value));
        const saved = prefix ? `${prefix}${this.savedRowId(id.slice(prefix.length))}` : this.savedRowId(id);
        if (saved !== id) { expanded.delete(id); expanded.add(saved); }
      }
      this.historyKey = historyKey;
      this.applyingLiveRows = true;
      try { changed = this.syncHistoryColumns(); }
      finally { this.applyingLiveRows = false; }
      for (const column of this.visibleColumns()) this.observeHistory("ready", column);
      for (const column of this.visibleColumns()) {
        if (column.initialLanding && history && column.rows.length && column.follow && !column.pendingScroll) this.scrollEnd(column);
      }
    }
    if (stateChanged && this.activity) changed = this.syncChatRows() || changed;
    if (composerChanged && this.activity) changed = this.syncChatRows() || changed;
    if (displayChanged) {
      changed = this.syncHistoryColumns() || changed;
      for (const column of this.columns) this.rebuildPositions(column);
    }
    this.advancePendingReturn();
    if (changed || stateChanged || composerChanged || dialogChanged || displayChanged) this.wake(changed || displayChanged);
  }

  updateAllHistory(history, rows, previousHistory) {
    const client = this.client;
    if (!history || !client) {
      this.historyLoader = undefined;
      this.allHistoryRows = rows;
      return;
    }
    let loader = this.historyLoader;
    if (!loader || loader.client !== client || loader.sessionId !== history.sessionId || loader.branch !== history.branch) {
      const holdPicture = !!this.allHistoryRows?.length && previousHistory?.sessionId === history.sessionId &&
        previousHistory?.branch === history.branch;
      loader = new HistoryAll({
        request: query => client.historyPage(query),
        requestFull: query => client.historyFull(query),
        serializeFull: work => client.serializeHistoryFull(work),
        failed: message => { this.historyLoadError = message; this.wake(); },
        wait: ms => new Promise(resolve => this.cx.timer.after(ms, resolve)),
        isCurrent: () => !this.closed && this.client === client && this.historyLoader === loader,
        changed: () => {
          if (this.historyLoader !== loader || loader.holdPicture) return;
          for (const column of this.visibleColumns()) this.syncColumnScroll(column);
          this.allHistoryRows = loader.rows();
          this.applyingHistoryPage = true;
          try { this.syncHistoryColumns(); }
          finally { this.applyingHistoryPage = false; }
          this.wake(true);
        },
      });
      Object.assign(loader, { client, sessionId: history.sessionId, branch: history.branch, holdPicture });
      this.historyLoader = loader;
      this.historyLoadComplete = false;
      this.historyLoadError = undefined;
      const initialRows = loader.updateLive(history, rows);
      if (!holdPicture) this.allHistoryRows = initialRows;
      void loader.start(history).then(() => {
        if (this.historyLoader !== loader || this.client !== client || this.closed) return;
        this.historyLoadComplete = true;
        loader.holdPicture = false;
        this.allHistoryRows = loader.rows();
        this.applyingHistoryPage = true;
        try { this.syncHistoryColumns(); }
        finally { this.applyingHistoryPage = false; }
        this.wake(true);
      }).catch(error => {
        if (this.historyLoader !== loader || this.closed) return;
        this.historyLoadError = error instanceof Error ? error.message : "Could not load saved history.";
        this.wake();
      });
    } else {
      const updated = loader.updateLive(history, rows);
      if (!loader.holdPicture) this.allHistoryRows = updated;
    }
  }

  observeHistory(point, column) {
    const history = this.historyWindow;
    if (!history?.debug) return;
    const rows = column.rows;
    const y = column.scroll.offset().y;
    const at = column.starts.findIndex(top => top > y) - 1;
    const anchorAt = Math.max(0, at);
    const anchor = column.rows[anchorAt];
    const observation = { point, lane: column === this.activity ? "activity" : "chat", generation: history.generation,
      count: rows.length, first: rows[0]?.id, last: rows.at(-1)?.id,
      anchor: anchor?.id, offset: y - (column.starts[anchorAt] ?? 0),
      y, height: column.scroll.viewport_size().height, extent: column.scroll.content_size().height,
      earlier: 0, following: column.follow,
      start: history.start, sourceCount: history.sourceCount, writerGeneration: this.historyWindow?.generation,
      projectedCount: column.historyProjection?.length,
      projectedActivity: column.historyProjection?.filter(row => row.kind === "tool" || row.kind === "reasoning" || row.kind === "delivery").length,
      splitOpen: !!this.activity && this.splitLayout().open };
    const key = JSON.stringify(observation);
    if (column.lastHistoryObservation?.[point] === key) return;
    (column.lastHistoryObservation ??= {})[point] = key;
    this.client?.observeHistory(observation);
  }

  openHistorySearch() {
    if (this.historySearch) { this.historySearch.bar.focus(); return; }
    const model = { hits: [], current: 0, count: 0, pending: false, query: "" };
    const move = direction => {
      if (!model.hits.length) return;
      model.current = (model.current + direction - 1 + model.hits.length) % model.hits.length + 1;
      const hit = model.hits[model.current - 1];
      const column = hit.lane === "activity" && this.activity ? this.activity : this.chat;
      if (column.index.has(hit.id) || column === this.chat && column.rows.some(row => row.mergedParts?.some(part => part.id === hit.id))) {
        model.error = undefined;
        this.landHistoryRow(column, hit.id);
      } else {
        model.error = this.historyLoadComplete ? "This result is unavailable." : "This result is still loading.";
      }
      this.wake();
    };
    model.bar = createSearchBar("rpc-history", {
      query: query => {
        model.query = query;
        model.hits = [];
        model.current = 0;
        model.count = 0;
        model.error = undefined;
        model.pending = !!query.trim();
        this.client?.cancelHistorySearch();
        if (model.pending) this.client?.findHistory(query, "all", packet => {
          if (this.historySearch !== model) return;
          const empty = model.hits.length === 0;
          if (Array.isArray(packet.hits)) model.hits.push(...packet.hits.slice(0, 256 - model.hits.length));
          model.count = packet.count ?? model.count;
          model.pending = !packet.done;
          model.error = packet.error || undefined;
          model.progress = packet.scanned;
          if (empty && model.hits.length) move(1);
          this.wake();
        });
        this.wake();
      },
      next: () => move(1),
      previous: () => move(-1),
      close: next => {
        this.client?.cancelHistorySearch();
        this.historySearch = undefined;
        next.timer.after(0, () => { model.bar.dispose(); this.composer?.input.focus(); this.wake(); });
      },
    });
    this.historySearch = model;
    this.wake();
  }

  syncHistoryColumns() {
    const chat = this.syncChatRows();
    const activity = this.activity ? this.paintHistoryRows(this.activity) : false;
    this.receivedTools = new Map(this.columns.flatMap(column => column.rows.filter(row => row.kind === "tool").map(row => [row.id, row])));
    this.projectedRows = [...new Map(this.columns.flatMap(column => column.historyProjection ?? []).map(row => [row.id, row])).values()];
    if (chat || activity) this.pruneRowFocus();
    return chat || activity;
  }

  syncChatRows() { return this.paintHistoryRows(this.chat); }

  // Older brokers identify the synthetic response-usage row by this reserved id and text.
  usageOnlyRow(row) {
    return row.kind === "reasoning" && (row.usageOnly === true || (row.id.endsWith(".usage") && row.text === "Model usage"));
  }

  workOpen(work) {
    let state = this.workStates.get(work.id);
    if (!state) {
      const observed = Number.isFinite(this.observedWorkStart) && Number.isFinite(work.startedAt) && work.startedAt >= this.observedWorkStart;
      state = { manual: undefined, wasLive: work.state !== "done" || observed, startedAt: work.startedAt };
      this.workStates.set(work.id, state);
    }
    if (work.state !== "done") state.wasLive = true;
    if (state.manual !== undefined) return state.manual;
    return work.state !== "done" && (this.display?.openedWorkView ?? "window") !== "whole";
  }

  workChanged() { this.workRevision++; this.syncVisible(); this.wake(); }

  workWindow(id) {
    let state = this.workWindows.get(id);
    if (!state) {
      state = new WorkWindow(ScrollHandle.new(), () => this.workChanged());
      this.workWindows.set(id, state);
    }
    return state;
  }

  workStrip(id) {
    let state = this.workStrips.get(id);
    if (!state) {
      state = new WorkStripView({ wake: () => this.workChanged(), after: (ms, task) => this.cx.timer.after(ms, task),
        scale: () => this.type.zoom });
      this.workStrips.set(id, state);
    }
    return state;
  }

  async changeWorkView(value) {
    const result = await this.client?.request("set-opened-work-view", { value });
    if (!result || result.error) {
      this.notice = result?.error ?? "Could not save the opened work view. Check the connection and try again.";
      this.wake();
      return;
    }
    for (const state of this.workStates.values()) { state.override = undefined; state.backToStrip = false; }
    this.workChanged();
  }

  workBody(column, work, t, width, fill, ctx, mono, onSelect) {
    const body = v_flex().id(`chat-work-${work.id}-body`).w_full().min_w(0).gap(ACTIVITY_INSIDE_TURN);
    for (const member of work.members) {
      if (member.kind === "reasoning") {
        let slot = this.reasoningGlides.get(member.id);
        if (!slot) {
          slot = { glide: new ReasoningGlide(member.streaming ? "" : member.text), last: undefined };
          this.reasoningGlides.set(member.id, slot);
        }
        slot.glide.setTarget(member.text);
        const now = Date.now();
        const result = slot.glide.advance(slot.last === undefined ? 0 : (now - slot.last) / 1000);
        slot.pending = result.pending;
        slot.last = now;
        const clock = this.visibleClock(member);
        const baseline = typeof globalThis.window?.text_baselines === "function";
        const leading = h_flex().flex_none().when(baseline, el => el.items_baseline()).when(!baseline, el => el.items_center()).gap(CLOCK_TO_FOLD_GAP)
          .child(this.activityClock(clock, t, member, false, fill, column))
          .child(h_flex().size(TOOL_FOLD_MAJOR).flex_none().items_center().justify_center()
            .child(paintRole(div().id(`chat-work-dot-${member.id}`).text_color(t.muted), this.bodyRole(column)).child("·")));
        const reasoning = renderChatReasoning(TextView, { id: member.id, clock: "", text: result.text,
          source: member.text, html: member.thoughtHtml },
          { muted: t.muted, width: this.activityTextWidth(width - WORK_COPY_TEXT_RESERVE, false, column), size: this.bodyRole(column).sizeDip,
            codeSurface: rpcMarkdownCodeSurface(t, fill ?? t.background),
            textRole: view => textTypography(view, { body: this.bodyRole(column) }) });
        const thought = v_flex().id(`chat-work-thought-${member.id}`).flex_1().min_w(0).child(reasoning);
        const row = h_flex().id(`chat-work-reasoning-row-${member.id}`).w_full().min_w(0)
          .when(baseline, el => el.items_baseline()).when(!baseline, el => el.items_start()).gap(this.activityColumnGap())
          .when(!!onSelect, node => node.cursor_pointer().tab_stop(true).role("button")
            .accessibility_label("Open reasoning in work window")
            .on_click((_event, cx) => { cx.stop_propagation(); onSelect(member.id); })
            .on_key_down((event, cx) => {
              if (event.key !== "enter" && event.key !== "space" && event.key !== " ") return;
              cx.stop_propagation(); onSelect(member.id);
            }))
          .child(baseline ? leading : h_flex().h(this.toolHeight()).flex_none().items_center().child(leading)).child(thought);
        const surface = this.headerSurface(member, t, fill);
        const header = div().id(`chat-work-reasoning-header-${member.id}`).w_full().min_w(0).relative().pr(WORK_COPY_TEXT_RESERVE);
        if (surface && surface !== fill) header.child(this.rowActionBand(surface));
        header.child(row).child(div().absolute().right(-NESTED_HOVER_INSET)
          .top((this.toolHeight() - WORK_COPY_CONTROL_HEIGHT) / 2)
          .child(this.workCopy.itemButton(member, { ...t, hover: rpcActionLayers(t, surface ?? fill).hot }, this.chatToolHover === member.id)));
        this.watchTurnPointer(header, member, "header", member.id, false, true);
        body.child(this.watchChatHeaderHover(header, member));
      } else if (member.kind === "tool") {
        body.child(this.toolRow(column, member, t, { width, fill, ctx, mono, activityRow: true, inWork: true, onSelect }));
      } else if (member.kind === "delivery") {
        body.child(this.deliveryRow(column, member, t, fill, undefined, width, true));
      }
    }
    return body;
  }

  paintWork(column, work, t, width, fill, ctx, mono, inBubble, headerOnly = false) {
    const { live, milliseconds, label } = workLinePresentation(work, Date.now());
    const open = this.workOpen(work);
    const state = this.workStates.get(work.id);
    const view = this.display?.openedWorkView ?? "window";
    const effectiveView = state.override ?? (view === "strip" && !live ? "window" : view);
    const role = this.bodyRole(column);
    const innerWidth = Math.max(0, width - 2 * WORK_BODY_INSET);
    let body;
    if (!headerOnly && open && effectiveView === "strip") {
      const strip = this.workStrip(work.id);
      const select = id => {
        state.override = "window"; state.backToStrip = true; state.selected = id;
        this.expanded.add(id); this.workChanged();
      };
      const items = work.members.map(member => ({ id: member.id,
        element: this.workBody(column, { ...work, members: [member] }, t, innerWidth, fill, ctx, mono, select) }));
      body = renderWorkStrip({ div, v_flex }, strip, { id: work.id, items, live,
        lineHeight: role.lineHeightDip, gap: ACTIVITY_INSIDE_TURN,
        topFade: paintTopScrollFade(inBubble ? t.surface ?? t.background : t.raised ?? t.surface),
        activity: work.members.map(member => `${member.id}:${member.text ?? member.hint ?? ""}`).join("\n"),
        onSelect: select });
    } else if (!headerOnly && open) {
      if (effectiveView === "window") {
        const windowState = this.workWindows.get(work.id);
        // Scroll handles are native entities and must be created outside render.
        if (!windowState) return div().w_full();
        windowState.update(work.members.map(member => member.id), live);
        // Ordinary scrolling needs no per-item measurement. Measure only when
        // revealing an item selected in Strip; otherwise render one shared body.
        let content;
        const windowWidth = Math.max(0, innerWidth - APP_SCROLLBAR_GUTTER);
        if (state.selected || windowState.selected) {
          content = v_flex().id(`chat-work-${work.id}-selected-content`).w_full().min_w(0).gap(ACTIVITY_INSIDE_TURN);
          for (const member of work.members) {
            content.child(div().id(`chat-work-${work.id}-selected-${member.id}`).w_full().min_w(0).on_size_change(size => {
              windowState.measure(member.id, size.height / this.type.zoom, ACTIVITY_INSIDE_TURN);
            }).child(this.workBody(column, { ...work, members: [member] }, t, windowWidth, fill, ctx, mono)));
          }
        } else content = this.workBody(column, work, t, windowWidth, fill, ctx, mono);
        if (state.selected) { windowState.select(state.selected); state.selected = undefined; }
        body = renderWorkWindow({ div, Button, Scrollbar }, windowState, { id: work.id, body: content,
          maxHeight: WORK_WINDOW_BODY_MAX_HEIGHT,
          theme: t, role });
      } else body = this.workBody(column, work, t, innerWidth, fill, ctx, mono);
    }
    if (!headerOnly && effectiveView !== "strip" && this.workStrips.has(work.id)) {
      this.workStrips.get(work.id).dispose(); this.workStrips.delete(work.id);
    }
    return renderWorkLine({ id: work.id, label, milliseconds, live, open, hovered: this.workHover === work.id,
      frame: this.workClock.frame(), t, role, metrics: this.workMetrics, inBubble, view, effectiveView,
      backToStrip: state.backToStrip === true, focus: headerOnly ? undefined : this.workFocus.get(work.id),
      headerOnly, stuck: headerOnly,
      onHover: hovered => { this.workHover = hovered ? work.id : undefined; this.workChanged(); },
      onToggle: () => { state.manual = !open; if (open) { state.override = undefined; state.backToStrip = false; } this.workChanged(); },
      onViewChange: value => { void this.changeWorkView(value); },
      onShowWhole: () => { state.override = "whole"; state.backToStrip = false; this.workChanged(); },
      onBackToStrip: () => { state.override = undefined; state.backToStrip = false; this.workChanged(); }, body });
  }

  communicationOpen(part) {
    return part.memberIds.some(id => this.expanded.has(`communication:${id}`));
  }

  senderPane(address) {
    if (!address) return undefined;
    const matches = agents().filter(agent => agent.address === address && agent.pane);
    return matches.length === 1 ? matches[0].pane : undefined;
  }

  reviewEstimate(row, line, width, averageGlyph) {
    const decision = row.delivery.plannotator;
    const paths = decision.targets;
    const count = this.expanded.has(`plannotator-more:${row.id}`) ? paths.length : Math.min(paths.length, REVIEW_FILE_LIMIT);
    const cols = Math.max(12, Math.floor(width / averageGlyph));
    const body = decision.outcome === "Approved" && !decision.comments ? "" : decision.body;
    const bodyLines = body ? body.split("\n").reduce((n, value) => n + Math.max(1, Math.ceil(value.length / cols)), 0) : 0;
    const switchLines = decision.switchedSession ? Math.ceil(decision.switchedSession.length / cols) : 0;
    return line * (2 + count * 2 + (paths.length > count ? 1 : 0) + bodyLines + switchLines) + 4 * PART_GAP;
  }

  reviewBody(column, row, t, fill) {
    const decision = row.delivery.plannotator;
    const code = this.codeRole();
    const meta = this.metaRole(column);
    const probe = `baseline-${column.id}-${row.id}-review`;
    const header = h_flex().w_full().min_w(0).items_center();
    const title = h_flex().min_w(0).flex_1().items_baseline();
    title.child(paintRole(div().id(`${probe}-label`).text_color(t.muted), meta).child("Plannotator · "));
    title.child(paintRole(div().id(`${probe}-decision`).text_color(t.muted), code).child(decision.id));
    const clock = this.visibleClock(row);
    if (clock) title.child(paintRole(div().id(`${probe}-clock`).text_color(t.muted), meta).child(` · ${clock}`));
    header.child(title);
    if (this.display?.showCopyButtons !== false) header.child(this.copyButton(row, t, fill));
    const content = v_flex().w_full().min_w(0).gap(PART_GAP).child(header);
    if (decision.switchedSession) content.child(paintRole(div().text_color(t.muted), meta).child(decision.switchedSession));

    const paths = decision.targets;
    if (paths.length) {
      const target = v_flex().w_full().min_w(0);
      const add = (value, color, indent = 0) => target.child(paintRole(div().min_w(0).pl(indent).text_color(color), code).child(value));
      const addFolder = (label, folder) => target.child(h_flex().min_w(0).items_baseline()
        .child(paintRole(div().id(`${probe}-folder-label`).text_color(t.muted), meta).child(label))
        .child(paintRole(div().id(`${probe}-folder-path`).min_w(0).text_color(t.muted), code).child(folder)));
      if (paths.length === 1) {
        const path = paths[0];
        const cut = path.lastIndexOf("/");
        if (/^https?:\/\//i.test(path)) {
          target.child(paintRole(div().text_color(t.muted), meta).child(/\/(?:pull|merge_requests)\//.test(path) ? "Pull request" : "Web page"));
          const line = h_flex().min_w(0);
          line.child(paintRole(div().text_color(t.muted), code).child(path.slice(0, cut + 1)));
          line.child(paintRole(div().text_color(t.foreground), code).child(path.slice(cut + 1)));
          target.child(line);
        } else {
          addFolder("File in ", path.slice(0, cut + 1));
          add(path.slice(cut + 1), t.foreground, REVIEW_FILE_INDENT);
        }
      } else {
        let base = paths[0].slice(0, paths[0].lastIndexOf("/") + 1);
        while (base && !paths.every(path => path.startsWith(base))) base = base.slice(0, base.slice(0, -1).lastIndexOf("/") + 1);
        addFolder(`${paths.length} files in `, base);
        const showAll = this.expanded.has(`plannotator-more:${row.id}`);
        const groups = new Map();
        for (const path of (showAll ? paths : paths.slice(0, REVIEW_FILE_LIMIT))) {
          const relative = path.slice(base.length), cut = relative.lastIndexOf("/");
          const dir = relative.slice(0, cut + 1);
          if (!groups.has(dir)) groups.set(dir, []);
          groups.get(dir).push(relative.slice(cut + 1));
        }
        for (const [dir, names] of groups) {
          if (dir) add(dir, t.muted);
          for (const name of names) add(name, t.foreground, REVIEW_FILE_INDENT);
        }
        if (!showAll && paths.length > REVIEW_FILE_LIMIT) {
          const id = `rpc-review-more-${row.id}`;
          const button = Button.new(id).cursor_pointer().text_color(t.muted)
            .accessibility_label(`Show ${paths.length - REVIEW_FILE_LIMIT} more files`)
            .on_click((_event, cx) => { cx.stop_propagation(); this.expanded.add(`plannotator-more:${row.id}`); this.workRevision++; this.syncVisible(); this.wake(); })
            .child(paintRole(div().border_b_1().border_dashed().border_color(t.muted), code).child(`+${paths.length - REVIEW_FILE_LIMIT} more`));
          this.keyboardFocus(button, id, el => el.border_2().border_color(t.accent));
          target.child(h_flex().pl(REVIEW_FILE_INDENT).child(button));
        }
      }
      content.child(target);
    }
    const body = decision.outcome === "Approved" && !decision.comments
      ? "" : decision.body;
    if (body) {
      if (paths.length) content.child(div().w_full().h(REVIEW_RULE_HEIGHT).bg(t.border));
      content.child(renderInertMarkdown(TextView, `rpc-review-${row.id}`, body, {
        theme: t, type: this.type, markdownCategory: "reply", inlineCode: true, markdownParent: fill ?? t.background,
      }));
    }
    return content;
  }

  paintCommunication(column, part, t, width, fill, inBubble, opensBubble) {
    const members = new Map(part.members.map(member => [member.id, member]));
    const lookup = {
      getSender: id => { const row = members.get(id); return row?.sender ?? row?.delivery; },
      getState: id => members.get(id)?.delivery,
      getText: id => members.get(id)?.delivery?.body ?? members.get(id)?.text ?? "",
    };
    const open = this.communicationOpen(part);
    const first = part.members[0];
    let body;
    if (open && part.members.length > 1) {
      body = v_flex().w_full().min_w(0).gap(ACTIVITY_INSIDE_TURN);
      for (const member of part.members) body.child(this.deliveryRow(column, member, t, fill, undefined, width));
    } else if (open && first?.delivery?.plannotator) {
      body = this.reviewBody(column, first, t, fill);
    } else if (open && first) {
      const sender = lookup.getSender(first.id);
      const caption = [sender?.name, sender?.address].filter(Boolean).join(" · ") || first.delivery?.caption || first.delivery?.title || "";
      const text = lookup.getText(first.id);
      const header = h_flex().w_full().min_w(0).items_center();
      header.child(paintRole(div().flex_1().min_w(0).truncate().text_color(t.muted), this.bodyRole(column)).child(caption));
      // Only structured sender metadata can identify a target. Legacy envelope text is display-only.
      const address = first.sender?.address;
      if (this.senderPane(address)) {
        const id = `rpc-sender-${first.id}`;
        const button = Button.new(id).flex_none().size(ACTION_HEIGHT).rounded(TOOL_RADIUS).cursor_pointer()
          .accessibility_label("Go to sender terminal")
          .on_click((_event, cx) => { cx.stop_propagation(); const pane = this.senderPane(address); if (pane) run("pane.focus", { pane }); })
          .child(this.actionWell("terminal", t, id, fill, undefined, false, true));
        this.keyboardFocus(button, id, el => el.border_2().border_color(t.accent));
        header.child(this.trackActivityControl(button, id));
      }
      if (this.display?.showCopyButtons !== false) header.child(this.copyButton({ ...first, communicationCopy: text }, t, fill));
      body = v_flex().w_full().min_w(0).gap(PART_GAP).child(header)
        .child(renderInertMarkdown(TextView, `rpc-communication-${first.id}`, text, {
          theme: t, type: this.type, markdownCategory: "reply", inlineCode: true, markdownParent: fill ?? t.background,
        }));
    }
    return renderCommunicationLine({ part, lookup, clock: first ? this.visibleClock(first) : "",
      labelWeight: this.type.weights.label, opensBubble, open, hovered: this.workHover === part.id,
      t, role: this.bodyRole(column), metrics: this.workMetrics, inBubble,
      focus: this.workFocus.get(part.id),
      onHover: hovered => { this.workHover = hovered ? part.id : undefined; this.workRevision++; this.wake(); },
      onToggle: () => {
        const followingTail = column.follow && nearEnd(column.scroll);
        for (const id of part.memberIds) {
          if (open) this.expanded.delete(`communication:${id}`); else this.expanded.add(`communication:${id}`);
        }
        if (followingTail) this.followTail(column);
        this.workRevision++; this.syncVisible(); this.wake();
      },
      body });
  }

  historyLane(column, source) {
    const projected = this.guiHistory?.project(source) ?? source;
    if (this.activity && column === this.chat) {
      const groupedRows = collapseErrorRows(projected);
      const byId = new Map(groupedRows.map(row => [row.id, row]));
      const sequence = chatWorkGroups(groupedRows, { active: !!this.busy, startedAt: this.workStartedAt }, { splitAfterPause: true });
      let previousUser;
      const lane = sequence.map(item => {
        if (item.kind !== "agent") { if (item.kind === "user") previousUser = item; return item; }
        const parts = item.parts.map(part => part.kind === "work" || part.kind === "communication"
          ? { ...part, members: part.memberIds.map(id => byId.get(id)).filter(Boolean) } : part);
        for (const part of parts) if (part.kind === "work") {
          this.workOpen(part);
          const state = this.workStates.get(part.id);
          if (part.state !== "done" && Number.isFinite(part.startedAt)) state.startedAt = part.startedAt;
          if (part.state === "done" && state.wasLive && Number.isFinite(state.startedAt)) {
            state.endedAt ??= part.endedAt >= state.startedAt ? part.endedAt : Date.now();
            part.duration ??= Math.max(0, state.endedAt - state.startedAt);
          }
        }
        const replies = parts.filter(part => part.kind === "assistant");
        const first = parts.flatMap(part => part.members ?? [part])[0] ?? previousUser ?? {};
        return { ...(replies[0] ?? first), id: item.id, kind: "assistant", turn: first.turn ?? previousUser?.turn,
          timestamp: item.startedAt ?? first.timestamp, clock: Number.isFinite(item.startedAt) ? undefined : first.clock,
          chatParts: parts, mergedParts: replies, text: replies.map(part => part.text).join("\n\n"),
          rich: replies.some(part => part.rich), streaming: replies.some(part => part.streaming), placeholder: false };
      });
      return { lane, projected };
    }
    const lane = collapseErrorRows(projected.filter(row => {
      if (this.usageOnlyRow(row) || row.chatOnly) return false;
      if (row.lane === "chat") return column === this.chat;
      if (column === this.activity) return row.kind === "tool" || row.kind === "reasoning" || row.kind === "delivery" || row.kind === "send-receipt";
      return row.kind !== "reasoning" && row.kind !== "delivery" && !row.pendingSend;
    }));
    if (column === this.activity) this.sortActivityTimes(lane);
    return { lane, projected };
  }

  sortActivityTimes(rows) {
    // Keep untimed rows in their original slots and sort known times within each turn.
    for (let start = 0; start < rows.length;) {
      let end = start + 1;
      while (end < rows.length && rows[end].turn === rows[start].turn) end++;
      const timed = [];
      for (let i = start; i < end; i++) {
        const row = rows[i];
        const time = row.kind === "tool" ? row.startedAt : row.timestamp;
        if (Number.isFinite(time)) timed.push({ row, time, index: i });
      }
      const ordered = [...timed].sort((a, b) => a.time - b.time || a.index - b.index);
      timed.forEach((slot, i) => { rows[slot.index] = ordered[i].row; });
      start = end;
    }
  }

  paintHistoryRows(column) {
    const { lane, projected } = this.historyLane(column, this.allHistoryRows ?? this.historyRows);
    column.historyProjection = projected;
    const source = this.historyWindow;
    const startup = column === this.chat && this.startup && this.historyLoadComplete && source?.sessionId === this.startup.sessionId
      ? { id: "rpc-startup-entry", kind: "startup", empty: lane.length === 0 } : null;
    return this.updateColumn(column, [startup, ...lane].filter(Boolean));
  }

  savedRowId(id) {
    if (id?.startsWith("agent:")) return `agent:${this.savedRowId(id.slice(6))}`;
    if (!id?.startsWith("p:")) return id;
    const dot = id.indexOf(".");
    const base = dot < 0 ? id : id.slice(0, dot);
    const saved = this.historyWindow?.aliases?.[base];
    return saved ? saved + (dot < 0 ? "" : id.slice(dot)) : id;
  }

  updateColumn(column, rows) {
    const { rows: previous, index: oldIndex, measured: oldSizes, starts: previousStarts } = column;
    const offset = column.pendingScroll && column.scrollTarget !== undefined
      ? Math.min(column.scrollTarget, Math.max(0, previousStarts.at(-1) - this.viewportHeight(column)))
      : column.scroll.offset().y;
    const preserveVisible = !column.anchor && (!column.follow || this.applyingHistoryPage);
    const at = preserveVisible ? previousStarts.findIndex(top => top > offset) - 1 : -1;
    const visible = previous[at];
    const stable = column.reflowAnchor ?? (visible ? { id: visible.id, within: offset - previousStarts[at] } : undefined);
    rows = reconcilePreviewRows(previous, rows, this.expanded);
    if (rows === previous) return false;
    // Estimate before publishing the new rows. The App can interrupt a layout
    // callback; the previous list must still have one extent for every item.
    const geometry = this.estimateGeometry(column);
    const measured = Float64Array.from(rows, row => {
      const i = oldIndex.get(row.id);
      return previous[i]?.kind === row.kind ? oldSizes[i] : this.estimate(row, column, geometry);
    });
    const index = new Map(rows.map((row, i) => [row.id, i]));
    const sizes = new Float64Array(rows.length);
    const starts = new Float64Array(rows.length + 1);
    // Keep host calls and interrupted measurement away from the visible list.
    this.fillPositions({ rows, measured, sizes, starts }, column === this.activity);
    Object.assign(column, { rows, index, measured, sizes, starts });
    if (column.anchor) column.anchor.id = this.savedRowId(column.anchor.id);
    this.restoreColumnScroll(column);
    const nextAnchor = stable && index.get(this.savedRowId(stable.id));
    if (column.follow && this.applyingLiveRows && !column.reflowAnchor) this.scrollEnd(column);
    else if (column.follow && this.applyingHistoryPage && nextAnchor === undefined) this.scrollEnd(column);
    if (nextAnchor !== undefined && preserveVisible) {
      const target = Math.max(0, starts[nextAnchor] + stable.within);
      if (column.reflowAnchor || Math.abs(target - offset) >= 1) {
        column.reflowAnchor = { id: this.savedRowId(stable.id), within: stable.within };
        this.scrollColumnTo(column, target, "history anchor");
      }
    }
    return true;
  }

  estimateGeometry(column) {
    const body = this.bodyRole(column);
    return {
      width: this.bodyWidth(column), uiSize: body.sizeDip, line: Math.ceil(body.lineHeightDip),
      toolHeight: this.toolHeight(), headerHeight: this.headerHeight(column),
    };
  }

  estimate(row, column, { width, uiSize, line, toolHeight, headerHeight }) {
    if (row.kind === "startup") return 240;
    const averageGlyph = uiSize * AVERAGE_GLYPH_RATIO;
    if (row.kind === "delivery" && row.delivery?.plannotator && this.expanded.has(row.id)) return toolHeight + this.reviewEstimate(row, line, width, averageGlyph);
    if (row.kind === "delivery" || row.kind === "send-receipt" || (row.kind === "tool" && column !== this.activity)) return toolHeight;
    if (row.kind === "reasoning") {
      if (this.usageOnlyRow(row) || !this.activityExpanded(row)) return toolHeight;
      const cols = Math.max(12, Math.floor(width / averageGlyph));
      const wraps = row.text.split("\n").reduce((n, text) => n + Math.max(1, Math.ceil(text.length / cols)), 0);
      return toolHeight + line * wraps;
    }
    if (row.kind === "tool") return toolHeight + (this.visibleUsage(row) ? line : 0);
    if (isErrorRow(row)) {
      const details = this.errorDetails.get(row.id)?.text ?? row.text;
      const lines = this.expanded.has(row.id)
        ? details.split("\n").length + (row.errorOccurrences ? row.errorOccurrences.length + 2 : 0) : 0;
      return 2 * CARD_INSET + this.toolHeight() + lines * line;
    }
    if (row.kind === "extension-notice") return estimateNotice(row, width, averageGlyph, this.noticeLineHeight(),
      !!this.visibleClock(row), this.display?.showCopyButtons === false ? 0 : ACTION_HEIGHT);
    const workExtra = row.chatParts?.reduce((sum, part) => sum + (part.kind === "work" ? line + PART_GAP +
      (this.workOpen(part) ? part.members.reduce((height, member) => height + (member.kind === "reasoning" ? line * Math.max(1, Math.ceil(member.text.length / Math.max(12, width / averageGlyph))) : toolHeight + (member.delivery?.plannotator && this.expanded.has(member.id) ? this.reviewEstimate(member, line, width, averageGlyph) : 0)), 12) : 0)
      : part.kind === "communication" ? line + PART_GAP + (this.communicationOpen(part)
        ? part.members.reduce((height, member) => height + (part.members.length > 1 ? toolHeight : line) +
          ((part.members.length === 1 || this.expanded.has(member.id)) ? (member.delivery?.plannotator ? this.reviewEstimate(member, line, width, averageGlyph) : line * Math.max(1, Math.ceil((member.delivery?.body ?? member.text ?? "").length / Math.max(12, width / averageGlyph)))) : 0), 12) : 0)
      : 0), 0) ?? 0;
    const lines = this.messageText(row).split("\n");
    // Code units suffice for an estimate; only visible rows need exact native
    // measurements. Expanding every historical line into code points is costly.
    const bubble = row.kind === "user" ? Math.min(width * BUBBLE_MAX_FRACTION,
      Math.max(BUBBLE_MIN_WIDTH, lines.reduce((n, text) => Math.max(n, text.length), 0) * averageGlyph + 2 * CARD_INSET)) : width;
    const cols = Math.max(12, Math.floor(bubble / averageGlyph));
    const wraps = lines.reduce((n, text) => n + Math.max(1, Math.ceil(text.length / cols)), 0);
    const header = this.messageHeaderHeight(row, headerHeight);
    const actions = row.kind === "notice" || row.pendingSend ? 0 : ACTION_HEIGHT + PART_GAP;
    const receipt = row.pendingSend || (this.activity && row.sendReceipt) ? line + PART_GAP : 0;
    const imageCount = row.kind === "user" ? Math.max(0, row.imageCount || 0) : 0;
    const previews = row.kind === "user" ? row.queuedPreviews || [] : [];
    const previewHeight = previews.reduce((height, preview) => height +
      this.estimateQueuedPreview(row, preview, width) + USER_IMAGE_GAP, 0);
    const fileCount = row.kind === "user" ? row.fileAttachments?.length || 0 : 0;
    return workExtra + line * (row.text || !(imageCount + previews.length + fileCount) ? wraps : 0) + header + actions + receipt +
      (row.kind === "user" ? 2 * CARD_INSET + imageCount * (USER_IMAGE_HEIGHT + USER_IMAGE_GAP) + previewHeight +
        fileCount * (USER_FILE_HEIGHT + USER_IMAGE_GAP) : this.activity && row.kind === "assistant" ? 2 * CARD_INSET : 0);
  }

  chatColumnWidth(column) {
    const split = this.activity && column === this.chat ? this.splitLayout() : null;
    const width = split ? split.chatWidth - (split.canOpen ? TOGGLE_LANE_WIDTH : 0) : column?.width || this.width;
    if (width <= 0) return MAX_TRANSCRIPT_WIDTH;
    const available = Math.max(1, width - 2 * (this.activity ? CHAT_SIDE_INSET : INSET));
    return Math.min(available, Math.max(CHAT_COLUMN_MIN_WIDTH, available * CHAT_COLUMN_FRACTION));
  }

  bodyWidth(column) {
    if (column && column === this.activity) {
      // The divider and Activity use the same extent; a cached native column
      // measurement can still describe the previous width during a drag.
      const current = this.splitLayout().activityWidth;
      return Math.max(1, current - 2 * this.activityGap() -
        this.turnInset() - ACTIVITY_SCROLL_GUTTER - 2 * BLOCK_INSET);
    }
    return Math.max(1, this.chatColumnWidth(column) - (this.activity ? 2 * BLOCK_INSET : 0));
  }

  bubbleWidth(row, width) {
    const longest = this.messageText(row).split("\n").reduce((n, line) => Math.max(n, [...line].length), 0);
    return Math.min(width * BUBBLE_MAX_FRACTION,
      Math.max(BUBBLE_MIN_WIDTH, longest * this.bodyRole(this.chat).sizeDip * AVERAGE_GLYPH_RATIO + 2 * CARD_INSET));
  }

  activityGap() {
    const requested = this.display?.activitySideGap ?? DEFAULT_ACTIVITY_GAP;
    return Math.max(ACTIVITY_DIVIDER_GAP, fitActivityGap(requested, this.splitLayout().activityWidth,
      MIN_ACTIVITY_HEADER_BODY + this.turnInset() + ACTIVITY_SCROLL_GUTTER + 2 * BLOCK_INSET));
  }

  turnInset() {
    return rpcTurnStripeGeometry(this.turnStripeWidth(), true).contentLeft;
  }

  turnStripeWidth() {
    return this.activity && this.display?.turns && this.display?.guiTurnStripe ? rpcTurnStripeWidth(this.display.turnStripe, this.display.turnStripeWidth) : 0;
  }

  turnGap(_column, _index) { return 0; }

  turnBlockPadding(column, index) {
    const { rows } = column;
    const turn = rows[index]?.turn;
    if (!this.activity || !this.display?.turns || !turn) return { top: 0, bottom: 0 };
    return {
      top: index === 0 ? TURN_BLOCK_PAD : 0,
      bottom: index === rows.length - 1 ? TURN_BLOCK_PAD : 0,
    };
  }

  turnColors(row, t) {
    if (!this.activity || !this.display || !row.turn) return {};
    return rpcTurnColors(row.turn, t, this.display, this.goToFlash?.turn === row.turn);
  }

  rowGap(column, index, activity = column === this.activity) {
    const row = column.rows[index];
    const next = column.rows[index + 1];
    if (!next) {
      if (this.activity && !activity && this.floatingComposer) {
        return Math.max(0, COMPOSER_FADE_HEIGHT - this.turnBlockPadding(column, index).bottom);
      }
      return this.activity
        ? Math.max(0, Math.ceil(this.bodyRole(this.chat).lineHeightDip) - this.turnBlockPadding(column, index).bottom
          - (activity ? ACTIVITY_TAIL_INK_CLEARANCE : CHAT_TAIL_INK_CLEARANCE))
        : TAIL_SPACE;
    }
    if (this.turnGap(column, index + 1)) return 0;
    if (this.activity) {
      if (!activity) return CHAT_INSIDE_TURN;
      return ACTIVITY_INSIDE_TURN;
    }
    if (row.kind === "tool" && next.kind === "tool") return 0;
    return row.kind === "tool" || next.kind === "tool" ? PART_GAP : GAP;
  }

  fillPositions(column, activity) {
    const { measured, sizes, starts } = column;
    for (let i = 0; i < sizes.length; i++) {
      const { top, bottom } = this.turnBlockPadding(column, i);
      sizes[i] = measured[i] + top + bottom + this.rowGap(column, i, activity) + this.turnGap(column, i) + (i === 0 ? GAP : 0);
      starts[i + 1] = starts[i] + sizes[i];
    }
  }

  rebuildPositions(column) {
    if (column.starts.length !== column.sizes.length + 1) column.starts = new Float64Array(column.sizes.length + 1);
    this.fillPositions(column, column === this.activity);
    this.restoreColumnScroll(column);
  }

  restoreColumnScroll(column) {
    const { starts } = column;
    const anchor = column.anchor;
    if (anchor) {
      const index = column.index.get(anchor.id);
      if (index === undefined) {
        column.anchor = undefined;
      } else {
        const { top } = this.turnBlockPadding(column, index);
        const headerOffset = top + this.turnGap(column, index) + (index === 0 ? GAP : 0);
        const { offset } = rpcJumpLayout({
          start: starts[index], headerOffset, topInset: Math.ceil(this.bodyRole(column).lineHeightDip),
          extent: starts.at(-1), viewport: this.viewportHeight(column),
        });
        if (anchor.offset !== offset) {
          anchor.offset = offset;
          this.scrollColumnTo(column, offset, "jump anchor");
        }
      }
    }
  }

  setColumnFollow(column, follow) {
    if (column.follow === follow) return;
    column.follow = follow;
    this.logScroll(column, follow ? "follow-on" : "follow-off", 0);
  }

  logScroll(column, reason, delta, target = column.scroll.offset().y) {
    try {
      this.client?.stream.write(JSON.stringify({ op: "scroll-diagnostic", lane: column === this.activity ? "activity" : "chat",
        delta: Math.round(delta), reason, follow: column.follow, before: Math.round(column.scroll.content_size().height),
        after: Math.round(column.starts.at(-1)), target: Math.round(target) }));
    } catch { /* Diagnostics must not interrupt scrolling. */ }
  }

  scrollColumnTo(column, offset, reason = "adjust") {
    const current = column.scroll.offset().y;
    const extent = column.scroll.content_size().height;
    const maximum = Math.max(0, extent - column.scroll.viewport_size().height);
    const delta = Math.max(0, Math.min(offset, maximum)) - current;
    if (Math.abs(delta) >= 1) {
      const time = new Date().toLocaleTimeString();
      (column.scrollLog ??= []).push(`${time} ${delta > 0 ? "+" : ""}${Math.round(delta)} ${reason}`);
      if (column.scrollLog.length > 10) column.scrollLog.shift();
    }
    this.logScroll(column, reason, delta, offset);
    column.scrollRequestExtent = extent;
    column.scrollWaitForExtent = reason === "history anchor" && Math.abs(column.starts.at(-1) - extent) >= 1;
    column.scrollTarget = offset;
    column.scrollReason = reason;
    column.pendingScroll = true;
    column.scroll.scroll_to_offset(offset);
  }

  followTail(column) {
    column.reflowAnchor = undefined;
    column.wheelIntent = false;
    column.toolReveal = undefined;
    this.setColumnFollow(column, true);
    this.syncHistoryColumns();
    this.scrollEnd(column);
  }
  scrollEnd(column) {
    column.anchor = undefined;
    this.scrollColumnTo(column, column.starts.at(-1), "follow-end");
  }

  // Preserve measurements delivered before the first usable parent width; only
  // the remaining estimates need replacing when that width becomes known.
  reestimateInitialWidth() {
    for (const column of this.visibleColumns()) {
      const geometry = this.estimateGeometry(column);
      column.measured = Float64Array.from(column.rows, (row, index) =>
        column.initialPaintedRows?.has(row) ? column.measured[index] : this.estimate(row, column, geometry));
      column.initialPaintedRows = undefined;
      this.rebuildPositions(column);
    }
  }

  measure(column, row, height, revision = this.type.revision) {
    if (revision !== this.type.revision) return;
    const { rows, measured, index: indices, starts, scroll } = column;
    const index = indices.get(row.id);
    if (rows[index] !== row) return;
    const size = Math.ceil(height);
    if (size <= 0) return;
    if (!this.initialWidthEstablished) (column.initialPaintedRows ??= new WeakSet()).add(row);
    if (measured[index] === size) return;
    const offset = column.pendingScroll && column.scrollTarget !== undefined ? column.scrollTarget : scroll.offset().y;
    const shift = starts[index + 1] <= offset ? size - measured[index] : 0;
    // A native TextView may report its empty first layout before shaping the
    // expanded document. Restore the anchor only when the row actually grows.
    const reveal = column.toolReveal?.id === row.id && size > column.toolReveal.before
      ? column.toolReveal : undefined;
    measured[index] = size;
    this.rebuildPositions(column);
    if (reveal) {
      column.toolReveal = undefined;
      const gesture = column.scrollGesture;
      this.cx.timer.after(0, () => {
        const index = column.index.get(row.id);
        if (gesture !== column.scrollGesture || revision !== this.type.revision || column.rows[index] !== row) return;
        this.setColumnFollow(column, false);
        this.scrollColumnTo(column, Math.max(0, column.starts[index] + reveal.at));
        this.wake();
      });
    } else if (shift && (!column.follow || column.reflowAnchor) && !column.anchor) this.scrollColumnTo(column, offset + shift, "re-measure");
    if (!reveal && column.follow && !column.reflowAnchor && !column.anchor && this.viewportHeight(column) > 0) this.scrollEnd(column);
    this.wake();
  }

  userScrolledColumn(column, offset) {
    scrollbarGesture(this, column);
    column.scroll.cancel_pending_scroll();
    column.pendingScroll = false;
    column.scrollTarget = undefined;
    column.reloadOffset = undefined;
    column.anchor = undefined;
    column.reflowAnchor = undefined;
    column.toolReveal = undefined;
    column.wheelIntent = false;
    column.scrollGesture = (column.scrollGesture ?? 0) + 1;
    const height = column.scroll.viewport_size().height;
    const extent = column.scroll.content_size().height;
    column.scrollSample = { offset: offset.y, height, extent };
    this.setColumnFollow(column, offset.y >= Math.max(0, extent - height));
    this.syncColumnScroll(column);
    this.wake();
  }

  syncColumnScroll(column) {
    if (this.closed || !column.rows.length || column.scroll.viewport_size().height <= 0) return;
    const offset = column.scroll.offset().y;
    const sample = { offset, height: column.scroll.viewport_size().height, extent: column.scroll.content_size().height };
    const previous = column.scrollSample;
    if (!column.follow && column.pendingScroll && previous &&
        previous.extent === sample.extent && previous.height === sample.height &&
        offset < previous.offset && (column.scrollTarget ?? offset) >= previous.offset) {
      column.pendingScroll = false;
      column.scrollTarget = undefined;
      column.reflowAnchor = undefined;
    }
    const target = Math.max(0, Math.min(column.scrollTarget ?? offset, sample.extent - sample.height));
    const extentReady = !column.scrollWaitForExtent || Math.abs(sample.extent - column.scrollRequestExtent) >= 1;
    const settling = column.pendingScroll && extentReady && Math.abs(offset - target) < 1;
    const mayBeGesture = column.wheelIntent || !column.pendingScroll;
    let direction = mayBeGesture ? historyScrollDirection(previous, sample, settling) : null;
    // A follow request only moves toward the end. Allow for the native list
    // clamping its offset when the scrollable range shrinks, but not for a
    // reader moving away while a follow request or content growth is pending.
    if (column.follow && previous && (!column.pendingScroll || column.scrollReason === "follow-end")) {
      const oldEnd = Math.max(0, previous.extent - previous.height);
      const newEnd = Math.max(0, sample.extent - sample.height);
      const clamp = Math.max(0, oldEnd - newEnd);
      // During a live re-measure the native extent can trail the JS layout by
      // a pixel snap. A clamp then lands on the new end within a fraction of a
      // pixel, which must not read as a reader moving earlier.
      const layoutChanged = previous.extent !== sample.extent || previous.height !== sample.height;
      const slop = layoutChanged ? END_SLOP : 0;
      if (offset < previous.offset - clamp - slop && offset < newEnd - slop) direction = "earlier";
    }
    if (direction) column.wheelIntent = false;
    const debugChanged = !column.scrollSample || Math.round(column.scrollSample.offset) !== Math.round(offset) ||
      Math.round(column.scrollSample.height) !== Math.round(sample.height);
    column.scrollSample = sample;
    if (this.activity && debugChanged) this.wake();
    // A real wheel or thumb movement can arrive before the previous scroll
    // request settles; don't consume that movement as part of the old request.
    if (direction) {
      column.pendingScroll = false;
      column.scrollTarget = undefined;
      column.reflowAnchor = undefined;
      column.toolReveal = undefined;
      column.scrollGesture = (column.scrollGesture ?? 0) + 1;
    }
    // A wheel packet consumed by an inner viewport never reaches this
    // list. Retire the hover only when the list itself actually moves.
    if (this.activity && column.hoverOffset !== undefined && column.hoverOffset !== offset) this.clearTurnHover();
    column.hoverOffset = offset;
    if (column.anchor && !column.pendingScroll &&
      Math.abs(offset - column.anchor.offset) > END_SLOP) column.anchor = undefined;
    const atEnd = nearEnd(column.scroll);
    if (column.initialLanding && this.historyWindow && atEnd && !column.pendingScroll) {
      column.initialLanding = false;
      this.wake();
    }
    const pastTop = offset > 0;
    if (this.activity && (column.atEnd !== atEnd || column.pastTop !== pastTop)) {
      column.atEnd = atEnd;
      column.pastTop = pastTop;
      this.wake();
    }
    const wasPending = column.pendingScroll;
    if (wasPending && settling) {
      column.pendingScroll = false;
      column.scrollTarget = undefined;
      column.reflowAnchor = undefined;
    }
    if (direction === "earlier") {
      // Moving away from the tail is intent even within the end tolerance.
      // A page or measurement reflow must not switch following back on.
      this.setColumnFollow(column, false);
    } else if (offset >= Math.max(0, sample.extent - sample.height) && (direction === "newer" || column.anchor)) {
      column.anchor = undefined;
      this.setColumnFollow(column, true);
    }
  }

  afterHistoryLayout(column) {
    // The native list also lays out on a scrollbar drag with no mod render.
    // Read the resolved position outside layout rather than relying solely
    // on the global pane visibility snapshot.
    this.cx.timer.after(0, () => {
      this.observeHistory("paint", column);
      if (column.reloadOffset !== undefined && column.scroll.viewport_size().height > 0) {
        const offset = column.reloadOffset;
        column.reloadOffset = undefined;
        if (column.follow) this.scrollEnd(column);
        else this.scrollColumnTo(column, offset, "reload picture");
      }
      try {
        this.observeHistory("scroll-start", column);
        // Capture a pending follow request before syncColumnScroll settles and clears it.
        const followRequestExtent = column.pendingScroll && column.scrollReason === "follow-end"
          ? column.scrollRequestExtent : undefined;
        this.syncColumnScroll(column);
        const sample = column.scrollSample;
        if (sample && (sample.extent !== column.followExtent || sample.height !== column.followHeight)) {
          column.followExtent = sample.extent;
          column.followHeight = sample.height;
          const pendingAtExtent = followRequestExtent !== undefined && followRequestExtent === sample.extent;
          const extent = Math.max(sample.extent, column.starts.at(-1) ?? 0);
          if (column.follow && !column.reflowAnchor && !pendingAtExtent &&
              sample.offset < Math.max(0, extent - sample.height)) {
            this.scrollColumnTo(column, extent, "follow-end");
            this.wake();
          }
        }
        this.observeHistory("scroll-finish", column);
      } catch (error) {
        this.observeHistory("scroll-failed", column);
        throw error;
      }
    });
  }

  tick() {
    if (this.closed) return;
    if (this.shown()) {
      if (this.loading()) {
        const second = Math.floor((Date.now() - this.loadingStartedAt) / 1000);
        if (second !== this.loadingSecond) { this.loadingSecond = second; this.wake(); }
      }
      // The visible work clock is stopped below when the window is hidden.
      if (this.retryAt && Date.now() >= this.retryAt) this.connect();
      this.composer?.tickUi(this.cx);
      this.reportComposerState();
      this.askAnswer?.sync();
      this.syncDock();
      for (const column of this.visibleColumns()) this.syncColumnScroll(column);
      if (this.activity && this.splitLayout().open && this.showActivityLabels(this.activity) !== this.activityLabels) this.wake();
      this.syncVisible();
    } else {
      this.workClock.setActive(false);
      for (const glide of this.reasoningGlides.values()) glide.last = undefined;
      if (this.livePages?.hide()) this.wakeRich();
    }
    this.cx.timer.after(TICK_MS, () => this.tick());
  }

  /** Height of the dock below Activity, in logical pixels; 0 when it is not shown or sits above the composer. */
  dockHeight() {
    return this.activity && this.dockPlacement() === "activity" && this.dockHost.shown ? this.dockMeasured : 0;
  }

  /** Where the dock is drawn: below Activity while Activity is open, above the composer in Chat otherwise. */
  dockPlacement() { return this.splitLayout().open ? "activity" : "chat"; }

  /** The visible height of one history list. The dock takes its share from Activity only. */
  viewportHeight(column) {
    return column === this.activity ? Math.max(0, this.height - this.dockHeight())
      : this.floatingComposer && !this.splitFooterHeight ? 0
        : Math.max(0, this.height - (this.splitFooterHeight ?? 0) - (this.floatingComposer ? HISTORY_COMPOSER_GAP : 0));
  }

  /** Keep the dock's measurements in sync when it appears or disappears. */
  syncDock() {
    this.askOccupant?.syncBodyScroll();
    if (!this.activity) return;
    const shown = this.dockHost.shown;
    if (shown !== this.dockWasShown) {
      this.dockWasShown = shown;
      if (!shown) this.dockMeasured = this.dockMeasuredChat = 0;
      this.wake();
      return;
    }
  }

  dockViewportHeight() {
    const size = window.viewport_size?.();
    return size?.height > 0 ? size.height / (this.type.zoom) : undefined;
  }

  /** The pane is already above the composer. For Chat, add back the dock's own height before budgeting the stack. */
  dockMaxHeight(placement) {
    const pane = placement === "chat" ? this.height + this.dockMeasuredChat : this.height;
    const half = Math.floor(pane * DOCK_MAX_SHARE);
    if (!this.dockHost.exclusiveShown) return half;
    // While the composer holds an answer, F lets history give up room before shrinking the question.
    const viewport = this.dockViewportHeight();
    const naturalKeep = viewport === undefined ? ASK_FEED_MAX
      : Math.max(ASK_FEED_MIN, Math.min(ASK_FEED_MAX, viewport * ASK_FEED_SHARE - ASK_FEED_INSET));
    const keep = this.composer?.answering?.() ? 0 : this.dockHost.exclusiveKeep(naturalKeep);
    return Math.max(half, Math.floor(pane - keep));
  }

  /**
   * Focus handles for the ask form's controls, created when a flow arrives: a handle may only be made outside a render (in an
   * event handler), and the form needs them so Tab, the arrow keys and a native probe can see which control has focus.
   */
  ensureAskFocus() {
    if (typeof this.cx?.focus_handle !== "function") return;
    const flow = this.askForm?.flow();
    const queueKeys = flow || this.askForm?.queue.resumable() ? QUEUE_FOCUS_KEYS : [];
    const questions = flow?.questions ?? [];
    const formKeys = flow ? [
      ...askFocusKeys(flow),
      // Window sizes (slice W): the controls that change them, the handle, and the page layout's own controls.
      "rpc-ask-sheet", "rpc-ask-max", "rpc-ask-restore", "rpc-ask-handle", "rpc-ask-back", "rpc-ask-fold",
      ...questions.flatMap((question, qi) => [
        `rpc-ask-q${qi}-note`, `rpc-ask-q${qi}-type`, `rpc-ask-q${qi}-own-edit`, `rpc-ask-q${qi}-context-open`,
        ...Array.from({ length: question.options.length + 1 }, (_, oi) => `rpc-ask-q${qi}-option-${oi}`),
        ...question.options.map((_, oi) => `rpc-ask-q${qi}-option-note-${oi}`),
      ]),
      ...Array.from({ length: questions.length + 1 }, (_, index) => `rpc-ask-outline-${index}`),
    ] : [];
    const keys = new Set([...queueKeys, ...formKeys]);
    for (const [key, handle] of this.dockFocus) {
      if (key.startsWith(REVIEW_IMAGE_KEY) && !keys.has(key)) { handle.release(); this.dockFocus.delete(key); }
    }
    for (const key of keys) if (!this.dockFocus.has(key)) this.dockFocus.set(key, this.cx.focus_handle());
  }

  /** The ask store changed: close a context window whose question is gone, and read a failed context again once Pi is back. */
  askContextChanged() {
    closeContextIfGone(this.windowKit);
    const flow = this.askForm?.flow();
    if (!flow || this.askForm.stale) return;
    for (const question of flow.questions) {
      if (contextShown(this.windowKit, flow.flowId, question.id) && this.askContexts.entry(flow, question).state === "error") this.askContexts.retry(flow, question);
    }
  }

  sheetAnswerOpener() {
    const flow = this.askForm.flow();
    const editor = this.askForm.form()?.editor;
    if (!flow || !editor) return undefined;
    const index = flow.questions.findIndex(question => question.id === editor.questionId);
    return this.dockFocus.get(openerId(editor, flow.questions[index], index));
  }

  dockContext(placement, t) {
    return {
      // `width` is the width of the column the dock sits in (the Activity column, or the whole pane above the composer).
      t, typography: this.type, placement, width: placement === "activity" || placement === "panel" ? this.splitLayout().activityWidth || this.width : this.width,
      foldPanel: () => this.foldPanel(),
      wake: () => this.wake(false),
      // The floating-window kit (window kit v1) and the tracker an occupant reports its rectangle to (windows open beside it).
      windows: this.windowKit, formBox: this.formBox,
      // The pane the dock sits in (the form's handle and its limits), and the room of a form drawn over the whole pane.
      paneHeight: placement === "chat" ? this.height + this.dockMeasuredChat : this.height,
      overlayHeight: Math.max(0, (placement === "chat" ? this.height + this.dockMeasuredChat : this.height) - OVERLAY_VERTICAL),
      answers: this.askAnswer,
      sendHint: this.askSendHint ?? "",
      sendKeys: this.askSendKeys ?? [],
      viewportHeight: this.dockViewportHeight(),
      paintOverflowFade, paintTopScrollFade,
      // The focus handle of a key (see ensureAskFocus); undefined until it exists.
      focusHandle: key => this.dockFocus.get(key),
      // The full-size view of an answer image (slice C): the tool image dialog, over the dock. `tile` is a ready one from FormImages.
      openImage: (tile, title) => {
        if (!tile?.path || !(tile.width > 0 && tile.height > 0)) return undefined;
        return openAskImage({ w: tile.width, h: tile.height }, tile.path, title);
      },
      // A mod icon by file name, tinted like the action icons.
      icon: (name, color) => this.actionIcon(name, color),
      maxHeight: this.height > 0 ? this.dockMaxHeight(placement) : undefined,
      // The same fold glyphs as the Activity rows, so the dock header reads like a row.
      fold: (open, color) => rpcFold({ h_flex, svg }, open, color),
    };
  }

  /** The dock for one placement, wrapped so its measured height can shrink Activity; null when nothing is shown. */
  renderDock(placement, t) {
    const stack = this.dockHost.render(this.dockContext(placement, t));
    if (!stack) return null;
    return div().id(`rpc-dock-${placement}`).flex_none().w_full().min_w(0).on_size_change(size => {
      const height = size.height / (this.type.zoom);
      if (placement !== "activity") {
        // Above the composer the dock takes its height from the area; only the stack's room budget needs to know it.
        this.dockMeasuredChat = height;
        return;
      }
      if (this.dockMeasured === height) return;
      this.dockMeasured = height;
      const column = this.activity;
      if (column.anchor) this.rebuildPositions(column);
      this.wake();
    }).child(stack);
  }

  visibleRows(column) {
    const { scroll, starts, index } = column;
    const offset = scroll.offset().y;
    const first = Math.max(0, starts.findIndex(top => top > Math.max(0, offset - this.height)) - 1);
    const limit = offset + 2 * this.height;
    return { offset, first, limit, includes: id => {
      const i = index.get(id);
      return i !== undefined && i >= first && starts[i] < limit;
    } };
  }

  syncVisible() {
    if (!this.client || this.client.closed || !this.shown() || this.height <= 0) return;
    const chat = this.visibleRows(this.chat);
    const activity = this.activity ? (this.splitLayout().open ? this.visibleRows(this.activity)
      : { first: 0, limit: 0, includes: () => false }) : chat;
    const toolVisible = id => activity.includes(id) || chat.includes(id) || inlineTools.has(id);
    const jobs = [];
    const visibleReplies = new Set();
    const clockIds = new Set();
    const controlIds = new Set();
    const inlineTools = new Set();
    const activeReasoning = new Set();
    const workIds = new Set();
    let animateWork = false;
    for (const column of this.visibleColumns()) {
      const { first, limit } = column === this.chat ? chat : activity;
      for (let i = first; i < column.rows.length && column.starts[i] < limit; i++) {
        const row = column.rows[i];
        if (this.canGoTo(row, "clock")) clockIds.add(row.id);
        if (column === this.activity) {
          controlIds.add(`rpc-disclosure-${row.id}`);
          if (this.canGoTo(row, "button")) controlIds.add(`rpc-jump-${row.id}`);
          if (this.display?.showCopyButtons !== false) controlIds.add(`rpc-copy-${row.id}`);
          if (this.terminalLink(row)) controlIds.add(`rpc-terminal-${row.id}`);
        } else if (row.kind === "extension-notice" && this.display?.showCopyButtons !== false) {
          controlIds.add(`rpc-copy-${row.id}`);
        } else if (this.activity && row.kind === "tool" && row.askStatus) {
          controlIds.add(`rpc-disclosure-${row.id}`);
          if (this.display?.showCopyButtons !== false) controlIds.add(`rpc-copy-${row.id}`);
        }
        for (const work of row.chatParts ?? []) {
          if (work.kind === "communication") {
            workIds.add(work.id);
            if (this.communicationOpen(work)) for (const member of work.members) {
              controlIds.add(`rpc-copy-${member.id}`);
              if (work.members.length > 1) controlIds.add(`rpc-disclosure-${member.id}`);
              else if (this.senderPane(member.sender?.address)) controlIds.add(`rpc-sender-${member.id}`);
            }
            continue;
          }
          if (work.kind !== "work") {
            if (work.kind === "extension-notice" && this.display?.showCopyButtons !== false) controlIds.add(`rpc-copy-${work.id}`);
            continue;
          }
          workIds.add(work.id);
          if (work.state !== "done") animateWork = true;
          if (!this.workOpen(work)) continue;
          const preference = this.display?.openedWorkView ?? "window";
          const effectiveView = this.workStates.get(work.id)?.override ??
            (preference === "strip" && work.state === "done" ? "window" : preference);
          if (effectiveView === "window" && !this.workWindows.has(work.id)) {
            this.workWindow(work.id);
            this.wake();
          }
          for (const member of work.members) {
            if (member.kind === "reasoning") { activeReasoning.add(member.id); animateWork ||= !!this.reasoningGlides.get(member.id)?.pending; }
            if (member.kind !== "tool" && member.kind !== "delivery") continue;
            if (this.canGoTo(member, "clock", column)) clockIds.add(member.id);
            if (member.kind === "tool") inlineTools.add(member.id);
            controlIds.add(`rpc-disclosure-${member.id}`);
            if (this.canGoTo(member, "button", column)) controlIds.add(`rpc-jump-${member.id}`);
            if (this.display?.showCopyButtons !== false) controlIds.add(`rpc-copy-${member.id}`);
            if (member.kind === "tool" && this.expanded.has(member.id)) this.fetch(this.tools, member, "tool");
          }
        }
        if (column === this.chat && this.activity && row.kind === "assistant") for (const part of row.chatParts ?? row.mergedParts ?? [row]) {
          if (part.kind !== "assistant") continue;
          const data = this.replies.get(part.id)?.data;
          const reply = typeof data?.markdown === "string" && (data.markdown === part.text || !part.streaming) ? data : { markdown: part.text };
          for (const [index, piece] of replyParts(reply).entries()) {
            if (typeof piece === "string" && this.replyBlockActions.prepare(`${part.id}/${index}`, this.viewportHeight(column))) this.wakeRich();
          }
        }
        if (row.kind === "assistant") for (const part of row.mergedParts ?? [row]) {
          visibleReplies.add(part.id);
          if (!part.rich) continue;
          this.fetch(this.replies, part, "reply");
          for (const block of this.replies.get(part.id)?.data?.diagramBlocks ?? []) jobs.push({ id: part.id, block });
        }
        if (row.kind === "tool" && this.expanded.has(row.id)) this.fetch(this.tools, row, "tool");
      }
    }
    this.workClock.setActive(animateWork);
    for (const [id, slot] of this.reasoningGlides) if (!activeReasoning.has(id)) slot.last = undefined;
    this.syncFocusHandles(this.workFocus, workIds);
    this.syncFocusHandles(this.clockFocus, clockIds);
    this.syncFocusHandles(this.activityControlFocus, controlIds);
    this.toolScrolls.sync(id => toolVisible(id) && this.expanded.has(id), id => {
      const column = this.activity ?? this.chat;
      const row = column.rows[column.index.get(id)];
      if (row) this.wakeRow(row);
    });
    for (const id of this.replies.keys()) if (!visibleReplies.has(id)) this.replies.delete(id);
    for (const id of this.replyPartHeights.keys()) if (!visibleReplies.has(id)) this.replyPartHeights.delete(id);
    for (const [id, slot] of this.tools) {
      if (slot.data?.originalCopy !== true && (!toolVisible(id) || !this.expanded.has(id))) this.tools.delete(id);
    }
    const t = theme();
    if (this.diagrams.sync(jobs, this.bodyWidth(this.chat), t, diagramFonts(this.type, !this.activity), (ms, task) => this.cx.timer.after(ms, task), im => this.stageImage(im))) this.wakeRich();
    if (this.livePages?.update(chat.offset, this.height, (id, reply) => {
      let index = this.chat.index.get(id);
      if (index === undefined) index = this.chat.rows.findIndex(row => row.mergedParts?.some(part => part.id === id));
      if (index < 0 || index === undefined || !chat.includes(this.chat.rows[index].id) || this.replies.get(id)?.data !== reply) return null;
      const row = this.chat.rows[index];
      const part = row.mergedParts?.find(item => item.id === id) ?? row;
      let partOffset = 0;
      for (const preceding of row.mergedParts ?? []) {
        if (preceding.id === id) break;
        const measurement = this.replyPartHeights.get(preceding.id);
        if (!measurement || measurement.width !== this.bodyWidth(this.chat)) return null;
        partOffset += measurement.height + PART_GAP;
      }
      return { top: this.chat.starts[index] + this.turnGap(this.chat, index) + this.turnBlockPadding(this.chat, index).top +
        (index === 0 ? GAP : 0) + (this.activity ? CARD_INSET : 0) + partOffset, streaming: !!part.streaming || !part.saved };
    })) this.wakeRich();
  }

  fetch(cache, row, op) {
    if (!this.ready || (this.historyWindow && !this.connectedHistory) || this.connectedClient !== this.client || this.client?.closed) return;
    // Collapsed rows can retain their presentation across the saved checkpoint.
    // Fetch from the newest broker version when that card is opened again.
    const key = op === "tool" ? (this.receivedTools.get(row.id) ?? row).version : `${row.saved}:${row.streaming}:${row.text}`;
    const previous = cache.get(row.id);
    if (previous?.key === key || previous?.pending || (this.fetches ?? 0) >= MAX_IN_FLIGHT) return;
    const showLoadingAt = op === "tool" && !previous?.data ? Date.now() + 150 : 0;
    const slot = { key, data: previous?.data, pending: true, showLoadingAt };
    if (showLoadingAt) this.cx.timer.after(150, () => {
      if (this.expanded.has(row.id) && slot.pending && cache.get(row.id) === slot) this.wake();
    });
    cache.set(row.id, slot);
    this.fetches = (this.fetches ?? 0) + 1;
    this.client.request(op, { id: row.id }).then(data => {
      this.fetches--;
      if (cache.get(row.id) !== slot) return;
      slot.pending = false;
      slot.data = data && !data.error ? data : previous?.data ?? data ?? { error: "The preview could not read this call." };
      this.wake();
    });
  }

  stageImage(bitmap) {
    const path = this.assets.get(bitmap.id);
    if (path) return { path };
    const slot = this.images.get(bitmap.id);
    if (slot || !this.client || this.client.closed) return slot;
    if ((this.imageFetches ?? 0) >= MAX_IN_FLIGHT) return undefined;
    const client = this.client;
    const pending = { pending: true };
    this.images.set(bitmap.id, pending);
    this.imageFetches = (this.imageFetches ?? 0) + 1;
    this.assets.load(bitmap.id, async () => {
      const encoded = await collectImage(offset => client.request("image", { id: bitmap.id, offset }));
      return publishImage(bitmap.id, bitmap.mime, encoded);
    }).catch(() => {
      if (this.images.get(bitmap.id) === pending) this.images.set(bitmap.id, { failed: true });
    }).finally(() => {
      this.imageFetches--;
      if (this.images.get(bitmap.id) === pending) this.images.delete(bitmap.id);
      this.imageRevision++;
      this.wake();
    });
    return undefined;
  }

  image(bitmap, width, height, alt, t, tooltip = true) {
    const state = this.stageImage(bitmap);
    const box = div().w(width).h(height).flex_none();
    return state?.path ? box.when(tooltip, el => el.tooltip(alt || "Image")).child(image(state.path).w(width).h(height))
      : box.text_color(t.muted).child(state?.failed ? `[Image unavailable: ${alt || "image"}]` : `[Loading image: ${alt || "image"}]`);
  }

  userImage(row, index, width, t) {
    const key = `${row.id}:${index}`;
    let slot = this.userImages.get(key);
    if (!slot && this.client && !this.client.closed && (this.userImageFetches ?? 0) < MAX_IN_FLIGHT) {
      const client = this.client;
      slot = { pending: true };
      this.userImages.set(key, slot);
      this.userImageFetches = (this.userImageFetches ?? 0) + 1;
      client.request("user-image", { id: row.id, index }).then(bitmap => {
        if (this.userImages.get(key) !== slot) return;
        slot.bitmap = bitmap && !bitmap.error ? bitmap : undefined;
        slot.pending = false;
      }).catch(() => { if (this.userImages.get(key) === slot) slot.pending = false; }).finally(() => {
        this.userImageFetches--;
        this.imageRevision++;
        this.wake();
      });
    }
    const bitmap = slot?.bitmap;
    const fit = bitmap && fitImage(bitmap, Math.max(1, Math.min(USER_IMAGE_WIDTH, width)), USER_IMAGE_HEIGHT);
    if (!fit) return div().w(Math.min(USER_IMAGE_WIDTH, Math.max(1, width))).h(USER_IMAGE_HEIGHT)
      .flex_none().text_color(t.muted).child(slot && !slot.pending ? "Image unavailable" : "Loading image…");
    const state = this.stageImage(bitmap);
    if (!state?.path) return div().w(fit.w).h(fit.h).flex_none().text_color(t.muted)
      .child(state?.failed ? "Image unavailable" : "Loading image…");
    const focus = this.toolImageFocus.handle(row.id, key);
    return Button.new(`rpc-user-image-${key}`).self_start().rounded(USER_IMAGE_RADIUS)
      .cursor_pointer().accessibility_label("Open attached image")
      .focus(el => el.border_2().border_color(t.accent))
      .when(!!focus, el => el.track_focus(focus).tab_stop(true))
      .border_1().border_color(t.border).hover(el => el.border_color(t.accent))
      .on_click(() => {
        if (!openToolImage(bitmap, state.path, "Attached image")) return;
        this.toolImageFocus.open(row.id, key);
        this.wakeRow(row);
      }).child(div().w(fit.w).h(fit.h).rounded(USER_IMAGE_RADIUS).overflow_hidden()
        .child(image(state.path).size_full()));
  }

  visibleClock(row) {
    if (this.activity && this.display?.showTimestamps === false) return "";
    const timestamp = row.sendReceipt?.mode === "steer" ? row.sendReceipt.at : row.kind === "tool" ? row.startedAt : row.timestamp;
    const clock = row.sendReceipt?.mode === "steer" ? (row.receiptClock ?? messageClock(timestamp)) : (row.clock ?? messageClock(timestamp));
    if (!clock || !Number.isFinite(timestamp)) return clock;
    const date = new Date(timestamp);
    const today = new Date();
    if (date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()) return clock;
    const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getMonth()];
    return `${month} ${date.getDate()} ${clock}`;
  }

  visibleUsage(row) { return this.display?.showModelUsage === true ? row.usage : undefined; }

  canGoTo(row, trigger, source) {
    if (row.kind === "extension-notice" || !this.activity || this.display?.turns === false ||
        (trigger === "clock" && !this.visibleClock(row))) return false;
    const mode = this.display?.goTo ?? "both";
    if (mode !== trigger && mode !== "both") return false;
    const opposite = source ? (source === this.chat ? this.activity : this.chat)
      : row.kind === "tool" || row.kind === "reasoning" || row.kind === "delivery" || row.kind === "send-receipt" ? this.chat : this.activity;
    return opposite.rows.length > 0 && (opposite === this.chat || this.splitLayout().canOpen);
  }

  goTo(row, sourceColumn) {
    const restoreEditor = this.goToEditorFocus === row.id;
    this.goToEditorFocus = undefined;
    if (restoreEditor) this.composer?.input.focus();
    const source = sourceColumn ?? (this.activity?.index.has(row.id) ? this.activity : this.chat);
    const firstPart = row.chatParts?.[0];
    const sourceId = firstPart ? firstPart.memberIds?.[0] ?? firstPart.id : row.id;
    const directActivity = source === this.chat && firstPart && firstPart.kind !== "assistant";
    const target = directActivity || sourceColumn === this.chat && row.kind !== "assistant"
      ? { column: "activity", id: sourceId }
      : rpcCounterpart(source.historyProjection ?? this.projectedRows, sourceId);
    const column = target ? target.column === "chat" ? this.chat : this.activity : source === this.chat ? this.activity : this.chat;
    if (!column) return;
    if (target && this.landHistoryRow(column, target.id)) return;
  }

  landHistoryRow(column, id) {
    let index = column?.index.get(id);
    if (index === undefined && column === this.chat) {
      index = column.rows.findIndex(row => row.mergedParts?.some(part => part.id === id) || row.chatParts?.some(part => part.memberIds?.includes(id)));
      if (index >= 0) id = column.rows[index].id;
      else index = undefined;
    }
    if (index === undefined) return false;
    if (column === this.activity && !this.splitLayout().open) {
      if (!this.splitLayout().canOpen) return;
      this.setActivityOpen(true);
    }
    this.setColumnFollow(column, false);
    column.anchor = { id, offset: undefined };
    this.rebuildPositions(column);
    const destination = this.goToFlash = { id, turn: column.rows[index].turn };
    this.cx.timer.after(GO_TO_HIGHLIGHT_MS, () => {
      if (this.goToFlash !== destination) return;
      this.goToFlash = undefined;
      this.wake();
    });
    this.wake();
    return true;
  }
  rememberGoToFocus(row) {
    this.goToEditorFocus = this.composer?.fieldFocused ? row.id : undefined;
  }

  clearTurnHover() {
    if (this.turnHover.clear()) this.wake();
  }

  watchTurnPointer(element, row, slot, id = row.id, collapsedActions = false, nested = false) {
    return element.on_hover(hovered => {
      if (hovered) {
        if (this.turnHover.enter(slot, row, id)) this.wake();
      } else if (this.turnHover.leave(slot, id)) this.wake();
    }).on_mouse_move((event, cx) => {
      // A quote's tool header owns the pointer instead of its surrounding bubble.
      if (nested) cx.stop_propagation();
      const bounds = this.pointerHitbox(event);
      let changed = this.turnHover.enter(slot, row, id, bounds);
      if (collapsedActions && bounds) {
        // The header can receive the first move before GPUI dispatches it to
        // an overlay button. Its fixed slots also identify that first target.
        const width = ACTION_HEIGHT * (this.type.zoom);
        let right = bounds.left + bounds.width;
        for (const [action, present] of [["copy", this.display?.showCopyButtons !== false],
          ["jump", this.canGoTo(row, "button")]]) {
          if (!present) continue;
          const left = right - width;
          if (event.position.x >= left && event.position.x < right) {
            changed = this.turnHover.enter("action", row, `rpc-${action}-${row.id}`,
              { left, top: bounds.top, width, height: bounds.height }) || changed;
            break;
          }
          right = left;
        }
      }
      if (changed) this.wake();
    });
  }

  pointerHitbox({ bounds, position, local_position: local }) {
    return bounds && local ? {
      left: position.x - local.x, top: position.y - local.y, width: bounds.width, height: bounds.height,
    } : undefined;
  }

  rememberPress(id, row, event) {
    this.pressedTarget = { id, rowId: row.id, rect: this.pointerHitbox(event) };
    this.wake();
  }

  finishOrMovePress(position, released) {
    const target = this.pressedTarget;
    if (!target) return;
    const { rect, rowId } = target;
    const inside = !!rect && position.x >= rect.left && position.x < rect.left + rect.width
      && position.y >= rect.top && position.y < rect.top + rect.height;
    let changed = released;
    if (!inside) {
      // GPUI may defer hover-exit until capture ends. Retire only the old
      // row's layers; a row under the current pointer must stay responsive.
      if (this.turnHover.clear(rowId)) changed = true;
      if (released && this.goToEditorFocus === rowId) this.goToEditorFocus = undefined;
    }
    if (released) this.pressedTarget = undefined;
    if (changed) this.wake();
  }

  pruneRowFocus() {
    for (const [id, handle] of this.clockFocus) {
      if (this.chat.index.has(id) || this.activity.index.has(id)) continue;
      handle.release();
      this.clockFocus.delete(id);
    }
    for (const [id, handle] of this.activityControlFocus) {
      const rowId = id.slice(id.indexOf("-", 4) + 1);
      if (this.activity?.index.has(rowId) || this.chat.index.has(rowId)) continue;
      handle.release();
      this.activityControlFocus.delete(id);
    }
  }

  syncFocusHandles(handles, visible) {
    let changed = false;
    for (const id of visible) {
      if (handles.has(id)) continue;
      // Keep handles for visited rows: a retained description may still refer
      // to one after the row leaves the viewport.
      handles.set(id, this.cx.focus_handle());
      changed = true;
    }
    if (changed) this.wake();
  }

  clockInkHeight(column) {
    const role = this.metaRole(column);
    return Math.max(CLOCK_BUTTON_HEIGHT - 2 * CLOCK_OUTSET, role.lineHeightDip ?? role.sizeDip);
  }

  clockInk(label, column) {
    return paintRole(h_flex().flex_none().items_center().h(this.clockInkHeight(column))
      .px(CLOCK_INK_PAD).rounded_full(), this.metaRole(column)).child(label);
  }

  clockFrame(element, column) {
    // Reserve the focus ring and its gutter at rest too, so no state shifts the ink.
    return element.flex_none().h(this.clockInkHeight(column) + 2 * CLOCK_OUTSET).justify_center().items_center()
      .px(CLOCK_FOCUS_OFFSET).rounded_full().border_2().border_color("#00000000");
  }

  keyboardFocus(button, id, style) {
    if (typeof button.focus_visible === "function") return button.focus_visible(style);
    return button.when(this.pointerFocusedTool !== id, el => el.focus(style))
      .on_mouse_down("left", () => {
        if (this.pointerFocusedTool === id) return;
        this.pointerFocusedTool = id;
        this.wake();
      });
  }

  clockPill(row, clock, t, text = undefined, clickable = true, parent = undefined, column = this.chat) {
    const id = `rpc-clock-${row.id}`;
    const action = clickable && this.canGoTo(row, "clock", column);
    const label = text ?? div().whitespace_nowrap().child(clock);
    const layers = rpcClockLayers(t, this.turnColors(row, t), parent, this.rowIsHighlighted(row));
    const hot = this.turnHover.owns("clock", row.id);
    const nestedChatRow = column === this.chat && !column.index.has(row.id);
    const bg = hot ? (this.pressedTarget?.id === id ? layers.down : layers.hot) : nestedChatRow ? undefined : layers.rest;
    const ink = this.clockInk(label, column);
    if (bg) ink.bg(bg);
    const el = this.clockFrame(action ? Button.new(id) : h_flex().id(id), column)
      .text_color(hot ? t.foreground : t.muted).child(ink);
    if (action) {
      const handle = this.clockFocus.get(row.id);
      if (handle) el.track_focus(handle).tab_stop(true);
      this.keyboardFocus(el, id, style => style.border_color(t.accent).text_color(t.foreground))
        .cursor_pointer().accessibility_label(`${clock} · Go to`)
        .hover(style => style.text_color(t.foreground))
        .on_mouse_down("left", (event) => {
          this.rememberGoToFocus(row);
          this.rememberPress(id, row, event);
        })
        .on_click((_event, cx) => { cx.stop_propagation(); this.goTo(row, column); });
    }
    return layers.rest || (row.turn && this.display?.turnHover) ? this.watchTurnPointer(el, row, "clock") : el;
  }

  actionIcon(name, color) {
    // Herdr resolves SVG ink when materializing children, before Button's hover style.
    return svg(`mods/stereo-view/icons/${name}.svg`).text_color(color);
  }

  actionPlate(name, t, parent, { hot, pressed, color, visible = true, toolCard = false }) {
    const layers = rpcActionLayers(t, parent, toolCard);
    const bg = pressed ? layers.down : layers.hot;
    const ink = color ?? (hot ? rpcPlatedActionColor(t, bg, pressed, toolCard) : rpcActionColor(t));
    return h_flex().size(ACTION_HEIGHT - 2 * NESTED_HOVER_INSET).rounded(TOOL_RADIUS)
      .items_center().justify_center().when(hot, el => el.bg(bg))
      .child(this.actionIcon(name, ink).size(ICON).when(!visible && !hot, icon => icon.opacity(0)));
  }

  actionWell(name, t, id, parent, color = undefined, toolCard = false, visible = true) {
    const hot = this.turnHover.pointsAtAction(id, window.mouse_position());
    const pressed = this.pressedTarget?.id === id;
    return this.actionPlate(name, t, parent, { hot, pressed, color, visible, toolCard });
  }

  pressAction(element, id, row, goTo = false) {
    return this.watchTurnPointer(element, row, "action", id).on_mouse_down("left", (event) => {
      if (goTo) this.rememberGoToFocus(row);
      this.rememberPress(id, row, event);
    });
  }

  goToButton(row, t, parent, toolCard = false, visible = true, column) {
    const id = `rpc-jump-${row.id}`;
    const button = Button.new(id).flex_none().size(ACTION_HEIGHT)
      .rounded(TOOL_RADIUS).cursor_pointer()
      .accessibility_label("Go to")
      .on_click((_event, cx) => { cx.stop_propagation(); this.goTo(row, column); })
      .child(this.actionWell("go-to", t, id, parent, undefined, toolCard, visible));
    this.keyboardFocus(button, id, el => el.border_2().border_color(t.accent));
    return this.pressAction(this.trackActivityControl(button, id), id, row, true);
  }

  messageActions(row, t, parent) {
    const copy = this.display?.showCopyButtons !== false && row.kind !== "tool";
    const go = this.canGoTo(row, "button");
    if (!copy && !go) return null;
    const bar = h_flex().flex_none().items_center()
      .when(!!this.activity && (row.kind === "assistant" || row.kind === "delivery"),
        el => el.ml(-(row.kind === "assistant" ? REPLY_ACTION_GLYPH_OUTSET : DELIVERY_ACTION_GLYPH_OUTSET)));
    if (go) bar.child(this.goToButton(row, t, parent));
    if (copy) bar.child(this.copyButton(row, t, parent));
    return bar;
  }

  copyButton(row, t, parent, visible = true) {
    const copied = this.copies.get(row.id);
    const isNotice = row.kind === "extension-notice";
    const label = isNotice ? "Copy notice"
      : row.kind === "delivery" ? (row.delivery.title && !row.delivery.herdr ? "Copy session notice" : "Copy Herdr message")
      : row.kind === "tool" ? "Copy original tool payload"
        : row.kind === "reasoning" ? "Copy thought"
          : row.kind === "user" ? "Copy user message" : "Copy Pi reply";
    const id = `rpc-copy-${row.id}`;
    return Button.new(id).flex_none().size(ACTION_HEIGHT)
      .rounded(TOOL_RADIUS).cursor_pointer().text_color(copied ? t.accent : t.muted)
      .when(!!this.activity, button => this.pressAction(
        this.trackActivityControl(this.keyboardFocus(button, id, style => style.border_2().border_color(t.accent)), id), id, row))
      .when(!this.activity, button => button.hover(el => el.bg(t.hover).text_color(t.foreground)))
      .accessibility_label(copied ? "Copied" : label)
      .when(!this.activity, button => button.tooltip(copied ? "Copied" : "Copy message"))
      .when(!this.activity, button => button.focus(el => el.border_2().border_color(t.accent).text_color(t.foreground)))
      .on_click((_event, cx) => {
        if (this.activity) cx.stop_propagation();
        cx.spawn(async next => {
          if (this.copyPending.has(row.id)) return;
          this.copyPending.add(row.id);
          try {
            const text = await this.copySource(row);
            copyMessageText(next, text, () => {
              const token = {};
              this.copies.set(row.id, token);
              this.wake();
              next.timer.after(COPY_FEEDBACK_MS, () => {
                if (this.copies.get(row.id) !== token) return;
                this.copies.delete(row.id);
                this.wake();
              });
            });
          } catch (error) {
            this.copyError = error.message;
            this.wake();
            next.timer.after(COPY_FEEDBACK_MS, () => { this.copyError = null; this.wake(); });
          } finally {
            this.copyPending.delete(row.id);
          }
        });
      })
      .child(this.activity
        ? this.actionWell(copied ? "check" : "copy", t, id, parent, copied ? t.accent : undefined, false, visible)
        : this.actionIcon(copied ? "check" : "copy", copied ? t.accent : t.muted).size(ICON));
  }

  async copySource(row) {
    if (typeof row.communicationCopy === "string") return row.communicationCopy;
    if (row.kind === "tool") {
      return collectToolCopy(offset => this.client.request("copy-tool", { id: row.id, offset }));
    }
    if (row.chatParts || row.mergedParts?.length > 1) return (await Promise.all((row.mergedParts ?? []).map(part => this.copySource(part)))).join("\n\n");
    if (row.pendingSend) return row.copyText ?? row.text;
    const result = await this.client.request("copy", { id: row.sourceId ?? row.id });
    if (typeof result?.text !== "string") throw new Error(result?.error ?? "Could not copy this message.");
    return result.text;
  }

  trackActivityControl(element, id) {
    const handle = this.activityControlFocus.get(id);
    return handle ? element.track_focus(handle).tab_stop(true) : element;
  }

  moveControlFocus(previous) {
    if (this.askOccupant.tabFromJumpMenu()) return;
    if (previous) globalThis.window.focus_prev();
    else globalThis.window.focus_next();
    this.activityKeyboardFocus.record([...this.clockFocus.values(), ...this.activityControlFocus.values()]);
    this.wake();
  }

  dismissActivityKeyboardFocus() {
    if (this.activityKeyboardFocus.clear()) this.wake();
  }

  activityControlsVisible(row) {
    return this.turnHover.pointsAtRow(row.id, window.mouse_position()) ||
      this.activityKeyboardFocus.owns([this.clockFocus.get(row.id),
        ...["jump", "copy", "terminal", "disclosure"].map(action => this.activityControlFocus.get(`rpc-${action}-${row.id}`))]);
  }

  terminalLink(row) {
    const current = this.receivedTools.get(row.id) ?? row;
    return current.kind === "tool" && current.name === "bash" && current.herdrTerminal
      ? bashTerminalAddress(current, terminals(), props()?.rpcMachine) : undefined;
  }

  activityActionWidth(row) {
    const go = this.canGoTo(row, "button");
    const copySlot = this.display?.showCopyButtons !== false || (row.kind === "tool" && go);
    return ACTION_HEIGHT * (Number(copySlot) + Number(go) + Number(!!this.terminalLink(row)));
  }

  /** Open the live terminal in the App's native peek. */
  terminalButton(row, t, parent, visible = true) {
    const id = `rpc-terminal-${row.id}`;
    const button = Button.new(id).flex_none().size(ACTION_HEIGHT)
      .rounded(TOOL_RADIUS).cursor_pointer()
      .accessibility_label("Open terminal")
      .on_click((_event, cx) => {
        cx.stop_propagation();
        const current = this.terminalLink(row);
        if (current) run("terminal.peek", { terminal: current });
      })
      .child(this.actionWell("terminal", t, id, parent, undefined, false, visible));
    this.keyboardFocus(button, id, el => el.border_2().border_color(t.accent));
    return this.pressAction(this.trackActivityControl(button, id), id, row);
  }

  activityActions(row, t, surface, open, coverText = false, column = this.activity) {
    const go = this.canGoTo(row, "button", column);
    const copy = this.display?.showCopyButtons !== false;
    const terminal = !!this.terminalLink(row);
    if (!go && !copy && !terminal) return null;
    // Hide the ink, not the action hitboxes. Direct entry must reach the
    // controls on the first pointer event, even before the header reacts.
    const visible = open || this.activityControlsVisible(row);
    const actions = h_flex().flex_none().h(this.toolHeight()).items_center()
      .when(terminal, el => el.child(this.terminalButton(row, t, surface, visible)))
      .when(go, el => el.child(this.goToButton(row, t, surface, false, visible, column)))
      .when(copy, el => el.child(this.copyButton(row, t, surface, visible)))
      .when(!copy && go && row.kind === "tool", el => el.pr(ACTION_HEIGHT));
    if (!coverText || open) return actions;

    // Keep the entire overlay's layout stable across pointer entry. Only the
    // paint changes: a fade over the argument tail and a solid action well.
    const background = surface ?? t.background;
    const transparent = background.slice(0, 7) + "00";
    const mask = window.paint_path(RECT_SHAPE, Background.linear_gradient(
      GRADIENT_RIGHT, transparent, visible ? background : transparent)).w(ACTIVITY_ACTION_FADE).h_full();
    const width = this.activityActionWidth(row) + ACTIVITY_ACTION_FADE;
    return h_flex().absolute().right_0().top_0().w(width).h(this.toolHeight()).items_center()
      .child(mask).child(actions.bg(visible ? background : transparent));
  }

  messageText(row) { return this.activity ? displayedText(row) : row.text; }

  deliveryLabel(text, el, role = this.metaRole(this.activity)) {
    return paintRole(el.h(Math.ceil(role.lineHeightDip)), role).child(text);
  }

  deliveryRow(column, row, t, fill, restingTint, width = this.bodyWidth(column), inWork = false) {
    const { delivery } = row;
    const probe = `baseline-${column.id}-${row.id}-${inWork ? "work-" : ""}delivery`;
    const clock = this.visibleClock(row);
    const open = this.expanded.has(row.id);
    // Sender labels are display-only, not contact routes.
    const sender = delivery.name ? `${delivery.name} · ${delivery.address}` : delivery.address;
    const title = delivery.title ?? "Message";
    const caption = delivery.caption ?? sender;
    const tooltip = delivery.title ? [title, caption].filter(Boolean).join(" · ")
      : `${sender} · Sender unavailable: unverified delivery in saved history`;
    const status = row.pendingSend ? (row.pendingSend.state === "sending" ? "Sending…" : "Queued") : "";
    const description = [delivery.title ? tooltip : `Herdr message · ${tooltip}`, status].filter(Boolean).join(" · ");

    const compact = this.activityTextWidth(width, false, column) < NARROW_ACTIVITY_BODY_MIN;
    const base = open ? rpcCardSurface(t, t.raised ?? t.surface, restingTint) : fill;
    const surface = this.headerSurface(row, t, base);
    const jump = this.canGoTo(row, "clock", column);
    const leading = this.activityLeading(clock, open, t, jump && clock ? undefined : row, surface, row.id, column, true);
    const card = v_flex().w_full().min_w(0).relative()
      .when(open, el => el.bg(base).rounded(TOOL_RADIUS));
    const header = h_flex().w_full().relative().items_center();
    if (surface && surface !== base) {
      // Use the card's top edge and radius; the band ends before the body.
      header.child(this.rowActionBand(surface));
    }
    header.child(this.toolFocus(Button.new(`rpc-delivery-${row.id}`).min_w(0).flex_1().h(this.toolHeight())
      .justify_start().rounded(TOOL_RADIUS).cursor_pointer().text_color(t.muted)
      .accessibility_label(`${open ? "Collapse" : "Expand"} ${description}`)
      .on_click(() => {
        this.toggleDisclosure(column, row);
        this.wake();
      }).child(h_flex().w_full().min_w(0).h(this.toolHeight())
        .when(typeof globalThis.window?.text_baselines === "function", el => el.items_baseline())
        .when(typeof globalThis.window?.text_baselines !== "function", el => el.items_center()).gap(this.activityColumnGap())
        .child(leading)
        .child(this.deliveryLabel(title, div().id(`${probe}-title`).flex_none().text_color(t.foreground)
          .when(!!delivery.title, label => label.min_w(0).max_w("55%").truncate()), this.type.roles["chrome.title"]).tooltip(tooltip))
        .when(!!caption && (open || !compact || !delivery.title || delivery.herdr), el => el.child(this.deliveryLabel(caption, div().id(`${probe}-caption`).min_w(0).truncate())
          .tooltip(tooltip).when(open, label => label.flex_1()).when(!open, label => label.max_w("55%"))))
        .when(!open, el => el.child(this.deliveryLabel(delivery.plannotator ? plannotatorSubject(delivery.plannotator) : deliveryPreviewText(delivery.body), div().id(`${probe}-preview`).min_w(0).flex_1().truncate())))
        .when(!!status, el => el.child(this.deliveryLabel(status, div().id(`${probe}-status`).flex_none().text_color(t.muted))))), row, t));
    if (jump) header.child(h_flex().absolute().left_0().top_0().h(this.toolHeight())
      .items_center().child(this.activityClock(clock, t, row, true, surface, column)));
    const actions = inWork
      ? this.workCopy.itemButton(row, { ...t, hover: rpcActionLayers(t, surface ?? base).hot }, this.chatToolHover === row.id)
        .relative().right(-NESTED_HOVER_INSET)
      : this.activityActions(row, t, surface, open, compact && !!delivery.title && !delivery.herdr, column);
    if (actions) header.child(actions);
    this.watchTurnPointer(header, row, "header", row.id, false, inWork);
    card.child(inWork ? this.watchChatHeaderHover(header, row) : header);
    if (open) {
      const body = delivery.plannotator ? this.reviewBody(column, row, t, base) : renderInertMarkdown(TextView, `rpc-delivery-${row.id}`, delivery.body, {
        theme: t, type: this.type, markdownCategory: "activity", inlineCode: true,
        markdownParent: base ?? t.background,
      });
      // At minimum width, use the whole row like a narrow tool body.
      const content = v_flex().w_full().min_w(0).pt(DELIVERY_BODY_TOP_PAD).gap(PART_GAP).pb(NESTED_HOVER_INSET)
        .when(!compact, el => el.pr(CARD_INSET))
        .child(compact ? body : this.activityContinuation(body, t));
      card.child(content);
    }
    return card;
  }

  sendModeColor(t, mode) {
    return rpcSignalColor(t, mode === "steer" ? t.ansi4 ?? t.accent : t.ansi5 ?? t.accent);
  }

  sendPendingOutline(row, bubble, t, zoom) {
    const sending = row.pendingSend.state === "sending";
    const measured = this.pendingOutline;
    if (!sending) return bubble.border_1().border_dashed().border_color(t.border);
    const transparent = `${t.background.slice(0, 7)}00`;
    bubble.id(`rpc-sending-outline-${row.id}`).relative().on_size_change(({ width, height }) => {
      width /= zoom;
      height /= zoom;
      const old = this.pendingOutline;
      if (width <= 0 || height <= 0 || (old?.id === row.id && old.width === width && old.height === height)) return;
      this.pendingOutline = { id: row.id, width, height };
      this.wake();
    });
    if (measured?.id !== row.id) return bubble.border_1().border_color(transparent);
    const x = measured.width - 0.5;
    const y = measured.height - 0.5;
    const r = Math.min(BUBBLE_RADIUS, x / 2, y / 2);
    const path = PathBuilder.stroke(1).dash_array([1, 2]).move_to(r, 0.5).line_to(x - r, 0.5)
      .arc_to(r, r, 0, false, true, x, r).line_to(x, y - r).arc_to(r, r, 0, false, true, x - r, y)
      .line_to(r, y).arc_to(r, r, 0, false, true, 0.5, y - r).line_to(0.5, r)
      .arc_to(r, r, 0, false, true, r, 0.5).close().build();
    return bubble.border_1().border_color(transparent)
      .child(window.paint_path(path, Background.solid(t.muted).opacity(0.45)).absolute().inset_0());
  }

  sendMetadata(row, t) {
    let label, icon, ink;
    const sending = row.pendingSend?.state === "sending";
    if (row.pendingSend) {
      const { state, mode } = row.pendingSend;
      label = state === "sending" ? "Sending…" : mode === "steer" ? "Steer · at the next tool step" : "Follow-up · after this turn";
      icon = state === "sending" ? null : mode === "steer" ? "rpc-steer" : "rpc-follow-up";
      ink = this.sendModeColor(t, mode);
    } else {
      const clock = this.display?.showTimestamps === false ? "" : row.receiptClock;
      label = row.sendReceipt.mode === "steer" ? "Delivered mid-turn" : "Delivered";
      if (clock && row.sendReceipt.mode !== "steer") label += ` · ${clock}`;
      icon = "check";
      ink = rpcSignalColor(t, t.ansi2 ?? t.success);
    }
    return h_flex().id(`rpc-send-meta-${row.id}`).role("status").accessibility_label(label)
      .max_w_full().items_center().gap(4)
      .when(true, el => paintRole(el, this.metaRole())).text_color(t.muted)
      .when(sending, el => el.child(this.actionIcon("rpc-sending", t.muted).size(12).flex_none()))
      .when(icon !== null, el => el.child(this.actionIcon(icon, ink).size(12).flex_none()))
      .child(div().min_w(0).child(label));
  }

  sendActivityRow(row, t, fill) {
    const { mode } = row.sendReceipt;
    const ink = this.sendModeColor(t, mode);
    const steer = mode === "steer";
    const clock = this.visibleClock(row);
    const label = `${steer ? "Steer delivered" : "Follow-up started the turn"} · ${deliveryPreviewText(row.text ?? "")}`;
    return h_flex().id(`rpc-send-activity-${row.id}`).role("group").accessibility_label(label)
      .h(this.toolHeight()).w_full().min_w(0).items_center().gap(6)
      .when(true, el => paintRole(el, this.metaRole(this.activity))).text_color(ink)
      .child(this.actionIcon(steer ? "rpc-steer" : "rpc-follow-up", ink).size(12).flex_none())
      .child(div().min_w(0).flex_1().truncate().child(label))
      .when(!!clock, el => el.child(this.activityClock(clock, t, row, true, fill)));
  }

  messageHeaderHeight(row, height) {
    if (row.pendingSend || (row.sendReceipt && row.sendReceipt.mode !== "steer")) return 0;
    const pendingClock = row.streaming && this.display?.showTimestamps !== false;
    const pendingUsage = row.usagePending && this.display?.showModelUsage === true;
    return this.activity && (pendingClock || pendingUsage || (this.display?.showTimestamps !== false && (row.timestamp !== undefined || row.sendReceipt?.mode === "steer")) || this.visibleUsage(row)) ? (height ?? this.headerHeight()) + PART_GAP : 0;
  }

  skeleton(t, width) {
    return h_flex().flex_none().items_center().h(this.headerHeight())
      .child(div().w(width).h(SKELETON_HEIGHT).rounded(SKELETON_RADIUS).bg(t.muted).opacity(SKELETON_OPACITY));
  }

  /** Bleed into the block padding, leaving room around the controls. */
  nestedRowPaint(color, left = 0, right = 0, top = 0, bottom = 0) {
    return div().absolute().left(left - NESTED_ROW_BLEED).right(right - NESTED_ROW_BLEED)
      .top(top - ROW_VERTICAL_BLEED).bottom(bottom - ROW_VERTICAL_BLEED).rounded(TOOL_RADIUS).bg(color);
  }

  activityBand(color, top = 0, bottom = 0) {
    return this.nestedRowPaint(color, -ACTIVITY_ROW_EXTRA_BLEED, -ACTIVITY_ROW_EXTRA_BLEED, top, bottom);
  }

  // One backing for row actions in Chat and History; the controls live inside it.
  rowActionBand(color, top = 0, bottom = 0) {
    return this.activityBand(color, top, bottom);
  }

  expandedCardPaint(color, ruler = false) {
    if (!ruler) return this.activityBand(color);
    const edge = NESTED_ROW_BLEED - BLOCK_INSET;
    return this.nestedRowPaint(color, edge, edge);
  }

  rowIsLanding(row) { return this.goToFlash?.id === row.id; }

  rowIsHighlighted(row) {
    return this.rowIsLanding(row) || this.turnHover.highlightsRow(row);
  }

  messageHeader(row, t, parent) {
    const clock = this.visibleClock(row);
    const usage = this.visibleUsage(row);
    return h_flex().h(this.headerHeight()).min_w(0).max_w_full().items_center().gap(PART_GAP).when(true, el => paintRole(el, this.metaRole()))
      .when(!!clock, header => header.child(this.clockPill(row, clock, t, undefined, true, parent)
        .when(row.kind === "user" && !usage, el => el.mr(-CLOCK_OUTSET))
        .when(row.kind !== "user" || !!usage, el => el.ml(-CLOCK_OUTSET - CLOCK_INK_PAD))))
      .when(!row.chatParts && !clock && row.streaming && this.display?.showTimestamps !== false, header => header.child(this.skeleton(t, SKELETON_CLOCK_WIDTH)))
      .when(!!usage, header => header.child(div().min_w(0).truncate().text_color(t.muted).tooltip(usage).child(usage)))
      .when(!row.chatParts && !usage && row.usagePending && this.display?.showModelUsage === true, header => header.child(this.skeleton(t, SKELETON_USAGE_WIDTH)));
  }

  syncTypography() {
    const next = typography();
    if (this.type.revision === next.revision && (!this.activity || this.guiTypeReady)) return;
    this.type = this.activity ? guiTypography(next, globalThis.window) : next;
    this.guiTypeReady = !!this.activity;
    this.activityMetricGutters.clear();
    for (const column of this.columns) {
      // For an ordinary scroll, keep the same top item and offset within it.
      // Jump and tail-follow anchors have their own rules.
      const offset = column.scroll.offset().y;
      let first = 0, end = column.rows.length;
      while (first < end) {
        const middle = Math.floor((first + end) / 2);
        if (column.starts[middle + 1] <= offset) first = middle + 1;
        else end = middle;
      }
      const within = offset - column.starts[first];
      const geometry = this.estimateGeometry(column);
      column.measured = Float64Array.from(column.rows, row => this.estimate(row, column, geometry));
      column.toolReveal = undefined;
      this.rebuildPositions(column);
      if (!column.follow && !column.anchor && first < column.rows.length) {
        this.scrollColumnTo(column, column.starts[first] +
          Math.min(Math.max(0, within), Math.max(0, column.sizes[first] - 1)));
      }
    }
  }

  bodyRole(_column = this.chat) {
    return this.type.roles[this.activity ? "chrome.tab" : "legacy.stereoPreview"];
  }

  metaRole(_column = this.chat) {
    return this.type.roles[this.activity ? "chrome.tab" : "legacy.stereoPreviewMeta"];
  }

  codeRole() {
    return this.type.roles[this.activity ? "code.block" : "legacy.stereoPreviewCode"];
  }

  paintBody(el, column = this.chat) {
    const role = this.bodyRole(column);
    // The legacy preview role's lineHeightDip is an estimate, not a paint override.
    return this.activity ? paintRole(el, role) : el.font_family(role.family).text_size(role.sizeDip).font_weight(role.weight);
  }

  headerHeight(column = this.chat) {
    const role = this.metaRole(column);
    return this.activity ? this.clockInkHeight(column) + 2 * CLOCK_OUTSET
      : Math.max(MESSAGE_HEADER_HEIGHT, role.sizeDip + MESSAGE_HEADER_VERTICAL_ROOM);
  }

  toolHeight() {
    if (!this.activity) return Math.max(TOOL_HEIGHT, this.metaRole().sizeDip + LEGACY_TOOL_VERTICAL_ROOM);
    const line = Math.ceil(this.metaRole(this.activity).lineHeightDip);
    return Math.max(this.clockInkHeight(this.activity) + 2 * CLOCK_OUTSET, line + TOOL_VERTICAL_ROOM);
  }

  toolFocus(button, row, t) {
    const id = `rpc-disclosure-${row.id}`;
    this.trackActivityControl(button, id);
    this.watchTurnPointer(button, row, "action", id);
    const ring = style => style.border_2().border_color(t.accent).text_color(t.foreground);
    return this.keyboardFocus(button, row.id, ring);
  }

  /** @param {{id: string, hint: string}} row @param {object} role @param {string} tint @param {number} width @param {boolean} inlineUsage */
  activitySummary(row, role, tint, width, inlineUsage, chat = false, baselineProbe = undefined) {
    const zoom = this.type.zoom;
    const measureChat = element => {
      if (!chat) return element;
      const key = `${row.hint}/${this.type.revision}`;
      let slot = this.chatToolWidths.get(row.id);
      if (!slot || slot.key !== key) this.chatToolWidths.set(row.id, slot = { key, natural: 0, available: 0 });
      const update = (field, value) => {
        if (this.chatToolWidths.get(row.id) !== slot || slot[field] === value) return;
        slot[field] = value;
        this.chatControlsRevision++;
        this.wakeRow(row);
      };
      return element.on_size_change(({ width }) => update("available", width))
        .child(h_flex().absolute().left_0().top_0().w(8192).opacity(0)
          .child(paintRole(div().id(`rpc-chat-summary-probe-${row.id}-${this.type.revision}`).flex_none().whitespace_nowrap(), role)
            .on_size_change(({ width }) => update("natural", width)).child(row.hint)));
    };
    const cell = (line = h_flex()) => paintRole(line.relative().min_w(0).when(!inlineUsage, el => el.flex_1()).overflow_hidden().items_center(), role).text_color(tint);
    const label = /** @type {ReturnType<typeof div> & {text_ellipsis_fit?: (reserve: number) => ReturnType<typeof div>}} */
      (div().when(!!baselineProbe, el => el.id(`${baselineProbe}-hint`)).min_w(0).flex_1());
    if ("text_ellipsis_fit" in label && typeof label.text_ellipsis_fit === "function" && !row.hint.includes("\n")) {
      // Numeric lengths are zoomed by the bridge; retain the old 2 logical px guard.
      return measureChat(cell().child(label.text_ellipsis_fit(2 / zoom).child(row.hint)));
    }

    const variant = `${this.type.revision}/${width}`;
    let variants = this.summaryFits.get(row);
    if (!variants) this.summaryFits.set(row, variants = new Map());
    let saved = variants.get(variant);
    if (!saved) {
      saved = { fit: new SummaryFit(row.hint), key: ++this.summaryFitSequence };
      if (variants.size >= SUMMARY_WIDTH_VARIANTS) variants.delete(variants.keys().next().value);
      variants.set(variant, saved);
    }
    const { fit } = saved;
    const { text, probe } = fit.layout({ allowBareEllipsis: false });
    const id = `rpc-summary-${row.id}/${saved.key}`;
    return measureChat(cell(h_flex().id(id))
      .on_size_change(({ width }) => {
        if (width === fit.available) return;
        fit.available = width;
        this.wakeRow(row);
      })
      // Inline cells must keep their natural width even while the fitted text is
      // short, otherwise measuring the fitted text prevents it growing again.
      .when(inlineUsage, line => line.child(div().flex_none().opacity(0).whitespace_nowrap().child(row.hint)))
      .child(label.when(inlineUsage, el => el.absolute().left_0().right_0().top_0()).whitespace_nowrap().child(text))
      .when(probe !== undefined && !fit.widths.has(probe), line => line.child(
        // Lay out the probe unconstrained, without changing the visible cell.
        h_flex().absolute().left_0().top_0().w(8192).opacity(0)
          .child(div().id(`${id}/${probe}`).flex_none().whitespace_nowrap()
            .on_size_change(({ width }) => {
              if (fit.widths.has(probe)) return;
              fit.widths.set(probe, width);
              this.wakeRow(row);
            }).child(fit.source(probe))))));
  }

  clockDigits(value) {
    const field = text => {
      const digits = /** @type {ReturnType<typeof div> & {tabular_numbers?: () => void}} */
        (div().flex_none().whitespace_nowrap());
      if (typeof digits.tabular_numbers === "function") digits.tabular_numbers();
      return digits.child(text);
    };
    const [leading, trailing] = activityClockParts(value);
    return h_flex().flex_none().items_center().child(field(leading))
      .when(!!trailing, el => el.child(field(trailing)));
  }

  /** @param {{digits: string, approximate: boolean}} clock */
  activityClockLabel({ digits, approximate }) {
    const label = this.clockDigits(digits);
    if (!approximate) return label;
    // Keep the prefix within the content inset without moving the clock's right edge.
    const marker = h_flex().flex_none().min_w(CLOCK_APPROXIMATE_WIDTH).justify_center().items_center()
      .child(div().whitespace_nowrap().child("~"));
    return h_flex().flex_none().items_center().child(marker).child(label);
  }

  /** @param {string} clock @param {{muted: string}} t */
  activityClock(clock, t, row, action = false, surface = undefined, column = this.activity) {
    return renderActivityClock({
      sizingInk: () => this.clockInk(this.clockDigits(clock?.replace(/^~/, "") || "00:00:00"), column).opacity(0),
      slot: (height, sizingInk, overlay) => {
        const slot = h_flex().flex_none().relative().h(height).items_center().child(sizingInk);
        if (overlay) return slot.child(overlay);
        const pending = row && (row.streaming || row.clockPending || ["generating", "queued", "running"].includes(row.status));
        return pending && this.display?.showTimestamps !== false
          ? slot.child(this.skeleton(t, SKELETON_CLOCK_WIDTH).absolute().right_0().top_0()) : slot;
      },
      pill: (visible, right) => this.clockPill(row, clock, t,
        column === this.chat && row?.kind === "tool" && !column.index.has(row.id)
          ? this.clockDigits(visible.digits) : this.activityClockLabel(visible), action, surface, column)
        .absolute().right(right).top_0(),
    }, false, row ? clock : "", this.clockInkHeight(column) + 2 * CLOCK_OUTSET);
  }

  noticeLineHeight() { return Math.ceil(this.bodyRole().lineHeightDip); }

  noticeClock(row, clock, t, fill, firstLine, column = this.activity) {
    const layers = rpcClockLayers(t, this.turnColors(row, t), fill, this.rowIsHighlighted(row));
    return renderActivityClock({
      sizingInk: sample => this.clockInk(this.clockDigits(sample)).opacity(0),
      slot: (height, sizingInk, overlay) => h_flex().flex_none().relative().h(height).items_center()
        .child(sizingInk).child(overlay),
      pill: ({ digits }) => this.clockInk(this.clockDigits(digits)).id(`baseline-${column?.id ?? "activity"}-${row.id}-notice-clock`).absolute().right_0()
        .top((firstLine - this.clockInkHeight()) / 2).text_color(t.muted)
        .when(!!layers.rest, pill => pill.bg(layers.rest)),
    }, false, clock, firstLine);
  }

  /** All Activity rows start with time, fold and content. Nonfoldable rows keep the fold column.
   * @param {string} clock
   * @param {boolean | undefined} open
   * @param {{muted: string}} t
   */
  activityLeading(clock, open, t, row, surface = undefined, disclosure = row?.id, column = this.activity, alignText = false) {
    const baseline = alignText && typeof globalThis.window?.text_baselines === "function";
    const fold = open === undefined ? div().size(TOOL_FOLD_MAJOR).flex_none() : this.activityFold(open, t, disclosure, surface, baseline)
      .id(`baseline-${column?.id ?? "activity"}-${disclosure}-fold`);
    return h_flex().flex_none().when(baseline, el => el.items_baseline()).when(!baseline, el => el.items_center()).gap(CLOCK_TO_FOLD_GAP)
      .child(this.activityClock(clock, t, row, false, surface, column))
      .child(baseline ? fold.self_center() : fold);
  }

  activityStatusDot(color, size, active) {
    return h_flex().size(TOOL_LIGHT_SIZE).flex_none()
      .when(typeof globalThis.window?.text_baselines !== "function", el => el.relative().top(0.667))
      .justify_center().items_center().rounded_full()
      .when(active, el => el.bg(color.slice(0, 7) + "24"))
      .child(div().size(size).rounded_full().bg(color));
  }

  /** @param {ReturnType<typeof div> | ReturnType<typeof v_flex>} child @param {{muted: string}} t */
  activityContinuation(child, t) {
    return h_flex().w_full().min_w(0).items_start().gap(this.activityColumnGap())
      .child(this.activityLeading("", undefined, t))
      .child(v_flex().min_w(0).flex_1().child(child));
  }

  activityColumnGap() { return TOOL_LABEL_GAP; }

  /** @param {number} width @param {boolean} withStatus */
  activityTextWidth(width, withStatus, column = this.activity) {
    const clockWidth = activityClockSample(false).length * this.metaRole(column).sizeDip * AVERAGE_GLYPH_RATIO;
    const status = withStatus ? TOOL_LIGHT_SIZE + TOOL_STATUS_GAP : 0;
    const gutter = CLOCK_TO_FOLD_GAP + TOOL_FOLD_MAJOR + 2 * CLOCK_INK_PAD + this.activityColumnGap();
    return width - clockWidth - gutter - status;
  }

  activityMetricFont() {
    return String(this.type.revision);
  }

  activityMetricGutterProbe(t) {
    const key = this.activityMetricFont();
    if (this.activityMetricGutters.has(key)) return null;
    // Measure the fixed clock/disclosure grid independently of any row. Its
    // width belongs to the font and layout mode, not the last column size.
    return h_flex().absolute().left_0().top_0().w(8192).opacity(0)
      .child(h_flex().id(`rpc-usage-gutter/${key}`).flex_none().gap(this.activityColumnGap())
        .on_size_change(({ width }) => {
          if (width <= 0 || this.activityMetricGutters.get(key) === width) return;
          this.activityMetricGutters.set(key, width);
          this.wake();
        }).child(this.activityLeading("", undefined, t)).child(div().w(0)));
  }

  activityUsageBudget() {
    const width = this.bodyWidth(this.activity);
    const gutter = this.activityMetricGutters.get(this.activityMetricFont());
    return gutter === undefined ? undefined : activityMetricBudget(width * (this.type.zoom), gutter);
  }

  /** Compute a single policy using just rows intersecting the actual viewport, not overscan. */
  showActivityLabels(column) {
    const { rows, starts, scroll } = column;
    const top = scroll.offset().y;
    const bottom = top + (scroll.viewport_size().height || this.height);
    let first = 0, end = rows.length;
    while (first < end) {
      const middle = Math.floor((first + end) / 2);
      if (starts[middle + 1] <= top) first = middle + 1;
      else end = middle;
    }
    const budget = this.activityUsageBudget();
    const font = this.activityMetricFont();
    for (let i = first; i < rows.length && starts[i] < bottom; i++) {
      const row = rows[i];
      if (!this.visibleUsage(row)) continue;
      const measured = this.metricFits.get(row);
      if (budget === undefined || measured?.font !== font || !measured.full.fits(budget)) return false;
    }
    return true;
  }

  activityMetricText() {
    const label = /** @type {ReturnType<typeof div> & {tabular_numbers?: () => void}} */
      (paintRole(div().whitespace_nowrap(), this.metaRole(this.activity)));
    if (typeof label.tabular_numbers === "function") label.tabular_numbers();
    return label;
  }

  /** @param {{id: string}} row @param {{muted: `#${string}`}} t @param {string} usage @param {string} title @param {string} tail */
  collapsedThoughtMetric(row, t, usage, title, tail) {
    const font = this.activityMetricFont();
    let measured = this.thoughtMetricFits.get(row);
    if (measured?.font !== font) {
      const previewFit = new SummaryFit(title || tail);
      const preview = previewFit.source(previewFit.segments.length > 12 ? 12 : -1);
      measured = { font, key: ++this.summaryFitSequence, labels: thoughtUsageLabels(usage), widths: new Map(),
        preview, previewWidth: preview ? undefined : 0 };
      this.thoughtMetricFits.set(row, measured);
    }
    const { labels, widths, key, preview } = measured;
    const zoom = this.type.zoom;
    const available = this.activityUsageBudget() ?? 0;
    const previewReserve = (measured.previewWidth ?? available) + (preview ? (this.activityColumnGap() + 2) * zoom : 0);
    const budget = Math.max(0, available - previewReserve);
    const value = widths.size === labels.length ? fitThoughtUsage(labels, widths, available, previewReserve) : "";
    const id = `rpc-thought-metric-${row.id}/${key}`;
    const probes = h_flex().absolute().left_0().top_0().w(8192).opacity(0);
    if (measured.previewWidth === undefined) {
      probes.child(div().id(`${id}/preview`).flex_none().whitespace_nowrap().italic()
        .when(true, label => {
          const body = this.bodyRole(this.activity);
          return paintRole(label, title ? { ...body, weight: this.type.weights.strong } : body);
        })
        .on_size_change(({ width }) => {
          if (measured.previewWidth !== undefined) return;
          measured.previewWidth = width;
          this.wakeRow(row);
        }).child(preview));
    }
    for (const [index, label] of labels.entries()) {
      if (widths.has(label)) continue;
      probes.child(this.activityMetricText().id(`${id}/${index}`).flex_none()
        .on_size_change(({ width }) => {
          if (widths.has(label)) return;
          widths.set(label, width);
          this.wakeRow(row);
        }).child(label));
    }
    return h_flex().id(id).relative().min_w(0).flex_none().max_w(budget / zoom).overflow_hidden()
      .text_color(t.muted).tooltip(usage).child(this.activityMetricText().min_w(0).truncate().child(value)).child(probes);
  }

  /** @param {{id: string, usage: string}} row @param {{muted: `#${string}`}} t @param {boolean} [inline] */
  activityMetric(row, t, inline = false) {
    const font = this.activityMetricFont();
    let saved = this.metricFits.get(row);
    if (saved?.font !== font) {
      saved = {
        font, key: ++this.summaryFitSequence, full: new SummaryFit(row.usage),
        numbers: new SummaryFit(row.usage.replace(/^(?:Model usage|Tool usage(?: incl\. nested)?):\s*/, "")),
      };
      this.metricFits.set(row, saved);
    }
    const { full, numbers, key } = saved;
    full.available = numbers.available = this.activityUsageBudget();
    const id = `rpc-metric-${row.id}/${key}`;
    const dropLabel = true;
    const fit = dropLabel ? numbers : full;
    const layout = fit.layout();
    const probes = h_flex().absolute().left_0().top_0().w(8192).opacity(0);
    for (const [kind, measuring, probe] of /** @type {const} */ ([
      ["full", full, -1], ["numbers", numbers, dropLabel ? layout.probe : undefined],
    ])) {
      if (probe === undefined || measuring.widths.has(probe)) continue;
      probes.child(this.activityMetricText().id(`${id}/${kind}/${probe}`).flex_none()
        .on_size_change(({ width }) => {
          if (measuring.widths.has(probe)) return;
          measuring.widths.set(probe, width);
          this.wakeRow(row);
        }).child(measuring.source(probe)));
    }
    return h_flex().id(id).min_w(0).when(!inline, el => el.flex_1()).relative().overflow_hidden().items_center()
      .text_color(t.muted).tooltip(row.usage).accessibility_label(row.usage)
      .child(this.activityMetricText().min_w(0).flex_1().truncate().child(layout.text)).child(probes);
  }

  responseUsageMetric(row, t) {
    this.responseUsageRows ??= new WeakMap();
    let metricRow = this.responseUsageRows.get(row);
    if (!metricRow) {
      metricRow = { ...row, usage: row.responseUsage };
      this.responseUsageRows.set(row, metricRow);
    }
    return this.activityMetric(metricRow, t, true);
  }

  activityFold(open, t, id, surface, centered = false) {
    const control = `rpc-disclosure-${id}`;
    const hovered = this.turnHover.owns("header", id) || this.turnHover.owns("clock", id) || this.turnHover.owns("action", control);
    const color = rpcFoldChevronColor(t, surface, hovered);
    return rpcFold({ h_flex, svg }, open, color, centered);
  }

  reasoningCard(column, row, t, fill, restingTint) {
    const clock = this.visibleClock(row);
    const timeLabel = clock ? `Message time ${clock}` : "Message time unknown";
    const open = !this.closedReasoning.has(row.id);
    const width = Math.max(1, this.bodyWidth(column) - 2 * BLOCK_INSET);
    const expanded = open ? rpcCardSurface(t, t.raised ?? t.surface, restingTint) : fill;
    const surface = this.headerSurface(row, t, expanded);
    const jump = this.canGoTo(row, "clock");
    const leading = this.activityLeading(clock, open, t, jump && clock ? undefined : row, surface, row.id);
    const heading = h_flex().w_full().min_w(0).items_center().gap(this.activityColumnGap()).child(leading);
    const usage = this.visibleUsage(row);
    const color = rpcReasoningColor(t, surface);
    if (usage) heading.child(this.activityMetric(row, t, true));
    else if (row.usagePending && this.display?.showModelUsage === true) heading.child(this.skeleton(t, SKELETON_USAGE_WIDTH));
    heading.child(h_flex().min_w(0).items_center().gap(2).text_color(color)
      .child(paintRole(div().min_w(0).truncate(), this.metaRole(column)).child("Reasoning"))
      .child(rpcFold({ h_flex, svg }, open, rpcFoldChevronColor(t, surface))));

    const action = open ? "Show fewer lines" : "Show full text";
    const responseUsage = usage?.replace(/^Model usage:/, "Model usage for this response:");
    const disclosureLabel = [action, timeLabel, responseUsage].filter(Boolean).join(" · ");
    const header = this.toolFocus(Button.new(`rpc-fold-reasoning-${row.id}`).h(this.toolHeight())
      .flex_1().min_w(0).justify_start().rounded(TOOL_RADIUS).cursor_pointer().text_color(t.muted)
      .hover(el => el.text_color(t.foreground)).accessibility_label(disclosureLabel)
      .on_click(() => {
        this.toggleDisclosure(column, row);
        this.wake();
      }).child(heading), row, t);
    const card = v_flex().id(`rpc-reasoning-card-${row.id}`).relative().w_full().min_w(0).overflow_x_hidden()
      .when(open, el => el.bg(expanded).rounded(TOOL_RADIUS));
    const firstLine = h_flex().relative().w_full().min_w(0).items_center();
    if (surface && surface !== expanded) firstLine.child(this.activityBand(surface));
    firstLine.child(header);
    if (jump) firstLine.child(h_flex().absolute().left_0().top_0().h(this.toolHeight())
      .items_center().child(this.activityClock(clock, t, row, true, surface)));
    const controls = this.activityActions(row, t, surface, open, true);
    if (controls) firstLine.child(controls);
    card.child(open ? firstLine : this.watchTurnPointer(firstLine, row, "header", row.id, true));
    if (open) {
      const codeSurface = rpcMarkdownCodeSurface(t, expanded ?? t.background);
      const body = thoughtMarkdown(TextView, `rpc-thought-markdown-${row.id}`, row.text, {
        type: this.type, width, color, html: row.thoughtHtml,
        codeSurface, codeColor: rpcReasoningColor(t, codeSurface),
      });
      card.child(div().id(`rpc-reasoning-body-${row.id}`).w_full().min_w(0).pl(CLOCK_INK_PAD).pr(CLOCK_INK_PAD).pb(BLOCK_INSET).overflow_x_hidden()
        .child(row.placeholder ? this.skeleton(t, SKELETON_BODY_WIDTH) : body));
    }
    return open ? this.watchTurnPointer(card, row, "header") : card;
  }

  activityExpanded(row) {
    return row.kind === "reasoning" ? !this.closedReasoning.has(row.id) : this.expanded.has(row.id);
  }

  toggleDisclosure(column, row) {
    const section = row.kind === "reasoning" ? this.closedReasoning : this.expanded;
    const followingTail = column !== this.activity && column.follow && nearEnd(column.scroll);
    column.anchor = undefined;
    if (!followingTail) this.setColumnFollow(column, false);
    column.pendingScroll = true;
    if (section.has(row.id)) section.delete(row.id); else section.add(row.id);
    if (followingTail) this.scrollEnd(column);
    if (column !== this.activity) return;

    const index = column.index.get(row.id);
    const before = column.starts[index];
    const offset = column.scroll.offset().y;
    this.rebuildPositions(column);
    // Keep the toggled header in place when the preceding gap grows or shrinks.
    const shift = column.starts[index] - before;
    if (shift) this.scrollColumnTo(column, Math.max(0, offset + shift));
  }


  headerSurface(row, t, parent, hovered = this.turnHover.highlightsRow(row)) {
    if (this.rowIsLanding(row)) return rpcReplySurface(t, parent);
    return hovered ? rpcActivityBandSurface(t, parent, this.activityExpanded(row)) : parent;
  }

  callLabelContext(t, surface, width, column = this.activity) {
    const body = this.bodyRole(column), code = this.codeRole();
    const meta = this.metaRole(column);
    const title = { ...body, weight: this.type.weights.strong };
    const toolHint = code;
    const toolName = this.activity ? title : code;
    return { theme: t, toolSurface: surface, width, fontFamily: body.family, fontSize: body.sizeDip,
      monoFamily: code.family, monoSize: code.sizeDip, toolHint, toolName,
      metaRole: meta, sectionRole: this.activity ? title : body,
      textBaselines: typeof globalThis.window?.text_baselines === "function",
      boldWeight: this.activity ? title.weight : this.type.weights.label,
      showDuration: this.display?.showToolDurations !== false,
      callHeight: this.toolHeight(),
      paintCallStatus: (color, size, active, strong) => this.activityStatusDot(strong ? rpcSignalColor(t, color) : rpcStatusColor(t, color), size, active),
      paintCallSummary: (row, width, inlineUsage) => this.activitySummary(row, toolHint, t.muted, width, inlineUsage, column === this.chat),
    };
  }

  /** Only a live flow can relabel a transcript row, and only its exact tool call owns that state. */
  shownAskRow(row) {
    if (row.kind !== "tool" || row.name !== "ask_user" || !row.callId || this.askForm.stale) return undefined;
    const flow = this.asks.get(`tool:${row.callId}`);
    if (!flow || flow.toolCallId !== row.callId || this.askForm.finished.has(flow.flowId)) return undefined;
    // Activity no longer has a single selected form: every live question has its own peek.
    const open = !!this.activity || this.askForm.flow()?.flowId === flow.flowId;
    const askStatus = flow.background && this.asks.aside ? "aside" : !open ? "queued"
      : !this.activity && this.panelFolded ? "Waiting for your answer" : flow.background ? "waiting" : "reply required";
    return { ...row, askStatus, status: open ? "running" : "queued", hint: flow.title ?? "Questions" };
  }

  /** `shown` is the row as the label reads it: the same call, with the state of the terminals it started (rpc-terminal-rows.js). */
  activityHeader(row, open, width, t, surface, endInset = 0, shown = row, column = this.activity, inWork = false) {
    const clock = this.visibleClock(row);
    const jump = this.canGoTo(row, "clock", column);
    const leading = this.activityLeading(clock, open, t, jump && clock ? undefined : row, surface, row.id, column, true);
    // The controls live beside the name, not beside the full disclosure.
    const actionWidth = this.activityActionWidth(row);
    const showActions = open || this.activityControlsVisible(row);
    const reserved = actionWidth ? actionWidth + endInset : 0;
    // Keep metric wrapping stable. At rest only the argument can use the
    // action lane; on hover or focus it is measured with the lane removed.
    const firstLineEndInset = column === this.chat || inWork ? (2 + Number(!!this.terminalLink(row))) * ACTION_HEIGHT + endInset : showActions ? reserved : 0;
    const firstLineActionOverlay = column === this.chat || inWork ? 0 : showActions ? 0 : reserved;
    const available = this.activityTextWidth(width, false, column);
    const ctx = { ...this.callLabelContext(t, surface, available, column), firstLineEndInset, firstLineActionOverlay,
      baselineProbeId: `baseline-${column.id}-${row.id}-${inWork ? "work-" : ""}call`,
      paintCallSummary: (shownRow, summaryWidth, inlineUsage) => this.activitySummary(shownRow,
        this.codeRole(), t.muted, summaryWidth, inlineUsage, column === this.chat,
        `baseline-${column.id}-${row.id}-${inWork ? "work-" : ""}call`),
      singleLine: shown.askStatus !== "Waiting for your answer", hideCallStatus: true,
      paintCallNamePlaceholder: row.placeholder ? () => this.skeleton(t, SKELETON_TOOL_WIDTH) : undefined,
      paintResponseUsage: this.display?.showModelUsage === true ? (row.responseUsage
        ? () => this.responseUsageMetric(row, t) : row.usagePending ? () => this.skeleton(t, SKELETON_USAGE_WIDTH) : undefined) : undefined };
    const height = callLabelHeight(shown, ctx);
    const content = h_flex().w_full().min_w(0).h(height).flex_none()
      .when(ctx.textBaselines, el => el.items_baseline()).when(!ctx.textBaselines, el => el.items_start())
      .gap(this.activityColumnGap())
      .child(ctx.textBaselines ? leading : h_flex().h(ctx.callHeight).flex_none().items_center().child(leading))
      .child(paintCallLabel({ div, h_flex, v_flex }, shown, ctx));
    const active = ["generating", "queued", "running"].includes(row.status);
    const start = clock?.startsWith("~") ? `Approximate call time ${clock.slice(1)}`
      : clock ? `${row.startSource === "observed" ? "Start observed live" : "Started"} at ${clock}`
      : active && row.status !== "running" ? "Not started" : "Start time unknown";
    return { label: callDisclosureLabel(shown, open, ctx.showDuration) + " · " + start,
      clock: jump ? clock : "", height, content };
  }

  errorCard(column, row, t, fill) {
    const open = this.expanded.has(row.id);
    const surface = rpcToolErrorSurface(t, fill ?? t.background);
    const details = row.truncated ? this.errorDetails.get(row.id) : undefined;
    const title = errorTitle(row.text);
    const card = v_flex().w_full().min_w(0).rounded(BUBBLE_RADIUS).bg(surface).px(CARD_INSET).py(CARD_INSET);
    const header = h_flex().w_full().min_w(0).items_center().gap(PART_GAP);
    header.child(Button.new(`rpc-error-${row.id}`).flex_1().min_w(0).cursor_pointer().justify_start()
      .accessibility_label(`${open ? "Collapse" : "Expand"} error details`)
      .focus(style => style.border_2().border_color(t.accent))
      .on_click((_event, cx) => {
        this.toggleDisclosure(column, row);
        if (!open && row.truncated && (!this.errorDetails.has(row.id) || this.errorDetails.get(row.id)?.error)) {
          this.errorDetails.set(row.id, { loading: true });
          cx.spawn(async () => {
            try { this.errorDetails.set(row.id, { text: await this.copySource(row) }); }
            catch (error) { this.errorDetails.set(row.id, { error: error.message }); }
            this.wakeRow(row);
          });
        }
        this.wakeRow(row);
      })
      .child(h_flex().w_full().min_w(0).items_center().gap(PART_GAP)
        .child(rpcFold({ h_flex, svg }, open, rpcFoldChevronColor(t, surface)))
        .child(div().min_w(0).truncate().tooltip(title).child(title))));
    if (row.errorCount > 1) header.child(div().flex_none().text_color(t.muted).child(`×${row.errorCount}`));
    const clock = this.visibleClock(row) || messageClock(row.timestamp);
    if (clock) header.child(div().flex_none().text_color(t.muted).child(clock));
    if (this.display?.showCopyButtons !== false) header.child(this.copyButton(row, t, surface));
    card.child(header);
    if (open) {
      const body = details?.loading ? "Loading error details…" : details?.error ? `Could not load error details: ${details.error}` : details?.text ?? row.text;
      const occurrences = row.errorOccurrences?.map(occurrence =>
        this.visibleClock({ kind: row.kind, ...occurrence }) || messageClock(occurrence.timestamp) || "Time unavailable");
      const text = occurrences ? `Occurrences:\n${occurrences.join("\n")}\n\n${body}` : body;
      const view = TextView.html(`rpc-error-detail-${row.id}`, plainHtml(text)).selectable(true).scrollable(false);
      card.child(div().pt(PART_GAP).child(this.activity ? textTypography(view, { body: this.bodyRole(column) }) : this.paintBody(view, column)));
    }
    return card;
  }

  watchChatHeaderHover(content, row) {
    return div().id(`chat-header-hover-${row.id}`).w_full().min_w(0).on_hover(active => {
      const next = active ? row.id : this.chatToolHover === row.id ? undefined : this.chatToolHover;
      if (next !== this.chatToolHover) { this.chatToolHover = next; this.chatControlsRevision++; this.wakeRow(row); }
    }).child(content);
  }

  chatToolActions(row, t, column, surface) {
    const actionTheme = { ...t, hover: rpcActionLayers(t, surface).hot };
    const copyId = `chat-tool-copy-${row.id}`;
    const visible = this.chatToolHover === row.id || this.workCopy.open === copyId || this.workCopy.feedback.has(copyId);
    const size = this.chatToolWidths.get(row.id);
    const overflow = size && chatToolNeedsZoom(size.natural, size.available);
    const controls = h_flex().flex_none().items_center();
    if (this.terminalLink(row)) controls.child(Button.new(`chat-terminal-${row.id}`).size(ACTION_HEIGHT).flex_none()
      .rounded(TOOL_RADIUS).cursor_pointer().opacity(visible ? 1 : 0).accessibility_label("Open terminal").tooltip("Open terminal")
      .hover(el => el.bg(actionTheme.hover)).focus_visible(el => el.opacity(1).border_2().border_color(t.accent))
      .on_click((_event, cx) => {
        cx.stop_propagation();
        const address = this.terminalLink(row);
        if (address) run("terminal.peek", { terminal: address });
      }).child(svg("mods/stereo-view/icons/terminal.svg").size(ICON).text_color(t.muted)));
    if (overflow) controls.child(Button.new(`rpc-chat-tool-zoom-${row.id}`).size(ACTION_HEIGHT).flex_none()
      .rounded(TOOL_RADIUS).cursor_pointer().opacity(visible ? 1 : 0).accessibility_label(`Zoom ${row.name}`)
      .hover(el => el.bg(actionTheme.hover)).on_click((_event, cx) => {
        cx.stop_propagation();
        let fullCommand;
        const read = () => {
          const current = this.receivedTools.get(row.id) ?? row;
          const text = ["generating", "queued", "running"].includes(current.status) ? current.hint ?? "" : fullCommand ?? current.hint ?? "";
          const formats = toolCopyFormats(current.name).map(format => ({ ...format, load: async () => {
            const client = this.client;
            if (!client) throw new Error("This session is disconnected.");
            const parts = toolCopyParts(current.name, await this.workCopy.read(client, current));
            return formatToolCopy(parts, format.id);
          } }));
          return { title: current.name, text, formats };
        };
        this.chatZoom.open(read);
        cx.spawn(async () => {
          try {
            const client = this.client;
            if (!client) return;
            fullCommand = toolCopyParts(row.name, await this.workCopy.read(client, row)).command;
            this.chatZoom.refresh();
          } catch { /* The visible header remains available if the original cannot be read. */ }
        });
      }).child(svg("mods/stereo-view/icons/find.svg").size(12).text_color(t.muted)));
    controls.child(this.workCopy.tool(row, actionTheme, this.bodyRole(column), visible));
    return controls;
  }

  chatToolBlock(row, block, t, column) {
    const { id, title, text, content, ansi } = block;
    const key = `${row.id}/${id}`;
    const formats = toolCopyFormats(row.name).map(format => ({ ...format, load: async () => {
      const client = this.client;
      if (!client) throw new Error("This session is disconnected.");
      const parts = toolCopyParts(row.name, await this.workCopy.read(client, row));
      return formatToolCopy(parts, format.id);
    } }));
    const snapshot = { title, text, ansi, formats };
    this.chatBlockSnapshots.set(key, snapshot);
    const height = this.chatBlockHeights.get(key) ?? 0;
    const showZoom = chatBlockNeedsZoom(height, this.viewportHeight(column));
    const hovered = this.chatBlockHover === key;
    const measured = div().id(`rpc-chat-block-${key}`).relative().w_full().min_w(0)
      .on_hover(active => {
        const next = active ? key : this.chatBlockHover === key ? undefined : this.chatBlockHover;
        if (next !== this.chatBlockHover) { this.chatBlockHover = next; this.chatControlsRevision++; this.wakeRow(row); }
      })
      .on_size_change(({ height }) => {
        const next = height / (this.type.zoom || 1);
        if (this.chatBlockHeights.get(key) === next) return;
        this.chatBlockHeights.set(key, next);
        this.chatControlsRevision++;
        this.wakeRow(row);
      }).child(content);
    if (showZoom && hovered) measured.child(Button.new(`rpc-chat-block-zoom-${key}`).absolute().right_0().top_0()
      .size(ACTION_HEIGHT).flex_none().rounded(TOOL_RADIUS).cursor_pointer().accessibility_label(`Zoom ${title}`)
      .hover(el => el.bg(t.hover)).on_click((_event, cx) => {
        cx.stop_propagation();
        this.chatZoom.open(() => this.chatBlockSnapshots.get(key) ?? snapshot);
      }).child(svg("mods/stereo-view/icons/find.svg").size(12).text_color(t.muted)));
    return measured;
  }

  toolFieldBlock(row, block, ctx, t, column) {
    const { id, title, text, content, header, field, section, inline } = block;
    const key = `${column === this.chat ? "chat" : "activity"}/${row.id}/${id}`;
    const copyId = `rpc-tool-field-copy-${key}`;
    const load = async () => {
      if (!this.client) throw new Error("This session is disconnected.");
      return collectToolCopy(offset => this.client.request("copy-tool", { ...(ctx.requestTool ?? { id: row.id }), field, offset }));
    };
    const previous = this.chatBlockSnapshots.get(key);
    const snapshot = { title, text: previous?.preview === text ? previous.text : text, preview: text,
      formats: [{ id: "field", label: "Copy", load }] };
    this.chatBlockSnapshots.set(key, snapshot);
    const hovered = this.chatBlockHover === key;
    const box = div().id(`rpc-tool-field-${key}`).relative().w_full().min_w(0)
      .on_hover(active => {
        const next = active ? key : this.chatBlockHover === key ? undefined : this.chatBlockHover;
        if (next !== this.chatBlockHover) { this.chatBlockHover = next; this.chatControlsRevision++; ctx.wake(); }
      }).when(!section && !inline, el => el.child(div().w_full().min_w(0).h(24).flex().items_center().pr(2 * 22 + PANEL_INSET)
        .when(!!header, el => el.child(header))))
      .child(content);
    if (hovered) {
      const actionTheme = { ...t, hover: rpcActionLayers(t, t.hover).hot };
      const copy = this.workCopy.icon(copyId, actionTheme, true, `Copy ${title}`)
        .on_click((_event, cx) => { cx.stop_propagation(); this.workCopy.copy(copyId, load, cx); });
      const zoom = Button.new(`rpc-tool-field-zoom-${key}`).size(22).flex_none().rounded(6).cursor_pointer()
        .accessibility_label(`Zoom ${title}`).tooltip(`Zoom ${title}`).text_color(t.muted)
        .hover(el => el.bg(actionTheme.hover).text_color(t.foreground))
        .focus(el => el.border_2().border_color(t.accent)).on_click((_event, cx) => {
          cx.stop_propagation();
          this.chatZoom.open(() => this.chatBlockSnapshots.get(key) ?? snapshot);
          cx.spawn(async () => {
            try {
              const full = await load();
              const current = this.chatBlockSnapshots.get(key);
              if (current?.preview === text) { current.text = full; this.chatZoom.refresh(); }
            } catch { /* The visible preview remains available when the original cannot be read. */ }
          });
        }).child(svg("mods/stereo-view/icons/find.svg").size(12));
      // The field box is attached to the panel, not its label or section spacing.
      if (inline) {
        const plate = toolHoverSurface(t, block.surface ?? ctx.toolSurface ?? t.surface);
        box.child(h_flex().absolute().right(PANEL_INSET).top_0().bottom_0().items_center()
          .child(paintOverflowFade(plate, false).w(PANEL_INSET).h(22))
          .child(h_flex().rounded(6).bg(plate).child(zoom).child(copy)));
      } else {
        box.child(h_flex().absolute().right(PANEL_INSET).top(1)
          .rounded(6).bg(t.hover).child(zoom).child(copy));
      }
    }
    return box;
  }

  // Paint a tool in its owning column; presentation can be selected independently.
  toolRow(column, row, t, { width, fill, ctx, mono, activityRow, inWork = false, onSelect }) {
    const open = !onSelect && this.expanded.has(row.id);
    const chatAsk = this.activity && !activityRow && !!row.askStatus;
    const chatAskCopy = chatAsk && this.display?.showCopyButtons !== false;
    const toolSlot = open ? this.tools.get(row.id) : undefined;
    const tool = toolSlot?.data;
    const showToolBody = !!tool || !!toolSlot && Date.now() >= toolSlot.showLoadingAt;
    const typed = tool?.originalCopy === true;
    const shown = (activityRow && this.shownAskRow(row)) || shownRow(row, this.terminals);
    const failed = row.status === "failed" || shown.status === "failed";
    const base = activityRow ? fill ?? t.background : t.surface;
    const expandedSurface = failed ? rpcToolErrorSurface(t, base)
      : activityRow ? base : typed ? toolCardSurface(t, base) : base;
    const headerBase = open || failed ? expandedSurface : fill;
    const typedHeader = typed && activityRow;
    const compactToolCard = activityRow && this.activityTextWidth(width, false, column) < NARROW_ACTIVITY_BODY_MIN;
    const copyEnd = detailActionEnd(compactToolCard);
    const bodyEndInset = compactToolCard ? PANEL_INSET - BLOCK_INSET : CARD_INSET;
    // The band bleeds beyond the row; align the visible action ink with the
    // clock's left padding rather than the indented detail-body copy column.
    const actionInset = -NESTED_HOVER_INSET;
    // Only a control in the actual header may keep that header lit.
    const headerActionHot = typedHeader && (this.turnHover.owns("action", `rpc-jump-${row.id}`) ||
      this.turnHover.owns("action", `rpc-copy-${row.id}`));
    const headerSurface = activityRow ? this.headerSurface(row, t, headerBase,
      this.turnHover.highlightsRow(row) || headerActionHot) : headerBase;
    const headerHot = headerSurface !== headerBase;
    const activity = activityRow ? this.activityHeader(row, open, width, t, headerSurface, actionInset, shown, column, inWork) : undefined;
    const legacyLabel = activity ? undefined : { ...this.callLabelContext(t, headerSurface,
      width - ICON - TOOL_LABEL_GAP - (chatAskCopy ? ACTION_HEIGHT : 0), column), hideCallStatus: true };
    const label = activity?.label ?? callDisclosureLabel(row, open, legacyLabel.showDuration);
    const card = v_flex().w_full().min_w(0).relative()
      .when(open || failed || shown.askStatus === "Waiting for your answer", el => el.rounded(TOOL_RADIUS))
      .when(shown.askStatus === "Waiting for your answer", el => el.bg(t.hover))
      .when(failed || (open && !activityRow), el => el.bg(expandedSurface));
    const header = h_flex().w_full().min_w(0).items_start().relative();
    if (headerHot) header.child(this.rowActionBand(headerSurface,
      open ? -ACTIVITY_BAND_RISE : 0, open ? ACTIVITY_BAND_RISE : 0));
    header.child(Button.new(`rpc-tool-${row.id}`).flex_1().min_w(0).h(activity?.height ?? callLabelHeight(row, legacyLabel)).justify_start()
      .when(typedHeader, el => el.ml(-TOOL_HEADER_RING_GUTTER).pl(TOOL_HEADER_RING_GUTTER))
      .when(!activity, el => el.px(PART_GAP)).rounded(TOOL_RADIUS)
      .cursor_pointer().hover(style => style.text_color(t.foreground))
      .when(!activity, button => button.hover(style => style.bg(t.hover).text_color(t.foreground)))
      .when(!!activity, button => this.toolFocus(button.text_color(t.dim ?? t.muted), row, t))
      .when(!!chatAsk, button => this.keyboardFocus(this.trackActivityControl(button, `rpc-disclosure-${row.id}`),
        row.id, style => style.border_2().border_color(t.accent)))
      .when(!activity && !chatAsk, button => button.focus(style => style.border_2().border_color(t.accent)))
      .accessibility_label(label)
      .on_click((_event, cx) => {
        if (onSelect) { cx.stop_propagation(); onSelect(row.id); return; }
        if (activityRow && this.panelFolded && this.shownAskRow(row) && this.askForm.flow()?.toolCallId === row.callId) {
          this.unfoldPanel();
          return;
        }
        this.toggleDisclosure(column, row);
        if (!open && this.client && !this.client.closed) this.fetch(this.tools, row, "tool");
        this.syncVisible();
        this.wake();
      }).child(activity?.content ?? h_flex().w_full().items_start().gap(this.activityColumnGap())
        .child(h_flex().h(this.toolHeight()).flex_none().items_center()
          .child(rpcFold({ h_flex, svg }, open, rpcFoldChevronColor(t, headerSurface))))
        .child(paintCallLabel({ div, h_flex, v_flex }, row, legacyLabel))));
    if (activity?.clock) header.child(h_flex().absolute().left_0().top_0().h(this.toolHeight())
      .items_center().child(this.activityClock(activity.clock, t, row, true, headerSurface, column)));
    const typedCtx = {
      ...ctx, ...this.callLabelContext(t, expandedSurface, width, column),
      markdownParent: activityRow || failed ? expandedSurface : ctx.markdownParent,
      hideCallStatus: true, narrowSpecialty: compactToolCard, copyEnd,
      chatWrap: column === this.chat && activityRow,
      chatTerminalMetrics: id => this.chatTerminalWidths.get(`${id}/${this.type.revision}`),
      setChatTerminalMetric: (id, field, value) => {
        const key = `${id}/${this.type.revision}`;
        let metrics = this.chatTerminalWidths.get(key);
        if (!metrics) this.chatTerminalWidths.set(key, metrics = {});
        if (!(value > 0) || metrics[field] === value) return;
        metrics[field] = value;
        this.chatControlsRevision++;
        this.wakeRow(row);
      },
      chatBlock: block => this.chatToolBlock(row, block, t, column),
      fieldBlock: (block, fieldCtx, fieldRow = row) => this.toolFieldBlock(fieldRow, block, fieldCtx, t, column),
      paintSpecialtyFold: (expanded, hot, surface) => rpcFold({ h_flex, svg }, expanded, rpcFoldChevronColor(t, surface, hot)),
      monoFamily: mono, toolSurface: expandedSurface, copyClient: this.client, wake: () => this.wakeRow(row),
      revealToolSection: () => {
        // Keep the new lines where the disclosure was, not at the moved button.
        this.setColumnFollow(column, false);
        column.pendingScroll = true;
        const i = column.index.get(row.id) ?? column.rows.findIndex(owner => owner.chatParts?.some(part => part.memberIds?.includes(row.id)));
        if (i < 0) return;
        const reveal = { id: column.rows[i].id, at: column.scroll.offset().y - column.starts[i], before: column.measured[i] };
        column.toolReveal = reveal;
        this.cx.timer.after(500, () => {
          if (column.toolReveal === reveal) column.toolReveal = undefined;
        });
      },
      overflowScrolls: this.toolScrolls,
      detailState: this.detailState,
      detailGripAppearance: (surface, phase) => {
        if (phase === "rest") return { ink: rpcActionColor(t) };
        if (phase === "block") return; // The middle step is relative to the particular content plate.
        const { hot, down } = rpcActionLayers(t, surface, true);
        return { ink: rpcPlatedActionColor(t, hot, false, true), fill: phase === "drag" ? down : hot };
      },
      beforeDetailResize: () => { this.setColumnFollow(column, false); column.pendingScroll = true; this.detailResizeRow = row; },
      focusDetailGrip: (grip, id, ring) => this.trackActivityControl(this.keyboardFocus(grip, id, ring), id),
      paintOverflowFade,
      imageFocus: this.toolImageFocus,
      openImage: (bitmap, key) => {
        if (!openToolImage(bitmap, this.assets.get(bitmap.id))) return;
        this.toolImageFocus.open(row.id, key);
        this.wakeRow(row);
      },
      copyAction: ({ id, icon, caption, feedbackTint, copying, onClick, appearance }) => {
        const actionTheme = appearance?.theme ?? t;
        const actionSurface = appearance?.hoverSurface ?? appearance?.surface ?? headerSurface ?? headerBase;
        const button = Button.new(id).size(ACTION_HEIGHT).flex_none().rounded(TOOL_RADIUS)
          .cursor_pointer().accessibility_label(caption).disabled(copying).on_click(onClick)
          .child(this.actionWell(icon, actionTheme, id, actionSurface, feedbackTint, typedHeader));
        return this.pressAction(this.keyboardFocus(button, id, style => style.border_2().border_color(actionTheme.accent)), id, row);
      },
    };
    const controls = activity && (column === this.chat || inWork) ? this.chatToolActions(row, t, column, headerSurface)
      : activity ? this.activityActions(row, t, headerSurface, open, false, column)
      : chatAskCopy ? this.copyButton(row, t, headerSurface, true) : null;
    if (controls) header.child(h_flex().absolute().top_0().right(actionInset).h(this.toolHeight()).items_center().child(controls));
    const chatHeaderHover = content => activity && (column === this.chat || inWork)
      ? this.watchChatHeaderHover(content, row) : content;
    if (typedHeader) {
      const strips = v_flex().w_full().min_w(0).relative().pb(TOOL_HEADER_FOCUS_INSET);
      strips.child(header);
      card.child(chatHeaderHover(this.watchTurnPointer(strips, row, "header", row.id, false, column === this.chat)));
    } else {
      card.child(chatHeaderHover(activity ? this.watchTurnPointer(header, row, "header", row.id, !open, column === this.chat) : header));
    }
    if (activity && this.visibleUsage(row)) {
      card.child(this.activityContinuation(this.activityMetric(row, t), t));
    }
    if (open && showToolBody) {
      const paintBody = detailWidth => renderTypedToolBody(
        { AnsiRows, Scrollbar, Button, div, h_flex, v_flex, TextView, svg }, row, tool,
        { ...typedCtx, width: Math.max(1, detailWidth) });
      if (activity) {
        card.child(paintActivityToolBody({ div }, width, bodyEndInset, TOOL_BODY_END_INSET, paintBody));
      } else {
        card.child(div().pl(TOOL_INSET).pr(CARD_INSET).pb(CARD_INSET).pt(DETAIL_DISCLOSURE_GAP)
          .child(paintBody(width - TOOL_INSET - CARD_INSET)));
      }
    }
    return card;
  }

  askCardsForWork(work) {
    const cards = [];
    for (const member of work.members) {
      if (member.kind !== "tool" || member.name !== "ask_user" || !member.callId) continue;
      const flow = [...this.askCards.values()].find(item => item.toolCallId === member.callId);
      const result = member.result?.details;
      const saved = result?.cancelled === false && Array.isArray(result.questions) && result.answers && typeof result.answers === "object";
      const outcome = flow && (this.asks.closed.get(flow.flowId)?.outcome ?? this.askForm.finished.get(flow.flowId));
      if (outcome === "cancelled" || (!flow && !saved)) continue;
      cards.push({ id: flow?.flowId ?? `tool:${member.callId}`, title: flow?.title ?? result?.title ?? member.args?.title ?? "Questions",
        questionCount: flow?.questions.length ?? result.questions.length, answered: !!(saved || outcome === "answered") });
    }
    return cards;
  }

  row(column, row, t) {
    const { zoom, revision } = this.type;
    if (row.kind === "startup") {
      return h_flex().w_full().min_w(0).justify_center().px(INSET)
        .child(div().w_full().min_w(0).max_w(MAX_TRANSCRIPT_WIDTH + (this.activity ? 2 * BLOCK_INSET : 0))
          .on_size_change(size => this.measure(column, row, size.height / zoom, revision))
          .child(this.startup.render(t, this.metaRole(column).sizeDip, this.splitStorage, row.empty)));
    }
    const width = this.bodyWidth(column);
    const { family: ui, sizeDip: uiSize } = this.bodyRole(column);
    const code = this.codeRole();
    const { family: mono, sizeDip: monoSize } = code;
    const unifiedTypography = !!this.activity;
    const colors = this.turnColors(row, t);
    const onMessage = (row.kind === "user" && !row.pendingSend) || row.kind === "assistant";
    let fill = colors.fill;
    if (onMessage || row.kind === "extension-notice") {
      if (this.rowIsLanding(row)) fill = rpcReplySurface(t, fill);
    }
    const bubbleColor = unifiedTypography && onMessage ? rpcBubbleSurface(t, row.turn ?? 0, row.kind, this.display ?? {}) : undefined;
    const ctx = { theme: t, scale: zoom, fontSize: uiSize, fontFamily: ui,
      ...(unifiedTypography ? { type: this.type, markdownCategory: column === this.activity ? "activity" : "chat" } : {}),
      unifiedTypography, inlineCode: unifiedTypography, codeRole: code, monoSize, codeSize: monoSize, markdownParent: bubbleColor ?? fill ?? t.background,
      width, gap: GAP, toolGap: unifiedTypography ? TOOL_SECTION_GAP : GAP, partGap: PART_GAP, richPartGap: RICH_PART_GAP,
      ...(column === this.chat && this.activity ? { replyBlockActions: (view, key) =>
        this.replyBlockActions.attach(view, key, t, this.bodyRole(column)) } : {}),
      replyImage: (bitmap, w, h, alt, tooltip) => this.image(bitmap, w, h, alt, t, tooltip),
      drawDiagram: (path, w, h, label) => div().w(w).h(h).flex_none().role("image").accessibility_label(label).child(image(path).size_full()) };
    const actions = onMessage ? this.messageActions(row, t, fill) : null;
    // Measure the natural content, never the outer virtual slot or the opposite panel.
    // Width is part of the measurement key, not of the retained text view's identity.
    const probe = div().id(`rpc-row-size-${row.id}/${width}/${revision}`).absolute().inset_0()
      .on_size_change(size => {
        if (width === this.bodyWidth(column)) this.measure(column, row, size.height / zoom, revision);
      });
    // Every ancestor of a retained TextView needs an identity independent of SpecId.
    const content = this.paintBody(v_flex().id(`rpc-row-content-${row.id}`).relative().w_full().min_w(0).overflow_x_hidden().flex_none().gap(PART_GAP), column)
      .child(probe);
    const headerHeight = row.kind === "delivery" || row.kind === "reasoning" || row.kind === "tool" ||
      row.kind === "send-receipt" || row.kind === "extension-notice" || isErrorRow(row) ? 0 : this.messageHeaderHeight(row);
    if (headerHeight) content.child(this.messageHeader(row, t, fill));
    // Expanded Activity cards belong to the resting turn. An unrelated hover
    // can tint the turn behind them without re-tinting the cards themselves.
    const restingTint = colors.tint;
    if (row.kind === "send-receipt") {
      content.child(this.sendActivityRow(row, t, fill));
    } else if (row.kind === "delivery") {
      content.child(this.deliveryRow(column, row, t, fill, restingTint));
    } else if (row.kind === "tool") {
      content.child(this.toolRow(column, row, t, { width, fill, ctx, mono, activityRow: column === this.activity }));
    } else if (row.kind === "reasoning") {
      if (this.usageOnlyRow(row)) {
        const clock = this.visibleClock(row);
        const jump = this.canGoTo(row, "clock");
        content.child(h_flex().relative().h(this.toolHeight()).w_full().min_w(0).items_center().gap(this.activityColumnGap())
          .child(this.activityLeading(clock, undefined, t, jump && clock ? undefined : row, fill, row.id))
          .child(this.activityMetric(row, t))
          .when(jump, el => el.child(h_flex().absolute().left_0().top_0().h(this.toolHeight())
            .items_center().child(this.activityClock(clock, t, row, true, fill)))));
      } else content.child(this.reasoningCard(column, row, t, fill, restingTint));
    } else if (isErrorRow(row)) {
      content.child(this.errorCard(column, row, t, fill));
    } else if (row.kind === "extension-notice") {
      const firstLine = this.noticeLineHeight();
      const clock = this.visibleClock(row);
      const copy = this.display?.showCopyButtons === false ? null
        : this.copyButton(row, t, fill, this.activityControlsVisible(row));
      const notice = renderNotice(row, { t, firstLine, copy, probe: `baseline-${column.id}-${row.id}-notice`,
        textRole: view => this.activity ? textTypography(view, { body: this.bodyRole(column) }) : this.paintBody(view, column),
        clock: clock ? this.noticeClock(row, clock, t, fill, firstLine, column) : null });
      content.child(this.watchTurnPointer(notice, row, "header"));
    } else if (row.kind === "assistant") {
      let bodyIndex = 0;
      const makeBody = () => v_flex().id(`rpc-assistant-body-${row.id}${bodyIndex++ ? `-${bodyIndex}` : ""}`).w_full().min_w(0).gap(PART_GAP)
        .when(!!bubbleColor, el => el.bg(bubbleColor).rounded(BUBBLE_RADIUS).px(CARD_INSET).py(CARD_INSET));
      let body = makeBody();
      let bodyHasParts = false;
      let cardStack;
      const measureWorkParts = column === this.chat && row.chatParts?.some(part => part.kind === "work");
      const addPart = (part, element, target = body) => {
        if (target === body) bodyHasParts = true;
        if (!measureWorkParts) { target.child(element); return; }
        const key = `${row.id}/${part.id}`;
        target.child(div().id(`chat-work-part-size-${key}/${width}/${revision}`).w_full().min_w(0).flex_none()
          .on_size_change(size => {
            if (width !== this.bodyWidth(column) || revision !== this.type.revision) return;
            const height = size.height / zoom;
            const previous = this.workPartHeights.get(key);
            if (previous?.height === height && previous?.width === width && previous?.revision === revision) return;
            this.workPartHeights.set(key, { height, width, revision });
            this.wake();
          }).child(element));
      };
      for (const [partIndex, part] of (row.chatParts ?? row.mergedParts ?? [row]).entries()) {
        if (part.kind === "work") {
          addPart(part, this.paintWork(column, part, t, width - (bubbleColor ? 2 * CARD_INSET : 0), bubbleColor ?? fill, ctx, mono, !!bubbleColor));
          for (const card of this.askCardsForWork(part)) {
            cardStack ??= v_flex().w_full().min_w(0).gap(PART_GAP);
            if (bodyHasParts) cardStack.child(body);
            body = makeBody();
            bodyHasParts = false;
            addPart({ id: `ask-card:${card.id}` }, renderAskCard({
              ...card, onAnswer: () => this.openAsk({ terminal: props()?.terminal, flowId: card.id }),
              t, typography: this.type, icon: (name, color) => this.actionIcon(name, color),
            }), cardStack);
          }
          continue;
        }
        if (part.kind === "communication") {
          addPart(part, this.paintCommunication(column, part, t, width - (bubbleColor ? 2 * CARD_INSET : 0), bubbleColor ?? fill, !!bubbleColor, partIndex === 0));
          continue;
        }
        if (isErrorRow(part)) {
          addPart(part, this.errorCard(column, part, t, bubbleColor ?? fill));
          continue;
        }
        if (part.kind === "extension-notice") {
          const firstLine = this.noticeLineHeight();
          const clock = this.visibleClock(part);
          const surface = bubbleColor ?? fill;
          const copy = this.display?.showCopyButtons === false ? null
            : this.copyButton(part, t, surface, this.activityControlsVisible(part));
          const notice = renderNotice(part, { t, firstLine, copy, probe: `baseline-${column.id}-${part.id}-notice`,
            textRole: view => textTypography(view, { body: this.bodyRole(column) }),
            clock: clock ? this.noticeClock(part, clock, t, surface, firstLine, column) : null });
          addPart(part, this.watchTurnPointer(notice, part, "header"));
          continue;
        }
        if (part.kind !== "assistant") {
          addPart(part, paintRole(div().w_full().min_w(0), this.bodyRole(column)).text_color(t.muted).child(part.text ?? ""));
          continue;
        }
        const data = this.replies.get(part.id)?.data;
        const reply = typeof data?.markdown === "string" && (data.markdown === part.text || !part.streaming) ? data : { markdown: part.text };
        const partBody = !row.chatParts && part.placeholder ? this.skeleton(t, SKELETON_BODY_WIDTH)
          : this.renderReply({ diagrams: this.diagrams }, { id: part.id, m: { replyStreaming: !!part.rich && (!!part.streaming || !part.saved) } }, reply, Math.max(1, width - (bubbleColor ? 2 * CARD_INSET : 0)), ctx, {
            pages: this.livePages && typeof data?.markdown === "string" && reply === data ? this.livePages : undefined,
            headerHeight,
            textKey: part.finishedText ? "finished" : undefined,
            onSize: () => {},
          });
        addPart(part, div().id(`rpc-reply-part-${part.id}`).w_full().flex_none().on_size_change(size => {
          if (width !== this.bodyWidth(column)) return;
          const height = size.height / zoom;
          const previous = this.replyPartHeights.get(part.id);
          if (previous?.height !== height || previous?.width !== width) {
            this.replyPartHeights.set(part.id, { height, width });
            this.wakeRich();
          }
        }).child(partBody));
      }
      if (cardStack) {
        if (bodyHasParts) cardStack.child(body);
        content.child(cardStack);
      } else content.child(body);
      if (actions) content.child(actions);
    } else {
      const key = `rpc-${row.id}`;
      const view = TextView.html(key, plainHtml(this.messageText(row))).selectable(true).scrollable(false);
      const text = this.activity ? textTypography(view, { body: this.bodyRole(column) }) : this.paintBody(view, column);
      if (row.kind === "user") {
        const raised = t.raised ?? t.surface;
        const pending = row.pendingSend;
        const bubble = v_flex().max_w(width * BUBBLE_MAX_FRACTION).rounded(BUBBLE_RADIUS).gap(USER_IMAGE_GAP)
          .when(!pending, el => el.bg(bubbleColor ?? (unifiedTypography ? rpcCardSurface(t, raised, fill) : raised)))
          .when(!!pending, el => this.sendPendingOutline(row, el, t, zoom))
          .px(CARD_INSET).py(CARD_INSET);
        const count = Math.max(0, row.imageCount || 0);
        const files = row.fileAttachments || [];
        const previews = row.queuedPreviews || [];
        if (this.messageText(row) || !(count + files.length + previews.length)) bubble.child(pending ? text.text_color(t.muted) : text);
        for (let index = 0; index < count; index++) {
          bubble.child(this.userImage(row, index, width * BUBBLE_MAX_FRACTION - 2 * CARD_INSET, t));
        }
        for (const preview of previews) {
          const shown = this.composer?.preview(preview.source);
          if (shown?.state === "ready") {
            const size = queuedPreviewHeight(shown, width);
            bubble.child(div().w(size).h(size).flex_none().rounded(USER_IMAGE_RADIUS).overflow_hidden()
              .tooltip(preview.name).child(image(shown.rel).size_full()));
          } else {
            bubble.child(h_flex().h(USER_FILE_HEIGHT).max_w(width * BUBBLE_MAX_FRACTION - 2 * CARD_INSET)
              .items_center().px(USER_FILE_INSET).rounded(USER_FILE_RADIUS).bg(t.surface)
              .child(div().min_w(0).truncate().tooltip(preview.name).child(preview.name)));
          }
        }
        for (const name of files) {
          bubble.child(h_flex().h(USER_FILE_HEIGHT).max_w(width * BUBBLE_MAX_FRACTION - 2 * CARD_INSET)
            .items_center().px(USER_FILE_INSET).rounded(USER_FILE_RADIUS).bg(t.surface)
            .child(div().min_w(0).truncate().tooltip(name).child(name)));
        }
        content.items_end().child(bubble);
        if (unifiedTypography && (pending || row.sendReceipt)) content.child(this.sendMetadata(row, t));
        if (actions) content.child(actions);
      } else {
        content.child(div().when(true, el => paintRole(el, this.metaRole())).text_color(t.muted).child(row.text));
      }
    }
    const index = column.index.get(row.id);
    const activityColumn = column === this.activity;
    const rule = this.turnGap(column, index);
    const { top: topPad, bottom: bottomPad } = this.turnBlockPadding(column, index);
    const mark = colors.line || colors.stripe;
    const markWidth = this.turnStripeWidth();
    const { contentLeft, stripeLeft: markLeft, stripeRight } = rpcTurnStripeGeometry(markWidth, activityColumn);
    const ruleLeft = mark && markWidth ? stripeRight : contentLeft;
    const joined = unifiedTypography && row.turn > 0 && row.turn === column.rows[index + 1]?.turn;
    // Content and stripe own separate paint: the solid mark continues through
    // unpainted row gaps and switches color on the separator.
    const rowHeight = column.sizes[index] - (index === 0 ? GAP : 0);
    const rowGap = this.rowGap(column, index);
    const paintHeight = rowHeight - rule - (joined ? 0 : rowGap);
    const overlap = joined ? TURN_JOIN_OVERLAP : 0;
    const paint = v_flex().id(`rpc-turn-part-${row.id}`).w_full().min_w(0).relative().h(paintHeight)
      .when(!!colors.fill, el => el.child(div().absolute()
        .top_0().bottom(-overlap).left(contentLeft + (activityColumn ? BLOCK_INSET : 0))
        .right(activityColumn ? BLOCK_INSET : 0).bg(colors.fill)))
      .when(!!fill && fill !== colors.fill, el => el.child(this.nestedRowPaint(fill,
        contentLeft + BLOCK_INSET + (activityColumn ? BLOCK_INSET : 0), BLOCK_INSET + (activityColumn ? BLOCK_INSET : 0),
        topPad, bottomPad + (joined ? this.rowGap(column, index) : 0))))
      .child(unifiedTypography
        ? v_flex().id(`rpc-row-inner-${row.id}`).w_full().flex_none().pl(contentLeft + BLOCK_INSET).pr(BLOCK_INSET).pt(topPad).pb(bottomPad).child(content)
        : content);
    if (unifiedTypography && row.turn && this.display?.turns && this.display.turnHover) {
      this.watchTurnPointer(paint, row, "block");
    }
    const slot = v_flex().id(`rpc-row-slot-${row.id}`).relative().flex_none().w_full().min_w(0).h(rowHeight)
      .when(!activityColumn, el => el.w(this.chatColumnWidth(column)))
      .when(rule > 0, el => el.child(div().w_full().h(rule).relative().flex_none()
        .child(div().absolute().left(ruleLeft).right_0().top((rule - TURN_SEPARATOR_THICKNESS) / 2)
          .h(TURN_SEPARATOR_THICKNESS).bg(colors.rule || t.border))))
      .child(paint);
    if (markWidth) {
      const previous = column.rows[index - 1];
      const { previous: beforeRule, current: stripe } = rpcTurnStripeSpans({
        rowHeight, rowGap, separatorHeight: rule, separatorThickness: TURN_SEPARATOR_THICKNESS,
        turn: row.turn ?? 0, previousTurn: previous?.turn, nextTurn: column.rows[index + 1]?.turn,
      });
      const addStripe = (span, color) => {
        if (span && color) slot.child(div().absolute().left(markLeft).top(span.top).w(markWidth).h(span.height).bg(color));
      };
      const prior = beforeRule && previous && this.turnColors(previous, t);
      addStripe(beforeRule, prior && (prior.line || prior.stripe));
      addStripe(stripe, mark);
    }
    return v_flex().id(`rpc-row-root-${row.id}`).w_full().h(column.sizes[index])
      .pl(activityColumn ? this.activityGap() : unifiedTypography ? CHAT_SIDE_INSET : INSET)
      .pr(activityColumn ? this.activityGap() + ACTIVITY_SCROLL_GUTTER : unifiedTypography ? CHAT_SIDE_INSET : INSET)
      .when(index === 0, el => el.pt(GAP)).when(!activityColumn, el => el.items_center())
      .when(unifiedTypography, el => el.overflow_x_hidden()).when(!unifiedTypography, el => el.overflow_hidden())
      .child(slot);
  }

  panelAvailable() {
    return !!this.activity && rpcSplitLayout(this.width, { ...this.splitState, open: true }).canOpen;
  }

  syncPanel() {
    const key = this.dialog?.dialog ? `dialog:${this.dialog.dialog.id}` : undefined;
    if (key === this.panelKey) return;
    const before = this.splitLayout();
    this.panelKey = key;
    this.panelFolded = false;
    this.panelAutoOpen = !!key && !this.splitState.open;
    const after = rpcSplitLayout(this.width, this.panelAutoOpen ? { ...this.splitState, open: true } : this.splitState);
    if (before.open !== after.open) this.animateSplit(before.activityWidth, after.open);
  }

  panelRowTop() {
    if (this.dialog?.dialog) return 0;
    const column = this.activity;
    const callId = this.askForm?.flow()?.toolCallId;
    const index = column?.rows.findIndex(row => row.callId === callId) ?? -1;
    if (index < 0) return 0;
    const top = column.starts[index] - column.scroll.offset().y;
    return Math.max(0, Math.min(Math.max(0, this.height - ACTION_HEIGHT), top));
  }

  animatePanel(folding) {
    const animation = { start: Date.now(), folding, rowTop: this.panelRowTop(), key: this.panelKey };
    this.panelAnimation = animation;
    const frame = () => {
      if (this.panelAnimation !== animation) return;
      if (Date.now() - animation.start >= 300) this.panelAnimation = undefined;
      else this.cx.timer.after(16, frame);
      this.wake();
    };
    this.cx.timer.after(16, frame);
  }

  foldPanel() {
    this.animatePanel(true);
    this.panelFolded = true;
    this.wake();
  }

  unfoldPanel() {
    this.animatePanel(false);
    this.panelFolded = false;
    this.wake();
  }

  panelMotion(t, split) {
    const animation = this.panelAnimation;
    if (!animation || animation.key !== this.panelKey) return null;
    const time = Math.min(1, (Date.now() - animation.start) / 300);
    const ease = 1 - (1 - time) ** 3;
    const amount = animation.folding ? ease : 1 - ease;
    const fullHeight = Math.max(ACTION_HEIGHT, this.height - (this.dockHost.shown ? this.dockHeight() : 0));
    const inset = 12 * amount;
    if (!this.dialog?.dialog) return null;
    const content = this.dialog.render(t, split.activityWidth, this.type, { panel: true, fold: () => this.foldPanel() });
    return div().absolute().left(split.chatWidth + DIVIDER_WIDTH + inset).right(inset)
      .top(animation.rowTop * amount).h(fullHeight + (ACTION_HEIGHT - fullHeight) * amount)
      .rounded(8).overflow_hidden().bg(t.surface).border_1().border_color(t.border)
      .child(div().h(fullHeight).w_full().child(content));
  }

  animateSplit(fromWidth, toOpen) {
    const animation = { start: Date.now(), fromWidth, toOpen };
    this.splitAnimation = animation;
    const frame = () => {
      if (this.splitAnimation !== animation) return;
      if (Date.now() - animation.start >= 300) this.splitAnimation = undefined;
      else this.cx.timer.after(16, frame);
      this.wake();
    };
    this.cx.timer.after(16, frame);
  }

  splitLayout() {
    const state = this.panelAutoOpen ? { ...this.splitState, open: true } : this.splitState;
    const layout = rpcSplitLayout(this.width, state, this.drag?.size);
    const animation = this.splitAnimation;
    if (!animation || !layout.canOpen || this.drag) return layout;
    const target = rpcSplitLayout(this.width, { ...state, open: true });
    const time = Math.min(1, (Date.now() - animation.start) / 300);
    const ease = 1 - (1 - time) ** 3;
    const destination = animation.toOpen ? target.activityWidth : 0;
    const activityWidth = Math.max(0, animation.fromWidth + (destination - animation.fromWidth) * ease);
    return { ...target, chatWidth: this.width - DIVIDER_WIDTH - activityWidth, activityWidth };
  }

  visibleColumns() {
    return this.activity && this.splitLayout().open ? this.columns : [this.chat];
  }

  saveSplit(state) {
    this.splitState = state;
    saveRpcSplitState(this.splitStorage, this.splitPane, state);
    // Record the committed toggle immediately, even if reload wins the race
    // against the next render or the host's shared storage is unavailable.
    const picture = globalThis.__stereoReloadPictures?.get(this.reloadKey);
    if (picture && picture.owner === this.reloadOwner) picture.splitState = { ...state };
  }

  setActivityOpen(open, restoreWidth = undefined) {
    const before = this.splitLayout();
    const { activityWidth, canOpen } = before;
    if (open && !canOpen) return;
    this.preserveSplitScroll(this.chat);
    if (!open) this.preserveSplitScroll(this.activity);
    this.drag = undefined;
    this.panelAutoOpen = false;
    if (!open && this.panelKey) this.panelFolded = true;
    this.hoverDivider = false;
    this.clearTurnHover();
    this.dismissActivityKeyboardFocus();
    this.saveSplit({
      open,
      lastActivityWidth: this.splitState.lastActivityWidth ?? restoreWidth ?? (activityWidth || undefined),
    });
    this.animateSplit(before.activityWidth, open);
    this.wake();
  }

  preserveSplitScroll(column) {
    // At the real bottom, preserve follow across the remount. Otherwise
    // retain the current offset while the virtual rows reflow.
    if (column.follow || nearEnd(column.scroll)) {
      this.followTail(column);
    } else {
      this.scrollColumnTo(column, column.scroll.offset().y);
    }
  }

  activityToggle(t, split) {
    const open = this.panelAutoOpen || this.splitState.open;
    const hot = this.splitToggleHover && this.splitToggleOpen === open;
    const pressed = hot && this.splitTogglePressed;
    const label = open ? "Hide History" : "Show History";
    const icon = open ? "rpc-activity-hide" : "history";
    const button = Button.new(SPLIT_TOGGLE).size(ACTION_HEIGHT)
      .rounded(TOOL_RADIUS).border_2().border_color("#00000000")
      .track_focus(this.splitToggleFocus).tab_stop(true).cursor_pointer().accessibility_label(label).tooltip(label)
      .bg(t.background)
      .on_hover(hovered => {
        if (this.splitToggleHover === hovered && this.splitToggleOpen === split.open) return;
        this.splitToggleHover = hovered;
        this.splitToggleOpen = split.open;
        this.wake();
      })
      .on_mouse_down("left", (_event, cx) => {
        cx.stop_propagation();
        this.splitToggleFocus.focus();
        this.splitToggleHover = true;
        this.splitToggleOpen = split.open;
        this.splitTogglePressed = true;
        this.wake();
      })
      .on_click((_event, cx) => {
        cx.stop_propagation();
        this.splitTogglePressed = false;
        this.splitToggleHover = false;
        this.setActivityOpen(!open);
      })
      .child(this.actionPlate(icon, t, t.background, { hot, pressed, color: undefined }));
    return div().absolute().top_0().left(split.chatWidth - TOGGLE_LANE_WIDTH + PART_GAP).size(ACTION_HEIGHT).child(
      this.keyboardFocus(button, SPLIT_TOGGLE, el => el.border_2().border_color(t.accent)));
  }

  questionsToggle(t, split) {
    const count = this.asks.open().filter(flow => !this.askForm.finished.has(flow.flowId))
      .reduce((sum, flow) => sum + flow.questions.length, 0) || 1;
    const label = this.dialog.dialog ? "Open pending dialog" : `Open questions, ${count} pending`;
    const button = Button.new("rpc-questions-toggle").size(ACTION_HEIGHT).relative().rounded(TOOL_RADIUS).bg(t.background)
      .track_focus(this.questionsToggleFocus).tab_stop(true).cursor_pointer().tooltip(label).accessibility_label(label)
      .on_click((_event, cx) => {
        cx.stop_propagation();
        this.setActivityOpen(true);
        this.panelFolded = false;
        this.wake();
      }).child(this.actionIcon("ask-inbox", t.foreground).size(ICON))
      .child(paintRole(div().absolute().right_0().top_0(), this.metaRole()).text_color(t.foreground).child(count > 99 ? "99+" : String(count)));
    return div().absolute().top(ACTION_HEIGHT).left(split.chatWidth - TOGGLE_LANE_WIDTH + PART_GAP).size(ACTION_HEIGHT).child(button);
  }

  dividerPaint(t, active) {
    const style = layoutOptions().stereo_divider;
    if (style === "double") {
      const color = rpcDividerColor(t, "double", active);
      const line = () => div().w(DIVIDER_RULE).h_full().bg(color);
      return h_flex().size_full().justify_center().gap(DIVIDER_DOUBLE_GAP).child(line()).child(line());
    }
    if (style === "shadow") {
      const color = rpcDividerColor(t, "shadow", active);
      const fade = angle => window.paint_path(RECT_SHAPE, Background.linear_gradient(angle, t.background, color))
        .w(DIVIDER_SHADOW_WIDTH).h_full();
      return h_flex().size_full().justify_center()
        .child(fade(GRADIENT_RIGHT))
        .child(div().w(DIVIDER_BAR_WIDTH).h_full().bg(color))
        .child(fade(GRADIENT_LEFT));
    }
    return h_flex().size_full().justify_center().child(div().w(DIVIDER_RULE).h_full().bg(active ? t.dim ?? t.muted : t.border));
  }

  divider(t) {
    const active = !!(this.hoverDivider || this.drag);
    const rail = div().id("rpc-history-divider").absolute().inset_0()
      .cursor_col_resize().accessibility_label("Resize conversation and history")
      .on_hover(hovered => {
        if (this.hoverDivider === hovered) return;
        this.hoverDivider = hovered;
        if (hovered) this.clearTurnHover();
        this.wake();
      })
      .child(this.dividerPaint(t, active))
      .on_mouse_down("left", (event, cx) => {
        const { chatWidth, activityWidth } = this.splitLayout();
        this.drag = { start: event.position.x / (this.type.zoom), initial: chatWidth, size: chatWidth, activityWidth };
        cx.stop_propagation();
        this.wake();
      })
      .on_window_mouse_move(event => {
        if (!this.drag) return;
        if (event.pressed_button !== "left") { this.finishDividerDrag(); return; }
        const drag = this.drag;
        drag.size = drag.initial + event.position.x / (this.type.zoom) - drag.start;
        if (this.splitLayout().crossedActivityMinimum) this.setActivityOpen(false, drag.activityWidth);
        else this.wake();
      })
      .on_window_mouse_up("left", () => this.finishDividerDrag());
    return div().w(DIVIDER_WIDTH).h_full().flex_none().relative().child(rail);
  }

  finishDividerDrag() {
    if (!this.drag) return;
    const { open, activityWidth } = this.splitLayout();
    const moved = this.drag.size !== this.drag.initial && activityWidth !== this.drag.activityWidth;
    this.drag = undefined;
    if (open && moved) this.saveSplit({ open: true, lastActivityWidth: activityWidth });
    this.wake();
  }

  jumpState(column) {
    if (!column.rows.length || (!this.activity && column.follow)) return undefined;
    const atEnd = column.follow || (column.pendingScroll && column.anchor?.offset !== undefined
      ? column.anchor.offset + this.viewportHeight(column) >= column.starts.at(-1) - END_SLOP
      : nearEnd(column.scroll));
    if (atEnd) return undefined;
    const height = Math.max(JUMP_HEIGHT, (this.metaRole(column).lineHeightDip ?? this.metaRole(column).sizeDip) + JUMP_GUTTER * 2);
    const gap = this.activity ? JUMP_COMPOSER_GAP : JUMP_GUTTER;
    const band = height + JUMP_GUTTER + gap;
    return this.viewportHeight(column) > band ? { height, gap, band } : undefined;
  }

  jumpControl(column, t, jump) {
    const activity = column === this.activity;
    const pill = Button.new(`${column.id}-latest`).h(jump.height).px(CARD_INSET).rounded_full()
      .border_1().border_color(t.border).bg(t.raised ?? t.surface)
      .when(true, el => paintRole(el, this.metaRole(column))).accessibility_label(activity ? "Jump to latest history" : "Jump to latest")
      .cursor_pointer().hover(e => e.bg(t.hover)).tooltip("Jump to latest")
      .on_click((_event, cx) => {
        cx.stop_propagation();
        this.followTail(column);
        this.wake();
      })
      .child("Jump to latest");
    const ring = style => style.border_2().border_color(t.accent);
    const fadeHeight = Math.min(this.viewportHeight(column), SHARED_HISTORY_FADE_HEIGHT + jump.band);
    const transparent = `${t.background.slice(0, 7)}00`;
    const background = Background.linear_gradient(HISTORY_FADE_ANGLE, transparent,
      Background.stop(t.background, (fadeHeight - jump.band) / fadeHeight));
    const fade = window.paint_path(RECT_SHAPE, background).absolute().bottom_0().left_0().w_full().h(fadeHeight);
    return h_flex().relative().h(jump.band).w_full().pt(JUMP_GUTTER).pb(jump.gap).items_center()
      .child(fade)
      .when(!!this.activity, band => band.justify_center())
      .when(!this.activity, band => band.justify_end().pr(Math.max(INSET, (column.width - this.bodyWidth(column)) / 2)))
      .child(typeof pill.focus_visible === "function" ? pill.focus_visible(ring) : pill.focus(ring));
  }

  /** The fade above the composer. With the dock below Activity, Chat and Activity get their own, each above its bottom edge. */
  historyFade(t, left = 0, width = undefined, bottom = 0) {
    const height = Math.min(this.height, SHARED_HISTORY_FADE_HEIGHT + HISTORY_COMPOSER_GAP);
    const gap = Math.min(HISTORY_COMPOSER_GAP, height / 2);
    const transparent = `${t.background.slice(0, 7)}00`;
    const background = Background.linear_gradient(HISTORY_FADE_ANGLE, transparent,
      Background.stop(t.background, (height - gap) / height));
    // Native paint paths have no hitbox. Draw after both scrollbars and the
    // divider, and before the independent Jump to latest controls.
    const fade = window.paint_path(RECT_SHAPE, background).absolute();
    if (bottom) fade.bottom(bottom); else fade.bottom_0();
    if (left) fade.left(left); else fade.left_0();
    if (width === undefined) fade.w_full(); else fade.w(width);
    return fade.h(height);
  }

  /** Fade only inside the bottom edge of the clipped Chat viewport. */
  composerFade(t, width) {
    const height = Math.min(COMPOSER_FADE_HEIGHT, this.viewportHeight(this.chat));
    const transparent = `${t.background.slice(0, 7)}00`;
    return window.paint_path(RECT_SHAPE, Background.linear_gradient(HISTORY_FADE_ANGLE, transparent, t.background))
      .absolute().bottom(this.height - this.viewportHeight(this.chat)).left_0().w(width).h(height);
  }

  topHistoryFade(t) {
    return paintTopScrollFade(t.background, this.height);
  }

  rowCacheKeys(column, range, contextKey) {
    const { rows, sizes } = column;
    const activity = column === this.activity;
    const pointer = window.mouse_position();
    const metricBudget = activity ? this.activityUsageBudget() : undefined;
    const now = Date.now();
    const stripe = this.turnStripeWidth() > 0;
    const turnHot = turn => !!turn && this.display?.turns && this.display.turnHover &&
      (this.turnHover.highlightsTurn(turn) || this.goToFlash?.turn === turn);
    const keys = [];
    for (let index = range.start; index < range.end; index++) {
      const row = rows[index];
      const { id, turn } = row;
      if (row.kind === "startup") { keys.push(`${contextKey}:startup:${this.startup.revision}:${row.empty}:${sizes[index]}`); continue; }
      const previousTurn = rows[index - 1]?.turn;
      const open = (activity || row.kind === "tool") && this.activityExpanded(row);
      const expandedTool = open && row.kind === "tool";
      const tool = expandedTool ? this.tools.get(id) : undefined;
      const rich = row.kind === "assistant" && row.rich;
      const action = this.turnHover.rowActionState(id, pointer);
      const clock = this.turnHover.owns("clock", id);
      const header = this.turnHover.owns("header", id);
      const rowMetric = activity && this.visibleUsage(row);
      const askRow = activity ? this.shownAskRow(row) : undefined;
      const focusedByPointer = this.pointerFocusedTool;
      // Use the state read by row(), not a scroll position or a wake counter.
      // In particular, the separator can include a stripe from the previous turn.
      keys.push(JSON.stringify([
        contextKey, this.rowVersion(row), index === 0, sizes[index], this.rowGap(column, index),
        row.pendingSend?.state === "sending" && this.pendingOutline?.id === id ? this.pendingOutline : null,
        previousTurn, rows[index + 1]?.turn, turnHot(turn),
        stripe && this.turnGap(column, index) > 0 && turnHot(previousTurn),
        this.rowIsLanding(row), this.turnHover.highlightsRow(row), clock, header, action,
        (activity || row.kind === "extension-notice") && this.activityControlsVisible(row), this.copies.has(id),
        this.pressedTarget?.rowId === id ? this.pressedTarget.id : null,
        [id, `rpc-clock-${id}`, `rpc-copy-${id}`, `rpc-jump-${id}`].indexOf(focusedByPointer),
        this.clockFocus.has(id),
        this.activityControlFocus.has(`rpc-disclosure-${id}`),
        this.activityControlFocus.has(`rpc-copy-${id}`),
        this.activityControlFocus.has(`rpc-jump-${id}`),
        this.activityControlFocus.has(`rpc-terminal-${id}`), this.terminalLink(row) ?? null,
        rowMetric ? metricBudget : null, !!rowMetric && (row.kind === "tool" || open) && this.activityLabels,
        activity ? shownRowKey(row, this.terminals) : null,
        askRow?.askStatus, askRow?.hint,
        open, this.expanded.has(`plannotator-more:${id}`), this.rowVersion(tool?.data), !!tool && now >= tool.showLoadingAt,
        expandedTool || row.kind === "user" && row.imageCount ? this.imageRevision : null,
        expandedTool ? [this.detailState.gripPointer?.name, this.detailState.gripPointer?.overGrip,
          this.detailState.drag?.name, focusedByPointer] : null,
        row.chatParts ? [this.chatControlsRevision, this.asks.revision, this.workMetrics.width(), row.chatParts.map(part => part.kind === "work" ? [part.id, this.workOpen(part), this.workHover === part.id,
          this.workFocus.has(part.id), this.workOpen(part) || part.state !== "done" || part.members.some(member => this.reasoningGlides.get(member.id)?.pending) ? this.workRevision : null,
          part.members.map(member => [member.id, this.rowVersion(member), this.expanded.has(member.id), this.expanded.has(`plannotator-more:${member.id}`),
            this.rowVersion(this.tools.get(member.id)?.data), this.turnHover.highlightsRow(member), this.activityControlsVisible(member), this.terminalLink(member) ?? null])]
          : part.kind === "communication" ? [part.id, this.communicationOpen(part), this.workHover === part.id, this.workFocus.has(part.id),
            part.members.map(member => [member.id, this.rowVersion(member), this.expanded.has(member.id), this.expanded.has(`plannotator-more:${member.id}`), this.turnHover.highlightsRow(member), this.activityControlsVisible(member)])]
          : [part.id, this.rowVersion(part), this.expanded.has(part.id), this.turnHover.highlightsRow(part), this.activityControlsVisible(part)])] : null,
        rich ? [(row.mergedParts ?? [row]).map(part => this.rowVersion(this.replies.get(part.id)?.data)), this.richRevision, this.imageRevision] : null,
      ]));
    }
    return keys;
  }

  columnCacheOptions(column, theme) {
    const appearance = [theme, this.type.revision];
    // Older single-lane hosts retain the original range behavior.
    if (!this.activity) return { content_key: `${this.generation}:${JSON.stringify(appearance)}` };
    const signature = JSON.stringify([appearance, this.type.zoom, this.bodyWidth(column),
      column === this.activity ? this.activityGap() : null, this.displayKey, this.sessionRevision,
      this.chat.rows.length > 0, this.activity.rows.length > 0, this.splitLayout().canOpen]);
    if (signature !== column.cacheSignature) {
      column.cacheSignature = signature;
      column.cacheRevision = (column.cacheRevision ?? 0) + 1;
    }
    const revision = column.cacheRevision;
    return { item_cache: range => this.rowCacheKeys(column, range, revision) };
  }

  scrollDebug(column, t) {
    try { if (globalThis.localStorage?.getItem("stereo-view.scrollDebug") !== "on") return null; } catch { return null; }
    const source = this.historyWindow;
    const lines = [
      `${column.follow ? "following end" : "free"} | y ${Math.round(column.scroll.offset().y)} h ${Math.round(column.scroll.viewport_size().height)}`,
      `rows ${column.rows.length} | loaded ${this.allHistoryRows?.length ?? 0} / source ${source?.total ?? "?"}`,
      `history ${this.historyLoadError ? "error" : this.historyLoadComplete ? "complete" : "loading"}`,
      ...(column.scrollLog ?? []),
    ];
    const role = this.codeRole();
    const panel = paintRole(v_flex().absolute().top_0().right_0().px(4).py(4).bg(t.surface), role)
      .text_color(t.foreground);
    for (const line of lines) panel.child(div().whitespace_nowrap().child(line));
    return panel;
  }

  // A work group is nested inside a virtual message rather than being a list
  // item itself. Measurements let the overlay use the same coordinates as the
  // list without guessing the height of preceding replies or tool groups.
  stickyWork(column, t) {
    if (!this.activity || column !== this.chat || !column.rows.length) return null;
    const offset = column.scroll.offset().y;
    const starts = column.starts;
    let low = 0, high = column.rows.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (starts[middle + 1] <= offset) low = middle + 1; else high = middle;
    }
    const index = low;
    const row = column.rows[index];
    if (!row?.chatParts) return null;
    const width = this.bodyWidth(column);
    const revision = this.type.revision;
    const bubble = rpcBubbleSurface(t, row.turn ?? 0, row.kind, this.display ?? {});
    let top = starts[index] + this.turnGap(column, index) + this.turnBlockPadding(column, index).top +
      (index === 0 ? GAP : 0) + this.messageHeaderHeight(row) +
      (this.messageHeaderHeight(row) ? PART_GAP : 0) + (bubble ? CARD_INSET : 0);
    for (const part of row.chatParts) {
      const measured = this.workPartHeights.get(`${row.id}/${part.id}`);
      if (!measured || measured.width !== width || measured.revision !== revision) return null;
      const bottom = top + measured.height;
      if (part.kind === "work" && this.workOpen(part) && top < offset && bottom > offset) {
        const role = this.bodyRole(column);
        // The actual header is measured below; the fallback matches the 22 DIP
        // segmented controls, their borders, and the 6 DIP vertical padding.
        const headerHeight = this.workStickyHeaderHeight || Math.max(role.lineHeightDip, STICKY_WORK_CONTROL_HEIGHT) + STICKY_WORK_HEADER_PADDING;
        const shift = Math.min(0, bottom - offset - headerHeight);
        const leftInset = rpcTurnStripeGeometry(this.turnStripeWidth(), false).contentLeft + BLOCK_INSET + (bubble ? CARD_INSET : 0);
        const rightInset = BLOCK_INSET + (bubble ? CARD_INSET : 0);
        const header = this.paintWork(column, part, t, width - (bubble ? 2 * CARD_INSET : 0), bubble,
          undefined, undefined, !!bubble, true);
        return div().id("chat-work-sticky-clip").absolute().top_0().left_0().right_0()
          .h(headerHeight + BLOCK_INSET).overflow_hidden()
          .child(h_flex().relative().top(shift).w_full().justify_center()
            .child(div().w(this.chatColumnWidth(column)).min_w(0).pl(leftInset).pr(rightInset)
              .child(div().id(`chat-work-sticky-measure-${part.id}/${revision}`).w_full().min_w(0)
                .on_size_change(size => {
                  const height = size.height / this.type.zoom;
                  if (height <= 0 || this.workStickyHeaderHeight === height) return;
                  this.workStickyHeaderHeight = height; this.wake();
                }).child(header))));
      }
      top = bottom + PART_GAP;
      const cards = part.kind === "work" ? this.askCardsForWork(part) : [];
      if (cards.length) {
        if (bubble) top += CARD_INSET;
        for (const card of cards) {
          const cardHeight = this.workPartHeights.get(`${row.id}/ask-card:${card.id}`);
          if (!cardHeight || cardHeight.width !== width || cardHeight.revision !== revision) return null;
          top += cardHeight.height + PART_GAP;
        }
        if (bubble) top += CARD_INSET;
      }
    }
    return null;
  }

  renderColumn(column, t, jump = this.jumpState(column)) {
    const { id, rows, sizes, scroll } = column;
    const activity = column === this.activity;
    let nativeUserScroll = false;
    const area = div().id(`${id}-viewport`).role("list")
      .accessibility_label(activity ? "History" : "Chat history").relative().size_full().min_w(0).min_h(0)
      .on_scroll_wheel(event => {
        // On newer hosts only actual list movement expresses intent; a nested
        // scroll area can consume the wheel without moving the history.
        if (nativeUserScroll) return;
        this.logScroll(column, "wheel", event.delta?.y ?? 0);
        scrollbarGesture(this, column);
        column.scrollGesture = (column.scrollGesture ?? 0) + 1;
        column.wheelIntent = true;
        const gesture = column.scrollGesture;
        this.cx.timer.after(250, () => { if (column.scrollGesture === gesture) column.wheelIntent = false; });
        column.toolReveal = undefined;
        column.anchor = undefined;
        column.reflowAnchor = undefined;
        column.pendingScroll = false;
        column.scrollTarget = undefined;
        if (event.delta?.y > 0) this.setColumnFollow(column, false);
        this.wake();
      })
      .on_size_change(size => {
        const width = size.width / (this.type.zoom);
        if (column.width === width) return;
        column.width = width;
        this.wake();
      });
    if (activity) this.activityLabels = this.showActivityLabels(column);
    if (rows.length && this.height > 0) {
      // In GUI v2 Jump overlays the viewport. It must not change the
      // geometry that decides whether the list is at the bottom.
      const viewportHeight = this.activity ? this.viewportHeight(column) : this.height - (jump?.band ?? 0);
      const list = v_virtual_list(id, rows.length, sizes, index => rows[index].id,
        range => {
          this.afterHistoryLayout(column);
          return rows.slice(range.start, range.end).map(row => this.safeRow(column, row, t));
        },
        this.columnCacheOptions(column, t)).w_full().h(viewportHeight).track_scroll(scroll);
      nativeUserScroll = typeof list.on_user_scroll === "function" && typeof scroll.cancel_pending_scroll === "function";
      if (nativeUserScroll) list.on_user_scroll(offset => this.userScrolledColumn(column, offset));
      const viewport = div().relative().w_full().h(viewportHeight).child(list);
      // Leave the legacy single-lane view's fade and scrollbar in their existing order.
      if (!this.activity) viewport.child(window.paint_path(RECT_SHAPE, Background.linear_gradient(HISTORY_FADE_ANGLE,
        Background.stop(`${t.background.slice(0, 7)}00`, HISTORY_FADE_START), t.background))
        .absolute().bottom_0().left_0().w_full().h(Math.min(HISTORY_FADE_HEIGHT, viewportHeight)));
      if (!this.activity) viewport.child(Scrollbar.vertical(id).absolute().inset_0());
      area.child(viewport);
      if (this.historyLoadError) {
        area.child(h_flex().absolute().top_0().left_0().w_full().h(BAR_HEIGHT).items_center().justify_center()
          .when(true, el => paintRole(el, this.metaRole(column))).text_color(t.muted).child(this.historyLoadError));
      }
      const gutterProbe = activity ? this.activityMetricGutterProbe(t) : null;
      if (gutterProbe) area.child(gutterProbe);
      if (this.activity && jump && scroll.offset().y > 0) area.child(this.topHistoryFade(t));
      const sticky = this.stickyWork(column, t);
      if (sticky) area.child(sticky);
      if (!this.activity && jump) area.child(this.jumpControl(column, t, jump));
    } else if (!rows.length) {
      const empty = this.historyLoadError ?? (this.failure ? (props()?.view === "gui-v2" ? "The connection closed. Retry to reattach to this Pi." : "Start a preview broker and reconnect to its socket.")
        : !this.ready ? "Loading Pi history…" : activity ? "No history yet." : this.historyOnly ? "No messages yet." : "No messages yet. Type below to start.");
      area.child(h_flex().size_full().items_center().justify_center().text_color(t.muted).child(empty));
    }
    if (column.initialLanding && !this.failure && !this.historyLoadError && (rows.length || !this.historyLoadComplete)) {
      const skeleton = v_flex().absolute().inset_0().bg(t.background).p(20).gap(12)
        .accessibility_label(activity ? "Loading history" : "Loading conversation");
      for (const fraction of [0.35, 0.85, 0.65, 0.45, 0.8, 0.55]) {
        skeleton.child(div().w(Math.max(1, this.bodyWidth(column) * fraction)).h(12).rounded_full().bg(t.surface));
      }
      area.child(skeleton);
    }
    if (this.activity) {
      const debug = this.scrollDebug(column, t);
      if (debug) area.child(debug);
    }
    return area;
  }

  rememberReloadPicture() {
    if (!this.reloadKey || !this.ready || !this.historyWindow || !this.width || !this.height) return;
    const cache = globalThis.__stereoReloadPictures ??= new Map();
    if (cache.has(this.reloadKey) && cache.get(this.reloadKey).owner !== this.reloadOwner) return;
    cache.delete(this.reloadKey);
    cache.set(this.reloadKey, {
      owner: this.reloadOwner, historyRows: this.historyRows, allHistoryRows: this.allHistoryRows,
      historyWindow: this.historyWindow, historyLoadComplete: this.historyLoadComplete,
      composer: this.composerState, display: this.display, busy: this.busy,
      width: this.width, height: this.height, splitState: { ...this.splitState },
      expanded: [...this.expanded], closedReasoning: [...this.closedReasoning],
      tools: [...this.tools].filter(([, slot]) => slot.data && !slot.data.error).map(([id, slot]) => [id, { key: slot.key, data: slot.data, pending: false }]),
      columns: this.columns.map(column => ({ follow: column.follow, offset: column.scroll.offset().y })),
    });
  }

  restoreReloadPicture() {
    const p = props() ?? {};
    if (!p.pane || !p.rpcSocket || this.peek) return;
    this.reloadKey = JSON.stringify([p.pane, p.rpcMachine ?? "", p.rpcSocket, p.view]);
    this.reloadOwner = {};
    const cache = globalThis.__stereoReloadPictures;
    const picture = cache?.get(this.reloadKey);
    if (!picture?.historyWindow || !Array.isArray(picture.historyRows)) return;
    this.width = picture.width;
    this.height = picture.height;
    if (picture.splitState && typeof picture.splitState.open === "boolean") this.splitState = { ...picture.splitState };
    this.historyRows = picture.historyRows;
    this.allHistoryRows = picture.allHistoryRows ?? picture.historyRows;
    this.historyWindow = picture.historyWindow;
    this.historyLoadComplete = picture.historyLoadComplete;
    this.display = picture.display;
    this.displayKey = JSON.stringify(picture.display);
    this.busy = picture.busy;
    this.composerState = picture.composer && { ...picture.composer, writable: false };
    this.expanded = new Set(picture.expanded);
    this.closedReasoning = new Set(picture.closedReasoning);
    for (const [id, slot] of picture.tools ?? []) this.tools.set(id, slot);
    this.reloadPicture = true;
    this.syncHistoryColumns();
    this.columns.forEach((column, i) => {
      const saved = picture.columns[i];
      if (!saved) return;
      column.follow = saved.follow;
      column.initialLanding = false;
      column.reloadOffset = saved.offset;
    });
    // Transfer ownership: closing the retired instance must not erase the new one.
    picture.owner = this.reloadOwner;
  }

  render() {
    this.peekFit?.flush();
    this.syncTypography();
    this.rememberReloadPicture();
    const t = theme();
    if (this.askPeek) return this.renderAskPeek(t);
    if (this.loading()) {
      const seconds = Math.max(0, Math.floor((Date.now() - this.loadingStartedAt) / 1000));
      const target = this.loadingTarget();
      return this.paintBody(v_flex().size_full().min_h(0).bg(t.background).text_color(t.foreground))
        .on_size_change(size => {
          // Once the history area has measured, an older loading frame must not
          // replace its geometry or discard row measurements from native paint.
          if (!this.loading() && this.historyAreaMeasured) return;
          const width = size.width / this.type.zoom;
          if (this.width === width) return;
          this.width = width;
          this.reestimateInitialWidth();
          if (width > 0) this.initialWidthEstablished = true;
          this.wake();
        })
        .items_center().justify_center().gap(GAP)
        .key_context(PREVIEW_TAB_CONTEXT)
        .on_action(NEXT_CONTROL, () => globalThis.window.focus_next())
        .on_action(PREVIOUS_CONTROL, () => globalThis.window.focus_prev())
        .child(paintRole(div(), this.metaRole()).text_color(t.muted).child(`Loading… ${seconds} s`))
        .when(props()?.rpcStartupActionOwner !== "app", el => el.child(Button.new("rpc-loading-open-tui").role("button").accessibility_label("Open in TUI").track_focus(this.loadingReturnFocus).tab_stop(true).h(TOOL_HEIGHT).px(PART_GAP)
          .border_1().border_color(t.accent + "00").focus_visible(el => el.border_color(t.accent))
          .disabled(!!this.loadingReturnPending || !target).cursor_pointer().hover(el => el.bg(t.hover))
          .on_key_down((event, cx) => {
            if (target && (event.key === "enter" || event.key === "space" || event.key === " ")) {
              cx.stop_propagation();
              this.openLoadingInTui(target);
            }
          })
          .on_click(() => this.openLoadingInTui(target)).child(this.loadingReturnPending ? "Opening TUI…" : "Open in TUI")))
        .when(!!this.loadingReturnError, el => el.child(paintRole(div(), this.metaRole()).text_color(t.muted).child(this.loadingReturnError)));
    }
    const app = this.paintBody(v_flex().size_full().min_h(0).bg(t.background).text_color(t.foreground))
      .when(!!this.activity && !!this.historyWindow && !this.dialog.dialog, el => el.on_key_down((event, cx) => {
        if (!event.modifiers?.control || event.key?.toLowerCase() !== "f") return;
        this.openHistorySearch();
        cx.stop_propagation();
      }))
      // Composer Input bindings are more specific and retain Pi's Tab and
      // Shift+Tab behavior; Tab can continue from its adjacent controls.
      .when(!!this.activity && !this.dialog.dialog, root => root.key_context(PREVIEW_TAB_CONTEXT)
        .on_action(NEXT_CONTROL, () => this.moveControlFocus(false))
        .on_action(PREVIOUS_CONTROL, () => this.moveControlFocus(true)))
      .when(!!this.activity, root => root.on_mouse_down("left", () => this.dismissActivityKeyboardFocus())
        .on_mouse_down_out(() => this.dismissActivityKeyboardFocus())
        .on_window_mouse_move(event => {
          if (this.turnHover.retireOutside(event.position)) this.wake();
          this.finishOrMovePress(event.position, event.pressed_button !== "left");
        })
        .on_window_mouse_up("left", event => {
          this.finishOrMovePress(event.position, true);
          if (this.splitTogglePressed) { this.splitTogglePressed = false; this.wake(); }
          this.dismissActivityKeyboardFocus();
        })
        .on_key_up(() => {
          if (this.pointerFocusedTool === null) return;
          this.pointerFocusedTool = null;
          this.wake();
        }));
    this.detailState.listen(app, () => this.type.zoom, () => {
      this.wakeRow(this.detailResizeRow);
      if (!this.detailState.drag) this.detailResizeRow = undefined;
    });
    const status = this.copyError ?? (this.retryAt ? (this.historyWindow ? null : "Reconnecting to Pi…") : this.failure) ?? this.notice ?? this.refreshFailure ?? (!this.ready && !this.historyWindow ? "Connecting to Pi…" : null);
    const header = status ? h_flex().h(BAR_HEIGHT).flex_none().items_center().gap(GAP).px(INSET)
      .child(div().flex_1().min_w(0).truncate().when(true, el => paintRole(el, this.metaRole())).text_color(t.muted).tooltip(status).child(status))
      .when(!!this.retryAt, row => row.child(Button.new("rpc-reconnect").px(PART_GAP).h(TOOL_HEIGHT)
        .cursor_pointer().hover(e => e.bg(t.hover)).on_click(() => this.connect()).child("Retry"))) : null;
    const area = div().id("rpc-history-area").relative().flex_1().min_h(0).w_full()
      .when(!!this.activity, el => el.on_hover(hovered => { if (!hovered) this.clearTurnHover(); }))
      .on_size_change(size => {
        const zoom = this.type.zoom;
        const width = size.width / zoom, height = size.height / zoom;
        if (width > 0) this.historyAreaMeasured = true;
        if (this.width === width && this.height === height) return;
        this.clearTurnHover();
        if (this.width !== width) this.drag = undefined;
        const initialWidth = !this.initialWidthEstablished && width > 0;
        this.width = width;
        this.height = height;
        if (initialWidth) {
          this.reestimateInitialWidth();
          this.initialWidthEstablished = true;
        } else {
          for (const column of this.visibleColumns()) {
            if (column.anchor) this.rebuildPositions(column);
          }
        }
        this.wake();
      });
    const historyOnly = this.historyOnly ? div().id("rpc-peek-history-only").px(INSET).py(PART_GAP).truncate()
      .when(true, el => paintRole(el, this.metaRole())).text_color(t.muted).child("History only · The tab can send messages.") : null;
    const panelDialog = this.panelAvailable() && !!this.dialog.dialog;
    const footer = historyOnly ?? (this.dialog.dialog && !panelDialog ? this.dialog.render(t, MAX_TRANSCRIPT_WIDTH, this.type) : this.switching ? null : this.composer?.render()) ?? (this.composerMissing ? div().px(INSET).py(PART_GAP).when(true, el => paintRole(el, this.metaRole()))
      .text_color(t.muted).child("Install Paste Composer with the Stereo View installer to type here.") : null);
    let chatDock = null;
    let footerRow = footer;
    let embeddedFooter = false;
    if (!this.activity) {
      area.child(this.renderColumn(this.chat, t));
    } else if (this.width > 0) {
      const split = this.splitLayout();
      const { chatWidth } = split;
      const laneWidth = split.canOpen ? TOGGLE_LANE_WIDTH : 0;
      const chatContentWidth = chatWidth - laneWidth;
      // The ordinary draft and the send menu belong to Chat. Keep global Pi
      // dialogs and the Ask answer editor in their existing full-width lane.
      const floatingComposer = !!(footer && this.composer && !this.historyOnly && !this.composer.answering?.()
        && (!this.dialog.dialog || panelDialog) && (split.open || !this.dockHost.shown));
      if (this.floatingComposer !== floatingComposer) {
        this.floatingComposer = floatingComposer;
        this.splitFooterHeight = 0;
        this.rebuildPositions(this.chat);
      }
      embeddedFooter = floatingComposer || !!(split.open && footer && (!this.dialog.dialog || panelDialog) && this.historyOnly);
      if (embeddedFooter) footerRow = null;
      if (!embeddedFooter) this.splitFooterHeight = 0;
      const chatJump = this.jumpState(this.chat);
      const activityJump = split.open ? this.jumpState(this.activity) : undefined;
      // The dock is pinned below Activity while Activity is open, and above the composer in Chat when it is hidden.
      const activityDock = split.open ? this.renderDock("activity", t) : null;
      chatDock = split.open ? null : this.renderDock("chat", t);
      const chatColumn = v_flex().w(chatContentWidth).h_full().flex_none().min_h(0)
        .child(div().min_h(0).w_full().overflow_hidden()
          .when(floatingComposer, el => el.h(this.viewportHeight(this.chat)).flex_none())
          .when(!floatingComposer, el => el.flex_1())
          .child(this.renderColumn(this.chat, t, chatJump)));
      if (embeddedFooter && !floatingComposer) chatColumn.child(div().flex_none().w_full().on_size_change(({ height }) => {
        const next = height / this.type.zoom;
        if (this.splitFooterHeight === next) return;
        this.splitFooterHeight = next;
        this.wake();
      }).child(footer));
      const history = h_flex().size_full().min_w(0).min_h(0).child(chatColumn);
      if (laneWidth) history.child(div().w(laneWidth).h_full().flex_none());
      if (split.open) {
        const panelShown = !this.panelFolded && panelDialog;
        const panel = panelShown ? (this.panelAnimation && this.panelAnimation.key === this.panelKey && !this.panelAnimation.folding
          ? div().size_full()
          : this.dialog.render(t, split.activityWidth, this.type, { panel: true, fold: () => this.foldPanel() })) : null;
        let activityColumn = panel ?? this.renderColumn(this.activity, t, activityJump);
        if (panelDialog && this.panelFolded) {
          const resume = Button.new("rpc-dialog-resume").w_full().h(ACTION_HEIGHT).cursor_pointer().hover(style => style.bg(t.hover))
            .accessibility_label("Return to dialog").on_click(() => this.unfoldPanel())
            .child(paintRole(div().px(INSET), this.metaRole()).text_color(t.foreground).child("Return to dialog"));
          activityColumn = v_flex().h_full().min_h(0).child(resume).child(div().flex_1().min_h(0).child(activityColumn));
        }
        history.child(this.divider(t)).child(activityDock
          ? v_flex().flex_1().min_w(0).h_full()
            .child(div().flex_1().min_w(0).min_h(0).w_full().overflow_hidden().child(activityColumn)).child(activityDock)
          : div().flex_1().min_w(0).h_full().child(activityColumn));
      }
      area.child(history);
      if (footer !== null && this.height > 0) {
        if (floatingComposer) area.child(this.composerFade(t, chatContentWidth));
        else if (chatJump) area.child(this.historyFade(t, 0, chatContentWidth, embeddedFooter ? this.splitFooterHeight : 0));
        if (split.open && activityJump) area.child(this.historyFade(t, chatWidth + DIVIDER_WIDTH, undefined, this.dockHeight()));
      }
      if (chatJump) area.child(div().absolute().bottom(floatingComposer ? this.height - this.viewportHeight(this.chat) : embeddedFooter ? this.splitFooterHeight ?? 0 : 0).left_0().w(chatContentWidth)
        .child(this.jumpControl(this.chat, t, chatJump)));
      if (activityJump && (!this.panelKey || this.panelFolded)) area.child((activityDock ? div().absolute().bottom(this.dockHeight()) : div().absolute().bottom_0())
        .left(chatWidth + DIVIDER_WIDTH).right_0().child(this.jumpControl(this.activity, t, activityJump)));
      // Keep scrollbars above the fades and Jump to latest controls.
      if (this.chat.rows.length && this.viewportHeight(this.chat) > 0) area.child(div().absolute().top_0().left_0().w(chatContentWidth)
        .h(this.viewportHeight(this.chat)).child(paintLogicalScrollbar(this, this.chat, t, this.viewportHeight(this.chat))));
      if (split.open && (!this.panelKey || this.panelFolded) && this.activity.rows.length && this.viewportHeight(this.activity) > 0) area.child(div().absolute().top_0().left(chatWidth + DIVIDER_WIDTH)
        .right_0().h(this.viewportHeight(this.activity))
        .child(paintLogicalScrollbar(this, this.activity, t, this.viewportHeight(this.activity))));
      if (floatingComposer) area.child(div().absolute().bottom_0().left_0().w(chatContentWidth)
        .on_size_change(({ height }) => {
          const next = height / this.type.zoom;
          if (this.splitFooterHeight === next) return;
          this.splitFooterHeight = next;
          this.rebuildPositions(this.chat);
          this.wake();
        }).child(footer.bg(`${t.background.slice(0, 7)}00`)));
      // The maximized ask form (an overlay occupant) covers the pane it belongs to, Activity or Chat, above the history, its fade
      // and its jump control, and moves nothing under it: it takes no room in the dock and the history keeps its size.
      if (this.dockHost.overlayShown) {
        const placement = split.open ? "activity" : "chat";
        const frames = this.dockHost.renderOverlay(this.dockContext(placement, t));
        const { top, bottom, side } = OVERLAY_INSET;
        for (const frame of frames) {
          area.child(h_flex().id("rpc-ask-overlay").absolute().top(top).bottom(bottom).left(split.open ? chatWidth + DIVIDER_WIDTH : 0).right(0)
            .px(side).items_start().justify_center()
            .child(v_flex().flex_1().h_full().min_w(0).min_h(0).when(!split.open, el => el.max_w(OVERLAY_CHAT_MAX_WIDTH)).child(frame)));
        }
      }
      if (split.open && this.panelAnimation) {
        const motion = this.panelMotion(t, split);
        if (motion) area.child(motion);
      }
      if (split.canOpen) area.child(this.activityToggle(t, split));
      if (split.canOpen && !split.open && this.dialog.dialog) area.child(this.questionsToggle(t, split));
    }
    this.chatZoom.refresh();
    return app.when(header !== null, el => el.child(header))
      .when(!!this.historySearch, el => el.child(this.historySearch.bar.render(this.historySearch, t)))
      .child(area).when(!!chatDock, el => el.child(chatDock))
      .when(footerRow !== null, el => el.child(footerRow));
  }
}
