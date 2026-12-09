/** Only the App's native GUI v2 terminal peek is outside the tab model. */
export function isRpcPeek(placement) {
  return placement?.view === "gui-v2" && placement.overlay === "terminal-peek";
}

/** A tab copy can remain alive after its tab is hidden or a sibling is zoomed. */
export function stereoViewShown(windowState, placement, panes, spaces) {
  if (!windowState?.visible) return false;
  if (isRpcPeek(placement)) return true;
  const pane = panes().find(candidate => candidate.pane === placement?.pane);
  if (!pane || (["gui", "gui-v2"].includes(placement?.view) && pane.view !== placement.view)) return false;
  const tab = spaces().find(space => space.active)?.tabs.find(tab => tab.id === pane.tab && tab.active);
  return Boolean(tab && (!tab.zoomed || pane.zoomed));
}
