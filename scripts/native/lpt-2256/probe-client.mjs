// A second view of the broker's terminal channel, for the harness's own ground truth (LPT-2256 version).
//
//   node probe-client.mjs <broker socket> <output .jsonl>
//
// Besides the hub records it answers read requests: a line `{"rq":N,"id":"<terminal id>"}` appended to `<output>.cmd`
// sends `terminal read` for that id and logs `{type:"response",rq,result|error}` (text cut to 200 characters). Reads are
// allowed for any view; this client is never the composer's owner, so it cannot stop or type.
// It subscribes like the mod does (`terminal-subscribe`, not writable, so the mod keeps the composer) and appends one JSON
// line per hub record: snapshot / changed / removed / state, with the item fields the harness asserts on. It sends nothing
// else. Synthetic terminals only.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";

const [socketPath, output] = process.argv.slice(2);
if (!socketPath || !output) throw new Error("Usage: node probe-client.mjs <broker socket> <output.jsonl>");

const summary = item => ({ id: item.id, name: item.name, source: item.source, status: item.status, background: item.background,
  tail: item.tail, startedAt: item.startedAt, endedAt: item.endedAt, exitCode: item.exitCode, signal: item.signal, size: item.size,
  origin: item.origin, cwd: item.cwd, command: item.command });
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
    if (packet.type === "terminal.state") log({ type: packet.type, connected: packet.connected });
    else if (packet.type === "terminal.snapshot") log({ type: packet.type, generation: packet.generation, seq: packet.seq, items: packet.items.map(summary) });
    else if (packet.type === "terminal.changed") log({ type: packet.type, generation: packet.generation, seq: packet.seq, item: summary(packet.item) });
    else if (packet.type === "terminal.removed") log({ type: packet.type, generation: packet.generation, seq: packet.seq, id: packet.id });
    else if (packet.type === "response") {
      const { result } = packet;
      log({ type: "response", rq: packet.rq, error: result?.error ?? packet.error, ended: result?.ended, size: result?.size,
        text: typeof result?.text === "string" ? result.text.slice(-200) : undefined });
    }
  }
});
socket.on("error", error => { log({ type: "error", message: String(error.message).slice(0, 120) }); process.exit(1); });
socket.on("close", () => { log({ type: "closed" }); process.exit(0); });
socket.write(JSON.stringify({ op: "subscribe", writable: false }) + "\n");
socket.write(JSON.stringify({ op: "terminal-subscribe", rq: 1 }) + "\n");
log({ type: "started", pid: process.pid });
let handled = 0;
setInterval(() => {
  if (!existsSync(output + ".cmd")) return;
  const lines = readFileSync(output + ".cmd", "utf8").split("\n").filter(Boolean);
  for (; handled < lines.length; handled++) {
    let command;
    try { command = JSON.parse(lines[handled]); } catch { continue; }
    socket.write(JSON.stringify({ op: "terminal", call: "read", rq: command.rq, id: command.id }) + "\n");
  }
}, 250).unref();
