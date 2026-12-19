// The answer route of one pane: the editor of its answer, plus what the composer and the floating answer window need to
// share (where the editor is shown, how it leaves). A view that hosts the composer (Stereo's GUI v2 view, the spike's host)
// creates one route per pane and passes it as `route.answer` to `createRpcComposer`. A route with no `answer` leaves the
// composer exactly as it was.
//
//   route.answer = createAnswerRoute({ transport, openWindow: () => overlayId, closeWindow: (id) => void, onSaved })
//
// `transport` is the ask runtime's side (see answer-mode.js AnswerDraftClient and answer-editor.js AnswerEditor).

import { AnswerEditor } from "./answer-editor.js";

export function createAnswerRoute({ transport, openWindow, closeWindow, onSaved, palette, renderImages, canFocusComposer = () => true }) {
  const editor = new AnswerEditor(transport);
  let windowId;
  const route = {
    editor,
    palette,
    // The host can render the same native image chips as its form without giving the editor any image bytes or paths.
    renderImages,
    /** When a host overlay covers the composer, the host decides where focus returns. */
    canFocusComposer,
    /** The editor is drawn in a floating window now; the composer shows the ordinary message box. */
    windowOpen: () => windowId !== undefined,
    windowId: () => windowId,
    /** The form opens an editor for this pane. */
    open(spec) {
      return editor.open(spec);
    },
    /** Update the open editor without resuming it after Alt+Q. */
    update(spec) { return editor.client.receive(spec); },
    /** Enlarge: the same editor is drawn in a floating window. Nothing else moves. */
    openWindow() {
      if (windowId !== undefined || !editor.active()) return false;
      windowId = openWindow();
      editor.wake();
      return true;
    },
    /** Restore: the window closes and the editor is back in the composer, text and caret unchanged. */
    restore() {
      if (windowId === undefined) return;
      const id = windowId;
      windowId = undefined;
      closeWindow(id);
      editor.wake();
    },
    /** The window went away by itself (the App closed it). */
    windowClosed(id) {
      if (id === windowId) windowId = undefined;
      editor.wake();
    },
    /** Esc, focus loss, a pane switch: the editor closes, the text stays in the runtime's draft. */
    async leave(reason) {
      const result = await editor.leave(reason);
      if (result.closed) route.restoreQuiet();
      return result;
    },
    restoreQuiet() {
      if (windowId === undefined) return;
      const id = windowId;
      windowId = undefined;
      closeWindow(id);
    },
    async save(options) {
      const result = await editor.save(options);
      if (result.ok) {
        route.restoreQuiet();
        onSaved?.(result);
      }
      return result;
    },
  };
  // Enter advances the form (Shift+Enter is a newline); a paste of something that is not text attaches the image.
  editor.onSubmit = () => { void route.save({ advance: true }); };
  editor.onPasteOther = () => { void editor.attachClipboard(); };
  return route;
}
