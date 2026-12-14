// Serialize each live record before the UI and command effects derived from it.
// The caller fences frames and sends them in order, or discards them while detached.
export function createPaneLive(createStream, journal, ui, mutations, maxRecordBytes, write, headless = false) {
  let frames;
  const stream = createStream(journal, maxRecordBytes, (position, bytes) => {
    const raw = bytes.toString("utf8");
    frames.push({ envelope: { type: "record", ...position, byteLength: bytes.length }, raw });
    for (const change of ui.observe(bytes)) {
      frames.push({ envelope: change, ...(change.type === "pending-ui-upsert" ? { raw } : {}) });
    }
    const result = mutations.complete(raw);
    if (result) frames.push({ envelope: { type: "mutation-result", requestId: result.requestId,
      outcome: "completed", byteLength: Buffer.byteLength(result.raw) }, raw: result.raw });
  }, headless);
  function collect(operation) {
    frames = [];
    try {
      const writable = operation();
      if (!headless && !writable && journal.blockedByUnsettledTurn()) {
        throw Object.assign(new Error("The retained Pi turn exceeds spool capacity"), { code: "PANE_UNRECOVERABLE" });
      }
      return { writable, frames, ...(!writable ? { reason: stream.blockedReason() } : {}) };
    } finally { frames = undefined; }
  }
  return {
    write(chunk) { return collect(() => stream.write(chunk)); },
    resume() { return collect(() => stream.resume()); },
    end() { stream.end(); },
    answer(id, raw) {
      if (typeof raw !== "string" || raw.includes("\n")) throw new Error("Invalid Pi dialog response");
      const change = ui.claim(id, Buffer.from(raw));
      // Once claimed, an uncertain write is never retried, even when it throws.
      write(raw + "\n");
      return change;
    },
  };
}
