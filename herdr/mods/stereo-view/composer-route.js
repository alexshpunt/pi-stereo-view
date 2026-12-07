const ACTIONS = new Set(["pageup", "pagedown", "home", "end", "search", "dialog-focus"]);
/** How long a `herdr.composer` label counts as a live composer: it is refreshed every three seconds. */
const COMPOSER_LIVE_MS = 10000;

/** Address the keyboard handover to the composer field of one pane (a mod command reaches every shown copy). */
export function composerFieldCommand(pane) {
  if (typeof pane !== "string" || !pane) return undefined;
  return `paste-composer.field:${encodeURIComponent(pane)}:focus`;
}

/** Whether a composer footer is alive for the terminal whose labels these are. */
export function composerAlive(labels, now = Date.now()) {
  const stamp = Number(labels?.["herdr.composer"]);
  return Number.isFinite(stamp) && now - stamp >= -COMPOSER_LIVE_MS && now - stamp <= COMPOSER_LIVE_MS;
}

/** Accept a broadcast only when it names this exact pane and a known action. */
export function composerRoute(command, pane) {
  if (typeof command !== "string" || typeof pane !== "string") return undefined;
  const parts = command.split(":");
  if (parts.length !== 3 || parts[0] !== "composer" || !ACTIONS.has(parts[2])) return undefined;
  try {
    return decodeURIComponent(parts[1]) === pane ? parts[2] : undefined;
  } catch {
    return undefined;
  }
}

// ---- Answer mode (LPT-2296): the pane-scoped link between the ask_user form and the composer ----

/**
 * What a pane's answer editor asks of the broker (relayed to the ask runtime). Each is one request on the existing view
 * socket; none of them is a prompt to the agent. The broker's channel implements them; the composer only uses these names.
 */
export const ANSWER_OPS = Object.freeze({ edit: "ask-edit", commit: "ask-commit", image: "ask-image", complete: "ask-complete" });

/**
 * Turn a broker reply into what the editor's client expects, or throw when the effect is unknown.
 * A reply that is missing or malformed is uncertain: the client repeats the same operation id, it never invents a new one.
 */
export function normalizeAnswerReply(op, reply) {
  if (!reply || typeof reply !== "object") throw new Error("The answer was not confirmed.");
  if (op === ANSWER_OPS.complete) {
    if (reply.error) return [];
    return Array.isArray(reply.items) ? reply.items.filter(item => typeof item === "string") : [];
  }
  if (reply.error === "stale" && reply.current && Number.isInteger(reply.current.revision) && typeof reply.current.text === "string") {
    return { ok: false, code: "stale", current: { revision: reply.current.revision, text: reply.current.text } };
  }
  if (reply.error) return { ok: false, code: typeof reply.error === "string" ? reply.error.slice(0, 40) : "failed", message: typeof reply.message === "string" ? reply.message.slice(0, 200) : undefined };
  if (op === ANSWER_OPS.edit) {
    if (!Number.isInteger(reply.revision)) throw new Error("The answer was not confirmed.");
    return { ok: true, revision: reply.revision };
  }
  return { ok: true };
}

/** The editor's transport over one request function, `request(op, fields) -> reply` (the view's client). */
export function createAnswerTransport(request) {
  const call = async (op, fields) => normalizeAnswerReply(op, await request(op, fields));
  return {
    edit: fields => call(ANSWER_OPS.edit, fields),
    commit: fields => call(ANSWER_OPS.commit, fields),
    image: fields => call(ANSWER_OPS.image, fields),
    complete: prefix => call(ANSWER_OPS.complete, { prefix }),
  };
}

const answerRoutes = new Map();

/**
 * One answer route per pane, shared by every copy of the mod (the pane's view, the composer and the floating answer
 * window are copies that share module state). The overlay copy finds its route by the pane in its props.
 */
export function registerAnswerRoute(pane, route) {
  if (typeof pane !== "string" || !pane) return () => {};
  answerRoutes.set(pane, route);
  return () => {
    if (answerRoutes.get(pane) === route) answerRoutes.delete(pane);
  };
}

export function answerRouteOf(pane) {
  return typeof pane === "string" ? answerRoutes.get(pane) : undefined;
}
