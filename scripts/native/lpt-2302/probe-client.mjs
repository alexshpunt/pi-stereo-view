// A second, read-only view of the broker's ask channel, for the harness's own ground truth.
//
//   node probe-client.mjs <broker socket> <output .jsonl>
//
// It subscribes like the mod does (`ask-subscribe`, not writable, so the mod keeps the composer) and appends one JSON line per
// hub record: ask.state / ask.snapshot / ask.flow / ask.closed with ids, titles, revisions and outcomes. Question and
// answer text is never written (the harness's questions are synthetic anyway). It sends nothing else.
import { appendFileSync } from "node:fs";
import { connect } from "node:net";

const [socketPath, output] = process.argv.slice(2);
if (!socketPath || !output) throw new Error("Usage: node probe-client.mjs <broker socket> <output.jsonl>");

// A text is logged as its length and a djb2 hash only (the driver computes the same hash of the text it typed).
const hash = text => { let h = 5381; for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0; return h; };
const textSummary = text => (typeof text === "string" && text ? { len: text.length, hash: hash(text) } : null);
const draftSummary = draft => {
  if (!draft || typeof draft !== "object") return null;
  const answers = {};
  for (const [id, a] of Object.entries(draft.answers ?? {})) {
    answers[id] = {
      values: Array.isArray(a.values) ? a.values.length : 0, customSelected: a.customSelected === true,
      custom: textSummary(a.customText), note: textSummary(a.note),
      noteImages: a.images?.note?.length ?? 0,
      optionNotes: Object.fromEntries(Object.entries(a.optionNotes ?? {}).map(([key, text]) => [key, textSummary(text)])),
    };
  }
  return { step: draft.step, answers, comments: { submit: textSummary(draft.comments?.submit), cancel: textSummary(draft.comments?.cancel) } };
};
const flowSummary = flow => ({ flowId: flow.flowId, title: flow.title, revision: flow.revision, questions: flow.questions?.length,
  hasDraft: flow.draft !== undefined, draft: draftSummary(flow.draft) });
const log = record => appendFileSync(output, JSON.stringify({ t: Date.now(), ...record }) + "\n");

const socket = connect(socketPath);
socket.setEncoding("utf8");
let pending = "";
socket.on("data", text => {
  pending += text;
  for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    let packet;
    try { packet = JSON.parse(line); } catch { continue; }
    if (packet.type === "ask.state") log({ type: packet.type, connected: packet.connected });
    else if (packet.type === "ask.snapshot") log({ type: packet.type, epoch: packet.epoch, seq: packet.seq, flows: packet.flows.map(flowSummary) });
    else if (packet.type === "ask.flow") log({ type: packet.type, epoch: packet.epoch, seq: packet.seq, flow: flowSummary(packet.flow) });
    else if (packet.type === "ask.closed") log({ type: packet.type, epoch: packet.epoch, seq: packet.seq, flowId: packet.flowId, outcome: packet.outcome, opId: packet.opId });
  }
});
socket.on("error", error => { log({ type: "error", message: String(error.message).slice(0, 120) }); process.exit(1); });
socket.on("close", () => { log({ type: "closed" }); process.exit(0); });
socket.write(JSON.stringify({ op: "subscribe", writable: false }) + "\n");
socket.write(JSON.stringify({ op: "ask-subscribe", rq: 1 }) + "\n");
log({ type: "started", pid: process.pid });
