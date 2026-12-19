// Keep native viewport handles only for expanded rows near the viewport.
// The viewport reports its layout after render; the view samples it on its own tick.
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
    if (!state) panels.set(panel, state = {
      handle: this.createHandle(), measured: false,
      startClipped: false, endClipped: true, topClipped: false, bottomClipped: false,
    });
    return state;
  }

  sync(active, invalidate = () => {}) {
    let changed = false;
    for (const [row, panels] of this.rows) {
      if (!active(row)) {
        for (const state of panels.values()) state.handle.release();
        this.rows.delete(row);
        invalidate(row);
        continue;
      }
      let rowChanged = false;
      for (const state of panels.values()) {
        const { handle } = state;
        const viewport = handle.viewport_size();
        if (!viewport.width || !viewport.height) continue;
        const offset = handle.offset();
        const content = handle.content_size();
        const startClipped = offset.x > 1, topClipped = offset.y > 1;
        const endClipped = content.width - viewport.width - offset.x > 1;
        const bottomClipped = content.height - viewport.height - offset.y > 1;
        if (!state.measured || state.startClipped !== startClipped || state.endClipped !== endClipped ||
            state.topClipped !== topClipped || state.bottomClipped !== bottomClipped) {
          Object.assign(state, { measured: true, startClipped, endClipped, topClipped, bottomClipped });
          rowChanged = true;
        }
      }
      if (rowChanged) {
        changed = true;
        invalidate(row);
      }
    }
    return changed;
  }

  clear() {
    this.sync(() => false);
  }
}
