export const MIN_CHAT_WIDTH = 360; // Keep prose readable at the left stop.
export const MIN_ACTIVITY_WIDTH = 280; // Keep the tool header and its actions on one line.
export const DIVIDER_WIDTH = 8; // Drag target around the divider rule.

const DEFAULT_ACTIVITY_FRACTION = 0.35;
const STORAGE_PREFIX = "stereo-view.rpc-split.v1:";

/** @typedef {{open: boolean, lastActivityWidth?: number}} RpcSplitState */
/** @typedef {{getItem(key: string): string | null, setItem(key: string, value: string): void}} RpcSplitStorage */

/**
 * Resolve the two panel widths without changing the saved split. A small
 * viewport hides Activity temporarily; only dragging past its minimum
 * requests an explicit close.
 * @param {number} width
 * @param {RpcSplitState} state
 * @param {number} [dragChatWidth]
 */
export function rpcSplitLayout(width, state, dragChatWidth) {
  const available = width - DIVIDER_WIDTH;
  const maxActivityWidth = available - MIN_CHAT_WIDTH;
  const canOpen = maxActivityWidth >= MIN_ACTIVITY_WIDTH;
  const crossedActivityMinimum = canOpen && state.open && dragChatWidth !== undefined
    && dragChatWidth > available - MIN_ACTIVITY_WIDTH;

  if (!canOpen || !state.open || crossedActivityMinimum) {
    return { open: false, canOpen, chatWidth: width, activityWidth: 0, crossedActivityMinimum };
  }
  const requestedWidth = dragChatWidth === undefined
    ? state.lastActivityWidth ?? available * DEFAULT_ACTIVITY_FRACTION
    : available - dragChatWidth;
  const activityWidth = Math.max(MIN_ACTIVITY_WIDTH, Math.min(maxActivityWidth, requestedWidth));
  return { open: true, canOpen, chatWidth: available - activityWidth, activityWidth, crossedActivityMinimum };
}

/** @param {unknown} value @returns {RpcSplitState | undefined} */
function parseState(value) {
  if (!value || typeof value !== "object" || !("open" in value) || typeof value.open !== "boolean") return;
  const width = "lastActivityWidth" in value ? value.lastActivityWidth : undefined;
  if (width === undefined) return { open: value.open };
  if (typeof width === "number" && Number.isFinite(width) && width > 0) {
    return { open: value.open, lastActivityWidth: width };
  }
}

/**
 * Read the preference for one pane, defaulting to a collapsed History if
 * the pane has no saved state or the host does not provide storage.
 * @param {RpcSplitStorage | null | undefined} storage
 * @param {string | null | undefined} paneId
 * @returns {RpcSplitState}
 */
export function readRpcSplitState(storage, paneId) {
  if (storage && paneId) {
    try {
      const raw = storage.getItem(STORAGE_PREFIX + paneId);
      if (raw !== null) {
        const state = parseState(JSON.parse(raw));
        if (state) return state;
      }
    } catch { /* Invalid or unavailable storage does not prevent rendering. */ }
  }
  return { open: false };
}

/**
 * Save a committed resize or toggle for this pane only. The caller retains
 * the in-memory state when the host does not provide storage.
 * @param {RpcSplitStorage | null | undefined} storage
 * @param {string | null | undefined} paneId
 * @param {RpcSplitState} state
 */
export function saveRpcSplitState(storage, paneId, state) {
  if (!storage || !paneId) return;
  const parsed = parseState(state);
  if (!parsed) return;
  try {
    storage.setItem(STORAGE_PREFIX + paneId, JSON.stringify(parsed));
  } catch { /* The active pane can still use the in-memory preference. */ }
}
