// The supervisor supplies its spool; this source is staged before process replacement.
export function createPaneJournal(spool, epoch, sessionId) {
  if (typeof epoch !== "string" || !epoch) throw new Error("A stream epoch is required");
  if (typeof sessionId !== "string" || !sessionId) throw new Error("A session ID is required");
  let sequence = 0;
  let acknowledged = 0;
  const turns = [];
  const position = value => ({ epoch, sequence: value });
  const checkPosition = value => {
    if (!value || value.epoch !== epoch || !Number.isSafeInteger(value.sequence) || value.sequence < 0) {
      throw Object.assign(new Error("Invalid journal position"), { code: "SPOOL_GAP" });
    }
  };
  const release = () => {
    while (turns[0]?.settled !== undefined && turns[0].settled <= acknowledged) turns.shift();
    const through = turns.length ? Math.min(acknowledged, turns[0].start - 1) : acknowledged;
    spool.release(through);
  };
  return {
    position: () => position(sequence),
    acknowledged: () => position(acknowledged),
    historyHead() {
      const head = spool.historyHead();
      return head && { ...position(head.sequence), record: head.record };
    },
    // Retain ended turns until the post-persistence settled head is acknowledged.
    turnStart: () => turns.length ? position(turns[0].start) : null,
    // No acknowledgement can free this prefix until another Pi record settles the turn.
    blockedByUnsettledTurn: () => !!turns.length && turns[0].settled === undefined && acknowledged >= turns[0].start - 1,
    append(record) {
      let event;
      try { event = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(record)); }
      catch (cause) { throw Object.assign(new Error("Invalid Pi record", { cause }), { code: "SPOOL_RECORD" }); }
      if (!event || typeof event !== "object" || Array.isArray(event) || typeof event.type !== "string" || !event.type) {
        throw Object.assign(new Error("Invalid Pi record"), { code: "SPOOL_RECORD" });
      }
      const active = turns.at(-1);
      if (event?.type === "agent_start" && active && active.end === undefined ||
          event?.type === "agent_end" && (!active || active.end !== undefined)) {
        throw Object.assign(new Error("Inconsistent Pi turn boundary"), { code: "SPOOL_GAP" });
      }
      const next = spool.append(record);
      if (next !== sequence + 1) throw Object.assign(new Error("Noncontiguous Pi stream"), { code: "SPOOL_GAP" });
      sequence = next;
      if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "stereo-history-head") {
        spool.pinHistory(sequence, record);
        let head;
        try { head = JSON.parse(event.statusText); } catch { /* Invalid proof cannot release a turn. */ }
        const integer = value => Number.isSafeInteger(value) && value >= 0;
        const entryId = value => typeof value === "string" && value.length > 0 && value.length <= 512;
        const boundary = head?.boundary;
        const validBoundary = boundary === null || (boundary && integer(boundary.dev) && integer(boundary.ino) && integer(boundary.size));
        if (typeof event.statusText === "string" && Buffer.byteLength(event.statusText) <= 16 * 1024 &&
            head?.version === 1 && head.phase === "settled" && integer(head.sequence) && head.sequence > 0 &&
            head.sessionId === sessionId && (head.leafId === null || entryId(head.leafId)) && validBoundary &&
            head.request === undefined && head.proof === undefined) {
          for (const turn of turns) if (turn.end !== undefined && turn.settled === undefined) turn.settled = sequence;
        }
      }
      if (event.type === "agent_start") turns.push({ start: sequence });
      else if (event.type === "agent_end") active.end = sequence;
      return position(sequence);
    },
    ack(value) {
      checkPosition(value);
      if (value.sequence > sequence) throw Object.assign(new Error("Acknowledgement is ahead of Pi"), { code: "SPOOL_GAP" });
      spool.ack(value.sequence);
      acknowledged = Math.max(acknowledged, value.sequence);
      release();
    },
    *replay(after) {
      checkPosition(after);
      for (const entry of spool.replay(after.sequence + 1)) yield { ...position(entry.sequence), record: entry.record };
    },
  };
}
