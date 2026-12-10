// How the terminal popup is opened and wired to the chat view that opened it.
//
// The popup is an overlay of this mod (`openOverlay`): a second copy of the mod that shares module state with the main
// window. An overlay resolves its opening view's store, client, typography and focus callback by id.
import { closeOverlay, openOverlay, settings } from "herdr";

export const POPUP_WIDTH = 720;
export const POPUP_HEIGHT = 548;
const MARGIN = 12;

/** @typedef {{ kind: "dock", id: string } | { kind: "tool", callId: string }} Opener */
/** @typedef {{ store: any, client: () => any, typography: () => any, restoreFocus: (opener: Opener | undefined) => void }} PopupHost */

const hosts = new Map();

export const terminalPopupHost = overlay => hosts.get(overlay);

/** The popup's size in DIP: as the mockup, but never larger than the window less a margin. */
export function popupSize({ width, height }, zoom = 1) {
  return {
    width: Math.max(240, Math.min(POPUP_WIDTH, Math.floor(width / zoom) - 2 * MARGIN)),
    height: Math.max(200, Math.min(POPUP_HEIGHT, Math.floor(height / zoom) - 2 * MARGIN)),
  };
}

/**
 * One view owns at most one popup. Closing the view does not restore focus to the departing copy.
 * @param {PopupHost} host
 */
export function createTerminalPopupHost(host) {
  let openId;
  return {
    open(id, opener) {
      if (openId !== undefined) return openId;
      const size = popupSize(window.viewport_size(), settings().zoom || 1);
      const overlay = openOverlay({ mod: "stereo-view", kind: "dialog", ...size, props: { terminalPopup: { id, opener } } });
      openId = overlay;
      hosts.set(overlay, { ...host, closed() {
        if (openId !== overlay) return;
        hosts.delete(overlay);
        openId = undefined;
        host.restoreFocus(opener);
      } });
      return overlay;
    },

    dispose() {
      if (openId === undefined) return;
      const overlay = openId;
      openId = undefined;
      hosts.delete(overlay);
      closeOverlay(overlay);
    },
  };
}
