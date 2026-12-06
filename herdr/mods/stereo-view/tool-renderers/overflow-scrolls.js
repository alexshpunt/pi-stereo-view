// Keep native scroll handles only for expanded rows near the viewport. The
// viewport reports its layout after render; the view samples it on its own tick.
export class ToolOverflowScrolls {
  constructor(createHandle) {
    this.createHandle = createHandle;
    this.rows = new Map();
  }

  get(row, panel) {
    return this.rows.get(row)?.get(panel);
  }

  attach(row, panel) {
    let panels = this.rows.get(row);
    if (!panels) this.rows.set(row, panels = new Map());
    let state = panels.get(panel);
    if (!state) panels.set(panel, state = { handle: this.createHandle(), startClipped: false, endClipped: true });
    return state;
  }

  sync(active) {
    let changed = false;
    for (const [row, panels] of this.rows) {
      if (!active(row)) {
        for (const { handle } of panels.values()) handle.release();
        this.rows.delete(row);
        continue;
      }
      for (const state of panels.values()) {
        const { handle } = state;
        const viewport = handle.viewport_size().width;
        if (!viewport) continue;
        const offset = handle.offset().x;
        const startClipped = offset > 1;
        const endClipped = handle.content_size().width - viewport - offset > 1;
        if (state.startClipped !== startClipped || state.endClipped !== endClipped) {
          state.startClipped = startClipped;
          state.endClipped = endClipped;
          changed = true;
        }
      }
    }
    return changed;
  }

  clear() {
    this.sync(() => false);
  }
}
