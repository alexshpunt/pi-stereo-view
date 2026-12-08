import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

const { CASE_FILE, CASE_FAILURE, HC_TERMINAL_ID, PI_HERDR_RPC_OWNER } = process.env;
const args = process.argv.slice(2);
const sessionFile = args[args.indexOf("--session") + 1];

if (args[0] !== "--mode") {
  writeFileSync(CASE_FILE + ".tui.next", JSON.stringify({ args, cwd: process.cwd(), pid: process.pid,
    terminal: HC_TERMINAL_ID, view: process.env.PI_HERDR_PANE_VIEW, fence: process.env.PI_HERDR_PANE_FENCE }));
  renameSync(CASE_FILE + ".tui.next", CASE_FILE + ".tui");
  process.stdin.resume();
} else {
  if (CASE_FAILURE === "child") process.exit(21);
  const sessionId = JSON.parse(readFileSync(sessionFile, "utf8")).id;
  if (CASE_FAILURE !== "label") {
    const record = JSON.parse(readFileSync(CASE_FILE));
    record.labels["herdr.pi"] = JSON.stringify({ pid: process.pid, session: sessionId,
      rpcOwner: Number(PI_HERDR_RPC_OWNER), inspect: 1 });
    record.parent = process.ppid;
    record.recovered = args.includes("--herdr-workflow-recovery");
    writeFileSync(CASE_FILE + ".next", JSON.stringify(record));
    renameSync(CASE_FILE + ".next", CASE_FILE);
  }
  const lines = createInterface({ input: process.stdin });
  let reserved = false;
  lines.on("line", line => {
    const { type, id, message } = JSON.parse(line);
    if (type === "prompt" && message.startsWith("/herdr-rpc-fence reserve ")) {
      reserved = true;
      console.log(JSON.stringify({ type: "extension_ui_request", method: "setStatus", statusKey: "herdr-rpc-fence",
        statusText: "reserved:" + message.split(" ").at(-1) }));
    }
    if (type === "prompt" && message.startsWith("/herdr-stereo-history-checkpoint ")) {
      if (CASE_FAILURE === "history") {
        console.log(JSON.stringify({ type: "response", id, success: false, error: "Private tool output must not appear in the label." }));
        return;
      }
      const { request, baseLeaf } = JSON.parse(message.slice(message.indexOf(" ") + 1));
      const { dev, ino, size } = statSync(sessionFile);
      const proof = baseLeaf === null ? { baseLeaf, count: 0, digest: createHash("sha256").digest("hex") } : undefined;
      const head = { version: 1, sequence: 1, phase: "requested", request, sessionId, leafId: null, boundary: { dev, ino, size }, proof };
      console.log(JSON.stringify({ type: "extension_ui_request", method: "setStatus", statusKey: "stereo-history-head",
        statusText: JSON.stringify(head) }));
      console.log(JSON.stringify({ type: "response", id, success: true, data: { disposition: "handled" } }));
      return;
    }
    const data = {
      get_state: { sessionFile, sessionId, model: { provider: "offline", id: reserved ? "new" : "fixture" },
        thinkingLevel: reserved ? "low" : "off", isStreaming: false, isCompacting: false, pendingMessageCount: 0 },
      get_available_thinking_levels: { levels: ["off", "low"] },
      get_available_models: { models: [] },
      get_commands: { commands: [{ name: "paste-composer-control", source: "extension" },
        { name: "herdr-stereo-history-checkpoint", source: "extension" }] },
    }[type];
    console.log(JSON.stringify({ type: "response", id, success: true, data }));
  });
  // An RPC Pi that never exits on EOF must not strand the pane in the return.
  if (CASE_FAILURE.endsWith("return-timeout")) setInterval(() => {}, 1_000);
  if (CASE_FAILURE === "return-crash") lines.once("close", () => process.exit(24));
}
