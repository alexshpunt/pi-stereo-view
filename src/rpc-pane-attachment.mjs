// One fenced broker attachment. The caller serializes dispatch, live output and
// snapshot creation, and pauses Pi stdout while begin/replay is sending.
export function createPaneAttachment({ fence, reattach, journal, ui, mutations, live, proxies, lifecycle, replay, send, resume, exit }) {
  let snapshot;
  let recovery = reattach;
  let closed = false;
  const frame = (envelope, raw) => send({ ...envelope, ...fence }, raw);
  const result = async (requestId, action) => {
    try { await action(); }
    catch (error) {
      await frame({ type: "controller-result", requestId, outcome: "error", reason: error instanceof Error ? error.message : "Controller operation failed" });
      return;
    }
    await frame({ type: "controller-result", requestId, outcome: "ok" });
  };
  const takeSnapshot = async after => {
    if (snapshot) throw new Error("Duplicate pane snapshot");
    snapshot = await replay(journal, ui, after, fence, send, reattach);
  };
  mutations.connect(fence.brokerGeneration);
  return {
    async begin() {
      if (!reattach) await takeSnapshot({ epoch: journal.position().epoch, sequence: 0 });
    },
    async publish(frames) {
      if (closed) throw new Error("Pane attachment is closed");
      for (const item of frames) await frame(item.envelope, item.raw);
    },
    async dispatch(message, raw) {
      if (closed || message.brokerGeneration !== fence.brokerGeneration || message.paneId !== fence.paneId) {
        throw new Error("Pane attachment fence changed");
      }
      if (!snapshot && !["replay", "unrecoverable"].includes(message.type)) throw new Error("Pane snapshot is not ready");
      switch (message.type) {
        case "ack":
          journal.ack({ epoch: message.epoch, sequence: message.sequence });
          await resume();
          return;
        case "replay":
          if (!reattach) throw new Error("Unexpected initial replay");
          await takeSnapshot(message.after);
          return;
        case "reattached":
          if (!recovery || !snapshot || message.position.epoch !== snapshot.position.epoch ||
              message.position.sequence < snapshot.position.sequence || message.position.sequence > journal.position().sequence ||
              message.uiRevision < snapshot.revision || message.uiRevision > ui.revision()) {
            throw new Error("Invalid reattachment barrier");
          }
          recovery = false;
          return;
        case "unrecoverable":
          throw Object.assign(new Error(message.reason), { code: "PANE_UNRECOVERABLE" });
        case "mutation": {
          const accepted = mutations.accept(message.requestId, raw, recovery);
          if (accepted) await frame({ type: "mutation-result", ...accepted });
          if (accepted?.outcome === "unknown") throw new Error("Pi write outcome is unknown");
          return;
        }
        case "pending-ui-response": {
          if (recovery) throw new Error("Dialog response received during recovery");
          const change = live.answer(message.requestId, raw);
          await frame(change);
          return;
        }
        case "controller-start":
          await result(message.requestId, async () => {
            proxies.setTargets(fence.brokerGeneration, { gui: message.socket, ...message.bridgeTargets });
            try { await lifecycle.start(proxies.paths.gui); }
            catch (error) { proxies.clearTargets(); throw error; }
          });
          return;
        case "controller-ready":
          await result(message.requestId, () => lifecycle.ready());
          return;
        case "controller-status":
          lifecycle.status(message.state);
          return;
        case "controller-startup-phase":
          lifecycle.phase(message);
          return;
        case "controller-startup-progress":
          lifecycle.progress(message);
          return;
        case "controller-stop":
          await result(message.requestId, () => lifecycle.stop(message));
          return;
        case "controller-exit":
          await exit(message.reason);
          return;
        default:
          throw new Error("Unexpected pane attachment message");
      }
    },
    async close() {
      if (closed) return;
      try { await frame({ type: "pane-close" }); }
      finally { closed = true; mutations.disconnect(); proxies.clearTargets(); }
    },
    disconnect() {
      if (closed) return;
      closed = true;
      mutations.disconnect();
      proxies.clearTargets();
    },
  };
}
