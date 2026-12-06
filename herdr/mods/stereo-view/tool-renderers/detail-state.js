// Heights describe the viewport's content area, excluding the rail and padding.
export const DETAIL_INITIAL_LINES = 14;
export const DETAIL_MIN_LINES = 3;
// Leave room after the third native line for the fade and its clip edge.
export const DETAIL_FLOOR_TAIL = 10;

export function detailViewportSize(contentHeight, lineHeight, requestedHeight, floorLineHeight = lineHeight) {
  const max = Math.max(1, Math.ceil(contentHeight));
  const min = Math.min(max, Math.ceil(DETAIL_MIN_LINES * floorLineHeight) + DETAIL_FLOOR_TAIL);
  const initial = Math.min(max, Math.ceil(DETAIL_INITIAL_LINES * lineHeight));
  const height = Math.min(max, Math.max(min, Math.round(requestedHeight ?? initial)));
  return { min, max, height };
}

// A preview instance belongs to one pane and session. The renderer can drop
// native scroll handles and tool response caches without forgetting choices.
export class ToolDetailState {
  constructor() {
    this.folds = new Map();
    this.heights = new Map();
    this.drag = undefined;
    this.gripPointer = undefined;
  }

  updateGripPointer(name, inBlock, overGrip) {
    const current = this.gripPointer;
    if (!inBlock && !overGrip) {
      if (current?.name !== name) return false;
      this.gripPointer = undefined;
    } else {
      if (current?.name === name && current.overGrip === overGrip) return false;
      this.gripPointer = { name, overGrip };
    }
    return true;
  }

  isOpen(row, section, initial) {
    return this.folds.get(row)?.get(section) ?? initial;
  }

  setOpen(row, section, open) {
    let sections = this.folds.get(row);
    if (!sections) this.folds.set(row, sections = new Map());
    sections.set(section, open);
  }

  viewport(name, contentHeight, lineHeight, floorLineHeight) {
    return detailViewportSize(contentHeight, lineHeight, this.heights.get(name), floorLineHeight);
  }

  setHeight(name, value, size) {
    const next = Math.min(size.max, Math.max(size.min, Math.round(value)));
    if (this.heights.get(name) === next) return false;
    this.heights.set(name, next);
    return true;
  }

  startResize(name, y, size) {
    this.drag = { name, y, size };
  }

  moveResize(y) {
    if (!this.drag) return false;
    const { name, size, y: start } = this.drag;
    return this.setHeight(name, size.height + y - start, size);
  }

  finishResize() {
    if (!this.drag) return false;
    this.drag = undefined;
    return true;
  }

  listen(root, scale, wake) {
    return root.on_window_mouse_move(event => {
      if (!this.drag) return;
      const changed = event.pressed_button === "left"
        ? this.moveResize(event.position.y / scale())
        : this.finishResize();
      if (changed) wake();
    }).on_window_mouse_up("left", () => {
      if (this.finishResize()) wake();
    });
  }
}
