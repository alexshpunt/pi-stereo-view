// Frozen shapes of ask bridge v1 records (LPT-2296 spike). The hub's records to a view, and the extension's to the hub,
// have the same shape; the hub adds `at`. A change that removes or renames a field is a new version.

export const QUESTION = {
  id: "color", label: "Color", prompt: "Pick a color", type: "single",
  options: [{ value: "blue", label: "Blue", recommended: true }, { value: "red", label: "Red", description: "Warm" }],
};

export function flow(flowId = "tool:call-1", overrides: Record<string, unknown> = {}) {
  return { flowId, toolCallId: "call-1", title: "Spike", createdAt: 1000, revision: 1, questions: [QUESTION], ...overrides };
}

export const state = (connected: boolean) => ({ v: 1, at: 5000, type: "ask.state", connected });
export const snapshot = (epoch: string, seq: number, flows: unknown[], session: string | null = "s1", aside = false) =>
  ({ v: 1, at: 5000, type: "ask.snapshot", epoch, seq, session, aside, flows });

/** A queued background form (LPT-2300): the extension marks it and gives it a place at the surface. */
export const background = (flowId: string, order: number, overrides: Record<string, unknown> = {}) =>
  flow(flowId, { background: true, requestId: `req-${flowId}`, order, createdAt: 1000 + order, title: flowId, ...overrides });
export const changed = (epoch: string, seq: number, f: unknown) => ({ v: 1, at: 5000, type: "ask.flow", epoch, seq, flow: f });
export const closed = (epoch: string, seq: number, flowId: string, outcome: string, opId?: string) =>
  ({ v: 1, at: 5000, type: "ask.closed", epoch, seq, flowId, outcome, ...(opId ? { opId } : {}) });

/** The field lists a record must keep (tests compare keys, so an accidental rename fails). */
export const FIELDS = {
  flow: ["createdAt", "flowId", "questions", "revision", "toolCallId"],
  question: ["id", "options", "prompt"],
  snapshot: ["at", "epoch", "flows", "seq", "session", "type", "v"],
};
