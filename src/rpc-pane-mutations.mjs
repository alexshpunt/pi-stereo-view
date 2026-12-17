// A controller uses its broker generation and a monotonically increasing counter
// as both the wire mutation ID and Pi command ID. Only in-flight writes need storage.
function recoveryRead(command) {
  const reads = new Set(["get_state", "get_commands", "get_available_models", "get_available_thinking_levels"]);
  return reads.has(command.type) && Object.keys(command).every(key => key === "type" || key === "id");
}

export function createPaneMutations(maxInFlight, write) {
  if (!Number.isSafeInteger(maxInFlight) || maxInFlight <= 0 || typeof write !== "function") {
    throw new Error("Invalid mutation in-flight limit");
  }
  let generation;
  let connected = false;
  let lastCounter = 0;
  const pending = new Map();
  const waiters = new Set();
  const rejected = (requestId, reason) => ({ requestId, outcome: "rejected", reason });
  return {
    connect(nextGeneration) {
      if (connected || pending.size || typeof nextGeneration !== "string" || !nextGeneration) throw new Error("Invalid mutation generation or unsettled writes");
      if (generation !== nextGeneration) { generation = nextGeneration; lastCounter = 0; }
      connected = true;
    },
    accept(requestId, raw, recovering = false) {
      let command;
      try { command = JSON.parse(raw); } catch { return rejected(requestId, "Invalid Pi command"); }
      if (!connected || typeof requestId !== "string" || typeof raw !== "string" || raw.includes("\n") ||
          !command || typeof command !== "object" || Array.isArray(command) ||
          typeof command.type !== "string" || !command.type || command.type === "extension_ui_response" ||
          command.id !== requestId || !requestId.startsWith(`${generation}:`)) return rejected(requestId, "Invalid Pi command");
      if (recovering && !recoveryRead(command)) return rejected(requestId, "Pi recovery is not ready for this command");
      const suffix = requestId.slice(generation.length + 1);
      if (!/^[1-9][0-9]*$/.test(suffix)) return rejected(requestId, "Invalid mutation counter");
      const counter = Number(suffix);
      if (!Number.isSafeInteger(counter) || counter <= lastCounter) return rejected(requestId, "Mutation ID already used");
      if (pending.size >= maxInFlight) return rejected(requestId, "Too many in-flight mutations");
      lastCounter = counter;
      pending.set(requestId, requestId);
      try { write(raw + "\n"); }
      catch {
        // A write that threw may already have reached the child. Fence further
        // requests until its response arrives or the pane is replaced.
        connected = false;
        return { requestId, outcome: "unknown" };
      }
    },
    complete(raw) {
      const event = JSON.parse(raw);
      if (event?.type !== "response" || typeof event.id !== "string" || !pending.has(event.id)) return;
      pending.delete(event.id);
      if (!pending.size) for (const resolve of waiters) resolve();
      if (connected) return { requestId: event.id, outcome: "completed", raw };
    },
    unsettled() { return pending.size; },
    waitForSettled(signal) {
      signal?.throwIfAborted();
      if (!pending.size) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const finish = error => {
          waiters.delete(done);
          signal?.removeEventListener("abort", abort);
          if (error !== undefined) reject(error); else resolve();
        };
        const done = () => finish();
        const abort = () => finish(signal.reason);
        waiters.add(done);
        signal?.addEventListener("abort", abort, { once: true });
      });
    },
    disconnect() {
      connected = false;
      // Preserve uncertain writes until Pi's matching response proves they have
      // finished. A replacement must not attach while any remain unsettled.
      return Array.from(pending.values(), requestId => ({ requestId, outcome: "unknown" }));
    },
  };
}
