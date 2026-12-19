import { displayedText, herdrDelivery, plannotatorDecision } from "./rpc-message-text.js";

/** @typedef {import("./rpc-gui-history.js").RpcPreviewRow} RpcPreviewRow */
/** @typedef {import("./rpc-gui-history.js").RpcDeliveryRow} RpcDeliveryRow */
/** @typedef {import("./rpc-gui-history.js").RpcDelivery} RpcDelivery */
/** @typedef {import("./rpc-gui-history.js").RpcSendActivityRow} RpcSendActivityRow */

/** Place visible session cards and older Herdr delivery prompts in the work lane. */
export class RpcGuiHistory {
  /** @type {WeakMap<RpcPreviewRow, { delivery: RpcDelivery | null }>} */
  #envelopes = new WeakMap();
  /** @type {WeakMap<RpcPreviewRow, RpcPreviewRow | RpcDeliveryRow>} */
  #projected = new WeakMap();
  /** @type {WeakMap<RpcPreviewRow, RpcSendActivityRow>} */
  #sendActivity = new WeakMap();

  /** @param {readonly RpcPreviewRow[]} rows */
  project(rows) {
    let sourceTurn = 0;
    let turn = 0;
    let worked = false;
    /** @type {(RpcPreviewRow | RpcDeliveryRow | RpcSendActivityRow)[]} */
    const result = [];
    for (const row of rows) {
      if (row.pendingSend) {
        const delivery = row.kind === "user" ? this.#delivery(row) : null;
        if (!delivery) result.push(row);
        continue;
      }
      // An ephemeral notice belongs to the current turn without creating a turn boundary.
      if (row.kind === "extension-notice") {
        result.push(row.turn === turn ? row : { ...row, turn });
        continue;
      }
      const current = typeof row.turn === "number" ? row.turn : sourceTurn;
      const advance = Math.max(0, current - sourceTurn);
      sourceTurn = current;
      const delivery = row.kind === "user" || row.kind === "session-card" ? this.#delivery(row) : null;
      // Chat-only answers must not alter History's turn numbering.
      if (row.chatOnly && delivery) {
        result.push({ ...row, kind: "delivery", turn, delivery });
        continue;
      }

      if (delivery && row.kind === "user") {
        // The broker counted this as input. Keep any additional boundaries for
        // hidden history events, and treat the delivery itself as work here.
        turn += Math.max(0, advance - 1);
        worked = true;
      } else if (row.kind === "user" && row.sendReceipt?.mode !== "steer") {
        turn += Math.max(advance, turn === 0 || worked ? 1 : 0);
        worked = false;
      } else {
        turn += advance;
        worked = true;
      }

      let projected = this.#projected.get(row);
      if (!delivery && turn === current) projected = row;
      else if (!projected || projected.turn !== turn) {
        projected = delivery
          ? { ...row, kind: "delivery", turn, delivery,
            ...(row.sendReceipt?.pendingId ? { id: row.sendReceipt.pendingId, sourceId: row.id } : {}) }
          : { ...row, turn };
        this.#projected.set(row, projected);
      }
      result.push(projected);
      if (row.sendReceipt && row.sendReceipt.mode !== "steer" && row.kind === "user" && !delivery) {
        let marker = this.#sendActivity.get(row);
        if (marker?.turn !== turn) {
          marker = { id: `${row.id}.send-receipt`, kind: "send-receipt", turn,
            text: displayedText(row), sendReceipt: row.sendReceipt, clock: row.receiptClock };
          this.#sendActivity.set(row, marker);
        }
        result.push(marker);
      }
    }
    return result;
  }

  /** @param {RpcPreviewRow} row */
  #delivery(row) {
    let cached = this.#envelopes.get(row);
    if (!cached) {
      const text = displayedText(row);
      if (row.kind === "session-card") {
        const envelope = row.herdr ? herdrDelivery(text) : null;
        cached = { delivery: { ...envelope, body: envelope?.body ?? text ?? "",
          title: row.title ?? "Session notice", caption: row.caption, herdr: row.herdr } };
      } else {
        const decision = plannotatorDecision(text);
        cached = { delivery: decision ? { title: "Plannotator", caption: `${decision.outcome}${decision.comments ? `, ${decision.comments} ${decision.comments === 1 ? "comment" : "comments"}` : ""}`, body: decision.body, plannotator: decision } : herdrDelivery(text) };
      }
      this.#envelopes.set(row, cached);
    }
    return cached.delivery;
  }
}
