import { displayedText, herdrDelivery } from "./rpc-message-text.js";

/** @typedef {import("./rpc-gui-history.js").RpcPreviewRow} RpcPreviewRow */
/** @typedef {import("./rpc-gui-history.js").RpcDeliveryRow} RpcDeliveryRow */
/** @typedef {import("./rpc-gui-history.js").RpcDelivery} RpcDelivery */

/** Interpret text-only delivery envelopes in GUI v2, not in the broker or TUI. */
export class RpcGuiHistory {
  /** @type {WeakMap<RpcPreviewRow, { delivery: RpcDelivery | null }>} */
  #envelopes = new WeakMap();
  /** @type {WeakMap<RpcPreviewRow, RpcPreviewRow | RpcDeliveryRow>} */
  #projected = new WeakMap();

  /** @param {readonly RpcPreviewRow[]} rows */
  project(rows) {
    let sourceTurn = 0;
    let turn = 0;
    let worked = false;
    return rows.map(row => {
      const current = typeof row.turn === "number" ? row.turn : sourceTurn;
      const advance = Math.max(0, current - sourceTurn);
      sourceTurn = current;
      const delivery = row.kind === "user" ? this.#delivery(row) : null;

      if (delivery) {
        // The broker counted this as input. Keep any additional boundaries for
        // hidden history events, and treat the delivery itself as work here.
        turn += Math.max(0, advance - 1);
        worked = true;
      } else if (row.kind === "user") {
        turn += Math.max(advance, turn === 0 || worked ? 1 : 0);
        worked = false;
      } else {
        turn += advance;
        worked = true;
      }

      if (!delivery && turn === current) return row;
      const previous = this.#projected.get(row);
      if (previous?.turn === turn) return previous;
      const projected = delivery
        ? /** @type {const} */ ({ ...row, kind: "delivery", turn, delivery })
        : { ...row, turn };
      this.#projected.set(row, projected);
      return projected;
    });
  }

  /** @param {RpcPreviewRow} row */
  #delivery(row) {
    let cached = this.#envelopes.get(row);
    if (!cached) {
      cached = { delivery: herdrDelivery(displayedText(row)) };
      this.#envelopes.set(row, cached);
    }
    return cached.delivery;
  }
}
