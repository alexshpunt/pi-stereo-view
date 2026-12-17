/** @typedef {{id: string, turn?: number, kind: string}} HoverRow */
/** @typedef {"block" | "header" | "clock" | "action"} HoverSlot */

/** @typedef {{x: number, y: number}} Pointer */
/** @typedef {{left: number, top: number, width: number, height: number}} Hitbox */
/** @typedef {{is_focused(): boolean}} FocusControl */

/** A pointer click must not inherit the visibility of the last Tab target. */
export class RpcActivityKeyboardFocus {
  constructor() {
    /** @type {FocusControl | undefined} */
    this.target = undefined;
  }

  /** @param {FocusControl[]} controls */
  record(controls) {
    this.target = controls.find(control => control.is_focused());
  }

  clear() {
    if (!this.target) return false;
    this.target = undefined;
    return true;
  }

  /** @param {(FocusControl | undefined)[]} controls */
  owns(controls) {
    return this.target !== undefined && controls.includes(this.target) && this.target.is_focused();
  }
}

/** @param {Pointer} point @param {Hitbox} box */
function inside(point, box) {
  return point.x >= box.left && point.x < box.left + box.width &&
    point.y >= box.top && point.y < box.top + box.height;
}

/** Nested hitboxes may all own one row; a new row invalidates the old owners. */
export class RpcTurnHover {
  constructor() {
    /** @type {Map<HoverSlot, {row: HoverRow, id: string, bounds?: Hitbox}>} */
    this.owners = new Map();
  }

  /** @param {HoverSlot} slot @param {HoverRow} row @param {string} id @param {Hitbox} [bounds] */
  enter(slot, row, id = row.id, bounds) {
    let changed = false;
    for (const [part, owner] of this.owners) {
      if (owner.row.id === row.id) continue;
      this.owners.delete(part);
      changed = true;
    }
    const previous = this.owners.get(slot);
    if (previous?.id === id && previous.row.turn === row.turn) {
      if (bounds) {
        changed ||= !previous.bounds;
        previous.bounds = bounds;
      }
      return changed;
    }
    this.owners.set(slot, { row, id, bounds });
    return true;
  }

  /** @param {HoverSlot} slot @param {string} id */
  leave(slot, id) {
    return this.owns(slot, id) && this.owners.delete(slot);
  }

  /** @param {string} [rowId] Clear one row, or all rows on pane exit. */
  clear(rowId) {
    let changed = false;
    for (const [slot, owner] of this.owners) {
      if (rowId !== undefined && owner.row.id !== rowId) continue;
      this.owners.delete(slot);
      changed = true;
    }
    return changed;
  }

  /** @param {HoverSlot} slot @param {string} id */
  owns(slot, id) {
    return this.owners.get(slot)?.id === id;
  }

  /** @param {HoverSlot} slot @param {string} rowId */
  ownsRow(slot, rowId) {
    return this.owners.get(slot)?.row.id === rowId;
  }

  /** @param {string} id @param {Pointer} point */
  pointsAtAction(id, point) {
    const action = this.owners.get("action");
    // on_hover can precede the mouse-move event that carries a hitbox.
    return action?.id === id && (!action.bounds || inside(point, action.bounds));
  }

  /** @param {string} rowId @param {Pointer} point */
  rowActionState(rowId, point) {
    const action = this.owners.get("action");
    if (action?.row.id === rowId) return [action.id, !action.bounds || inside(point, action.bounds)];
  }

  /** @param {string} rowId @param {Pointer} point */
  pointsAtRow(rowId, point) {
    for (const [slot, { row, bounds }] of this.owners) {
      if (row.id === rowId && (bounds ? inside(point, bounds) : slot === "action")) return true;
    }
    return false;
  }

  /** Virtualized hitboxes can disappear before GPUI delivers their hover exit. @param {Pointer} point */
  retireOutside(point) {
    let changed = false;
    for (const [slot, {bounds}] of this.owners) {
      if (!bounds || inside(point, bounds)) continue;
      this.owners.delete(slot);
      changed = true;
    }
    return changed;
  }

  /** @param {number} turn */
  highlightsTurn(turn) {
    for (const { row } of this.owners.values()) {
      if (row.turn === turn) return true;
    }
    return false;
  }

  /** @param {HoverRow} row */
  highlightsRow(row) {
    if (this.owns("clock", row.id)) return true;
    if (row.kind !== "assistant" && row.kind !== "user" && row.kind !== "extension-notice") return this.owns("header", row.id);
    // The action can still be hovered when a parent hitbox is rebuilt or
    // reports an exit. Keep painting the layers below that live control.
    return this.owns("block", row.id) || this.owners.get("action")?.row.id === row.id;
  }
}
