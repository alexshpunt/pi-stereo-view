// Dialogs are stub-owned. The caller serializes snapshot, changes and writes to Pi.
export function createPanePendingUi(maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error("Invalid pending UI limit");
  const methods = new Set(["select", "confirm", "input", "editor"]);
  const pending = new Map();
  const activeTools = new Set();
  let used = 0;
  let revision = 0;
  const parse = raw => {
    try {
      const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected object");
      return value;
    } catch (cause) { throw new Error("Invalid Pi UI payload", { cause }); }
  };
  const remove = id => {
    used -= pending.get(id).raw.length;
    pending.delete(id);
    return { type: "pending-ui-remove", revision: ++revision, requestId: id };
  };
  const removeMatching = predicate => {
    const changes = [];
    for (const [id, entry] of pending) if (predicate(entry)) changes.push(remove(id));
    return changes;
  };
  return {
    revision: () => revision,
    observe(raw) {
      const event = parse(raw);
      if (event.type === "agent_end") {
        activeTools.clear();
        return removeMatching(() => true);
      }
      if (event.type === "tool_execution_start" && typeof event.toolCallId === "string") {
        activeTools.add(event.toolCallId);
        return [];
      }
      if (event.type === "tool_execution_end" && typeof event.toolCallId === "string") {
        activeTools.delete(event.toolCallId);
        return removeMatching(entry => entry.owner === event.toolCallId);
      }
      if (event.type !== "extension_ui_request" || !methods.has(event.method)) return [];
      if (typeof event.id !== "string" || !event.id || pending.has(event.id)) throw new Error("Invalid or duplicate Pi dialog ID");
      if (raw.length > maxBytes - used) throw Object.assign(new Error("Pending UI limit exceeded"), { code: "UI_QUOTA" });
      // Pi omits the originating call ID. Attribute only when exactly one tool is active;
      // when ambiguous retain the request until agent_end or an explicit response.
      const owner = activeTools.size === 1 ? activeTools.values().next().value : undefined;
      const changes = [];
      pending.set(event.id, { raw: Buffer.from(raw), event, owner });
      used += raw.length;
      changes.push({ type: "pending-ui-upsert", revision: ++revision, requestId: event.id, byteLength: raw.length });
      return changes;
    },
    snapshot(position) {
      const items = [];
      for (const [id, entry] of pending) {
        items.push({ envelope: { type: "pending-ui-upsert", revision, requestId: id, byteLength: entry.raw.length }, raw: entry.raw });
      }
      items.push({ envelope: { type: "pending-ui-barrier", revision, position } });
      return items;
    },
    // Claim immediately before the single stdin write. An uncertain write is never retried.
    claim(id, raw) {
      const entry = pending.get(id);
      const response = parse(raw);
      if (!entry || response.type !== "extension_ui_response" || response.id !== id) throw new Error("Pi dialog is no longer pending");
      const valid = response.cancelled === true || (entry.event.method === "confirm"
        ? typeof response.confirmed === "boolean"
        : typeof response.value === "string" && (entry.event.method !== "select" ||
          Array.isArray(entry.event.options) && entry.event.options.includes(response.value)));
      if (!valid) throw new Error("Invalid Pi dialog response");
      return remove(id);
    },
  };
}
