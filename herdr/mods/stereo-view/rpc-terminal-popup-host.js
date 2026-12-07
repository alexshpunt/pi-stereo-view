// How the terminal popup is opened and wired to the chat view that opened it.
//
// The popup is an overlay of this mod (`openOverlay`): a second copy of the mod that shares module state with the main
// window. The chat view registers itself here as the host (its terminal store, its bridge client, its typography and the
// way to give the keyboard back); the overlay copy reads the host to build its TerminalPopup.
import { openOverlay, settings } from "herdr";

export const POPUP_WIDTH = 720;
export const POPUP_HEIGHT = 548;
const MARGIN = 12;

/** @typedef {{ kind: "dock", id: string } | { kind: "tool", callId: string }} Opener */
/** @typedef {{ store: any, client: () => any, typography: () => any, restoreFocus: (opener: Opener | undefined) => void }} PopupHost */

/** @type {PopupHost | null} */
let host = null;
let openId;

/** @param {PopupHost} next @returns {() => void} */
export function registerTerminalPopupHost(next) {
  host = next;
  return () => { if (host === next) host = null; };
}

export const terminalPopupHost = () => host;

/** The popup's size in DIP: as the mockup, but never larger than the window less a margin. */
export function popupSize({ width, height }, zoom = 1) {
  return {
    width: Math.max(240, Math.min(POPUP_WIDTH, Math.floor(width / zoom) - 2 * MARGIN)),
    height: Math.max(200, Math.min(POPUP_HEIGHT, Math.floor(height / zoom) - 2 * MARGIN)),
  };
}

/**
 * Open the popup of terminal `id`. One popup at a time: a dialog dims the window, so a second open is the same click twice.
 * @param {string} id @param {Opener} [opener]
 */
export function openTerminalPopup(id, opener) {
  if (!host || openId !== undefined) return undefined;
  const size = popupSize(window.viewport_size(), settings().zoom || 1);
  openId = openOverlay({ mod: "stereo-view", kind: "dialog", ...size, props: { terminalPopup: { id, opener } } });
  return openId;
}

/** The overlay copy reports the end of the popup (any way it closed). */
export function terminalPopupClosed() { openId = undefined; }
