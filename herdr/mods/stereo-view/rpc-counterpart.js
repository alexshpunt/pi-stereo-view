/** @typedef {import("./rpc-counterpart.js").RpcHistoryRow} RpcHistoryRow */
/** @typedef {import("./rpc-counterpart.js").RpcCounterpart} RpcCounterpart */
/** @typedef {{ chat?: string, activity?: string }} Source */

/** @param {RpcHistoryRow} row */
const columnOf = row => row.kind === "tool" || row.kind === "reasoning" || row.kind === "delivery" || row.kind === "send-receipt" ? "activity" : "chat";

/** @param {RpcHistoryRow} row */
const ownerOf = row => row.id.split(".", 1)[0];

/**
 * A delivery precedes the reply it triggered, not the closest tool; when no
 * reply has arrived yet, keep its link in the current turn if possible.
 * @param {readonly RpcHistoryRow[]} rows
 * @param {number} index
 * @param {number} turn
 */
function deliveryTarget(rows, index, turn) {
  for (let next = index + 1; rows[next]?.turn === turn; next++) {
    if (rows[next].kind === "assistant") return rows[next].id;
  }
  for (let prev = index - 1; rows[prev]?.turn === turn; prev--) {
    const row = rows[prev];
    if (row.kind === "user") return row.id;
    if (row.kind !== "assistant") continue;
    const owner = ownerOf(row);
    let id = row.id;
    while (prev > 0 && rows[prev - 1].turn === turn && ownerOf(rows[prev - 1]) === owner) {
      const earlier = rows[--prev];
      if (earlier.kind === "assistant") id = earlier.id;
    }
    return id;
  }
  return undefined;
}

/**
 * Do not keep jumping to an old delivery once a reply has already followed
 * it. Parts of one assistant message share the same counterpart.
 * @param {readonly RpcHistoryRow[]} rows
 * @param {number} index
 * @param {number} turn
 */
function replyDelivery(rows, index, turn) {
  const owner = ownerOf(rows[index]);
  for (let prev = index - 1; rows[prev]?.turn === turn; prev--) {
    const row = rows[prev];
    if (ownerOf(row) === owner) continue;
    if (row.kind === "delivery") return row.id;
    if (row.kind === "user" || row.kind === "assistant") break;
  }
  return undefined;
}

/**
 * Resolve a Go to target against the ordered split history. Go to changes the
 * visible pane and scroll position, not the Pi session or the current branch.
 * @param {readonly RpcHistoryRow[]} rows
 * @param {string} sourceId
 * @returns {RpcCounterpart | undefined}
 */
export function rpcCounterpart(rows, sourceId) {
  /** @type {Map<string, { message: Source, tools: Source[] }>} */
  const groups = new Map();
  /** @type {Source | undefined} */
  let source;
  const sourceIndex = rows.findIndex(row => row.id === sourceId);
  if (sourceIndex < 0) return undefined;
  const sourceRow = rows[sourceIndex];
  if (sourceRow.kind === "delivery" && sourceRow.turn !== undefined) {
    const id = deliveryTarget(rows, sourceIndex, sourceRow.turn);
    if (id) return { column: "chat", id };
  }
  /** @type {"chat" | "activity" | undefined} */
  let from;

  for (const row of rows) {
    const owner = ownerOf(row);
    let group = groups.get(owner);
    if (!group) {
      group = { message: {}, tools: [] };
      groups.set(owner, group);
    }
    const column = columnOf(row);
    const block = row.kind === "tool" ? { activity: row.id } : group.message;
    if (row.kind === "tool") group.tools.push(block);
    else block[column] ??= row.id;
    if (row.id === sourceId) {
      source = block;
      from = column;
    }
  }

  if (!source || !from) return undefined;
  const column = from === "chat" ? "activity" : "chat";
  if (sourceRow.kind === "assistant" && sourceRow.turn !== undefined && !source.activity) {
    const id = replyDelivery(rows, sourceIndex, sourceRow.turn);
    if (id) return { column: "activity", id };
  }

  // Pi lays out the assistant's message as a single native source before its
  // separate tool sources, even when the RPC stream interleaves their parts.
  let seen = false;
  let before;
  let after;
  for (const { message, tools } of groups.values()) {
    for (const block of [message, ...tools]) {
      if (block === source) {
        seen = true;
        continue;
      }
      const anchor = block[column];
      if (!anchor) continue;
      if (seen) after ??= anchor;
      else before = anchor;
    }
  }

  const id = source[column] ?? (from === "chat" ? after ?? before : before ?? after);
  return id === undefined ? undefined : { column, id };
}
