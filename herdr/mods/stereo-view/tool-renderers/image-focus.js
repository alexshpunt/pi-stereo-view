// The App hands the keyboard back to the pane when the overlay disappears.
// Retain the exact source control rather than letting that handoff pick the editor.
export class ToolImageFocus {
  constructor(createHandle) {
    this.createHandle = createHandle;
    this.origin = undefined;
    this.pending = false;
  }

  open(row, key) {
    this.origin = { row, key, handle: this.origin?.handle ?? this.createHandle() };
    this.pending = true;
  }

  handle(row, key) {
    const origin = this.origin;
    if (origin?.row === row && origin.key === key) return origin.handle;
  }

  restore(isMounted) {
    if (!this.pending) return false;
    this.pending = false;
    if (!isMounted(this.origin.row)) {
      this.clear();
      return false;
    }
    this.origin.handle.focus();
    return true;
  }

  clear() {
    this.origin?.handle.release();
    this.origin = undefined;
    this.pending = false;
  }
}
