function release({ handle, terminal }) {
  handle.release();
  terminal?.command?.release();
  terminal?.output?.release();
}

// Keep native scroll and action handles only for expanded rows near the viewport.
// The viewport reports its layout after render; the view samples it on its own tick.
export class ToolOverflowScrolls {
  constructor(createHandle, createFocusHandle) {
    this.createHandle = createHandle;
    this.createFocusHandle = createFocusHandle;
    this.rows = new Map();
  }

  get(row, panel) {
    return this.rows.get(row)?.get(panel);
  }

  attach(row, panel, terminal = false) {
    let panels = this.rows.get(row);
    if (!panels) this.rows.set(row, panels = new Map());
    let state = panels.get(panel);
    if (!state) panels.set(panel, state = {
      handle: this.createHandle(), measured: false,
      startClipped: false, endClipped: true, topClipped: false, bottomClipped: false,
      terminal: terminal ? {
        command: this.createFocusHandle?.(), output: this.createFocusHandle?.(),
        commandPointerDown: false, commandFocused: false, outputFocused: false, offsetX: 0, offsetY: 0, width: 0,
      } : undefined,
    });
    return state;
  }

  sync(active) {
    let changed = false;
    for (const [row, panels] of this.rows) {
      if (!active(row)) {
        for (const state of panels.values()) release(state);
        this.rows.delete(row);
        continue;
      }
      for (const state of panels.values()) {
        const { handle, terminal } = state;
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
          changed = true;
        }
        if (!terminal) continue;
        const commandFocused = terminal.command?.is_focused() ?? false;
        const outputFocused = terminal.output?.is_focused() ?? false;
        // The native button also takes focus on mouse down. Only keyboard
        // entry should reveal child 1, the marker at the command's natural end.
        if (commandFocused && !terminal.commandFocused && !terminal.commandPointerDown) handle.scroll_to_item(1);
        terminal.commandPointerDown = false;
        if (terminal.offsetX !== offset.x || terminal.offsetY !== offset.y || terminal.width !== viewport.width ||
            terminal.commandFocused !== commandFocused || terminal.outputFocused !== outputFocused) {
          Object.assign(terminal, { offsetX: offset.x, offsetY: offset.y, width: viewport.width, commandFocused, outputFocused });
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
