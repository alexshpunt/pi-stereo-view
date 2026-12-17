// What a tool row says about the background terminals its call started (mockup preset 3).
//
// The row of the launching call is the only place a terminal's outcome lives in the feed: the dock shows what runs, the row
// shows how it ended (`exit 0`, `exit 1`, `stopped`). No second card is drawn for a terminal. The row is found by Pi's call id,
// never by name, so a renamed terminal, a terminal that started before its launch result arrived and a terminal that finished
// before it was seen all land on the same row.
//
// Two sources, the live one first. The store (terminal bridge v1) holds every terminal the manager still keeps, with its exact
// state. When the manager forgot a terminal, or Pi was restarted and the saved session is all that is left, the row falls back
// to the endings Agent IDE saved in the session (`row.terminals`). A terminal that neither source knows leaves the row as the
// ordinary tool row: the feed never claims an outcome it was not told.
import { ACTIVE_STATUSES } from "./rpc-terminal-store.js";

const SIGNALS = { 1: "SIGHUP", 2: "SIGINT", 3: "SIGQUIT", 9: "SIGKILL", 15: "SIGTERM" };
const STOPPED = new Set(["stopped", "cancelled"]);
/** While the launching call itself is still being written, queued or run, the row says that, whatever its terminals do. */
const CALL_IN_FLIGHT = new Set(["generating", "queued", "running"]);

/** `SIGINT` for 2; `signal 40` for a number we have no name for. */
export function signalName(signal) { return SIGNALS[signal] ?? `signal ${signal}`; }

const fromItem = item => ({
  id: item.id, status: item.status, exitCode: item.exitCode, signal: item.signal,
  ms: item.endedAt !== undefined ? Math.max(0, item.endedAt - item.startedAt) : undefined,
});
const fromEnd = end => ({
  id: end.id, status: end.status, exitCode: end.exitCode, signal: end.signal,
  ms: end.elapsedMs ?? (end.endedAt !== undefined && end.startedAt !== undefined ? Math.max(0, end.endedAt - end.startedAt) : undefined),
});

/**
 * The terminals of one row: the live ones, then the saved endings of terminals the store no longer holds.
 * @param {{ callId?: string, terminals?: object[] }} row
 * @param {{ forCall(callId: string): object[] }} store
 */
export function rowTerminals(row, store) {
  if (!row.callId) return [];
  const live = store.forCall(row.callId);
  const known = new Set(live.map(item => item.id));
  return [...live.map(fromItem), ...(row.terminals ?? []).filter(end => !known.has(end.id)).map(fromEnd)];
}

/** How one ended terminal reads in the row, with the tone of its text. */
function ending(entry) {
  const { status, exitCode, signal } = entry;
  if (STOPPED.has(status)) return { label: "stopped", tone: "muted", status: "no-result" };
  // A failed ending (exit != 0, a signal, lost) gets the error-colored dot of the mockup; success and stopped keep the ordinary one.
  if (status === "lost") return { label: "lost", tone: "muted", status: "failed" };
  if (signal !== undefined && status === "completed") return { label: signalName(signal), tone: "muted", status: "failed" };
  if (status === "failed") return { label: exitCode === undefined ? "failed" : `exit ${exitCode}`, tone: "bad", status: "failed" };
  return { label: `exit ${exitCode ?? 0}`, tone: exitCode ? "bad" : "ok", status: exitCode ? "failed" : "completed" };
}

/**
 * The row's terminal state, or null when the row started no terminal we know of.
 * `status` is a tool status for the row's marker: running while a terminal runs, then completed, failed or no-result (stopped).
 * @returns {null | { label: string, tone: "ok" | "bad" | "muted", status: string, durationMs?: number, running: boolean,
 *   count: number, openId: string }}
 */
export function terminalRowState(entries) {
  if (!entries.length) return null;
  const active = entries.filter(entry => ACTIVE_STATUSES.has(entry.status));
  if (active.length) {
    const stopping = active.every(entry => entry.status === "stopping");
    const label = active.length > 1 ? `${active.length} running` : stopping ? "stopping…" : "running";
    return { label, tone: "muted", status: "running", running: true, count: entries.length, openId: active[0].id };
  }
  const ended = entries.map(entry => ({ entry, ...ending(entry) }));
  const times = entries.map(entry => entry.ms).filter(ms => ms !== undefined);
  const durationMs = times.length ? Math.max(...times) : undefined;
  const last = ended.at(-1).entry.id;
  if (ended.length === 1) {
    const [{ label, tone, status }] = ended;
    return { label, tone, status, durationMs, running: false, count: 1, openId: last };
  }
  const bad = ended.filter(item => item.status === "failed").length;
  const label = bad ? `${ended.length} ended · ${bad} failed` : `${ended.length} ended`;
  return { label, tone: ended.some(item => item.tone === "bad") ? "bad" : "muted", status: bad ? "failed" : "completed", durationMs, running: false,
    count: ended.length, openId: last };
}

/**
 * The tool row as it is shown: its own fields, with the terminal's state in place of the launch call's result metrics.
 * Returns the row itself when it started no known terminal.
 */
export function shownRow(row, store) {
  if (row.kind !== "tool" || CALL_IN_FLIGHT.has(row.status)) return row;
  const state = terminalRowState(rowTerminals(row, store));
  if (!state) return row;
  // The call's own duration (82 ms to start the shell) is not what the row is about any more: the terminal's own time is, once it ended.
  return { ...row, status: state.status, durationMs: state.durationMs, duration: undefined, exitCode: undefined,
    terminal: { label: state.label, tone: state.tone, running: state.running, count: state.count, openId: state.openId } };
}

/** A string that changes whenever the shown row would; the virtual list keys its row cache by it. */
export function shownRowKey(row, store) {
  if (row.kind !== "tool" || !row.callId || CALL_IN_FLIGHT.has(row.status)) return "";
  const state = terminalRowState(rowTerminals(row, store));
  return state ? `${state.status}|${state.label}|${state.durationMs ?? ""}` : "";
}
