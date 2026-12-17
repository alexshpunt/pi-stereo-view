// The caller pauses Pi output and serializes UI responses while this snapshot is sent.
// A replay gap or an unexpected concurrent change must fail this attachment closed.
export async function replayPaneSnapshot(journal, ui, after, fence, send, reattach = false) {
  const position = journal.position();
  const turn = journal.turnStart();
  if (!after || after.epoch !== position.epoch || !Number.isSafeInteger(after.sequence) || after.sequence < 0 ||
      after.sequence > position.sequence || (turn && after.sequence >= turn.sequence)) {
    throw Object.assign(new Error("Replay skips a required turn boundary"), { code: "SPOOL_GAP" });
  }
  const revision = ui.revision();
  const snapshot = ui.snapshot(position);
  const unchanged = () => {
    const now = journal.position();
    if (now.epoch !== position.epoch || now.sequence !== position.sequence || ui.revision() !== revision) {
      throw Object.assign(new Error("Pane changed during snapshot"), { code: "SPOOL_GAP" });
    }
  };
  if (reattach) {
    const head = journal.historyHead();
    if (!head || head.epoch !== position.epoch || head.sequence > position.sequence) {
      throw Object.assign(new Error("Missing pinned history head"), { code: "SPOOL_GAP" });
    }
    const raw = head.record.subarray(0, -1).toString("utf8");
    await send({ type: "history-head", ...fence, epoch: head.epoch, sequence: head.sequence, byteLength: Buffer.byteLength(raw) }, raw);
    unchanged();
  }
  for (const entry of journal.replay(after)) {
    unchanged();
    const raw = entry.record.subarray(0, -1).toString("utf8");
    await send({ type: "record", ...fence, epoch: entry.epoch, sequence: entry.sequence, byteLength: Buffer.byteLength(raw) }, raw);
  }
  for (const item of snapshot) {
    unchanged();
    await send({ ...item.envelope, ...fence }, item.raw?.toString("utf8"));
  }
  unchanged();
  return { position, revision };
}
