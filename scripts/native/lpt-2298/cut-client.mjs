// Cuts the ask extension's connection to the broker once (the broker's spike-only hook, which the harness enables with
// SPIKE_ALLOW_DISCONNECT=1 in the Core's environment). The extension dials again by itself; the form must survive that.
//
//   node cut-client.mjs <broker socket>
import { connect } from "node:net";

const [socketPath] = process.argv.slice(2);
if (!socketPath) throw new Error("Usage: node cut-client.mjs <broker socket>");
const socket = connect(socketPath, () => {
  socket.write(JSON.stringify({ op: "subscribe", writable: false }) + "\n");
  socket.write(JSON.stringify({ op: "ask-test-disconnect" }) + "\n");
  setTimeout(() => process.exit(0), 400);
});
socket.on("error", error => { console.error(String(error.message)); process.exit(1); });
