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

const flowSummary = flow => ({
  flowId: flow.flowId, title: flow.title, revision: flow.revision, hasDraft: flow.draft !== undefined,
  context: flow.questions?.map(q => ({ clipped: Boolean(q.contextClipped), total: q.contextLength ?? q.context?.length ?? 0 })),
  images: flow.images?.map(({ id, mimeType, bytes, sha256, width, height }) => ({ id, mimeType, bytes, sha256, width, height })) ?? [],
});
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
