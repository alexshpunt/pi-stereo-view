import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

const { CASE_FILE, CASE_FAILURE, HC_TERMINAL_ID, PI_HERDR_RPC_OWNER } = process.env;
const args = process.argv.slice(2);
const sessionFile = args[args.indexOf("--session") + 1];
const login = process.env.CASE_LOGIN_VALUE ? { login: process.env.CASE_LOGIN_VALUE, path: process.env.PATH,
  loginExec: process.env.HERDR_PI_LOGIN_EXEC, loginShell: process.env.HERDR_PI_LOGIN_SHELL } : {};

if (args[0] !== "--mode") {
  writeFileSync(CASE_FILE + ".tui.next", JSON.stringify({ args, cwd: process.cwd(), pid: process.pid,
    terminal: HC_TERMINAL_ID, view: process.env.PI_HERDR_PANE_VIEW, fence: process.env.PI_HERDR_PANE_FENCE, ...login }));
  renameSync(CASE_FILE + ".tui.next", CASE_FILE + ".tui");
  process.stdin.resume();
} else {
  if (CASE_FAILURE === "child") process.exit(21);
  const sessionId = JSON.parse(readFileSync(sessionFile, "utf8").split("\n")[0]).id;
  // The fixture stands in for Teleport's session_start hook and request sender.
  if (CASE_FAILURE?.startsWith("teleport")) {
    const request = (message, resultFile) => {
      const socket = createConnection(process.env.PI_HERDR_TELEPORT_SOCKET);
      let reply = "";
      socket.on("connect", () => socket.write(JSON.stringify({ version: 1, token: process.env.PI_HERDR_TELEPORT_TOKEN, ...message }) + "\n"));
      socket.on("data", chunk => { reply += chunk; if (reply.includes("\n")) writeFileSync(CASE_FILE + resultFile, reply); });
      socket.on("error", error => writeFileSync(CASE_FILE + resultFile, JSON.stringify({ error: error.message })));
    };
    const record = process.env.PI_HERDR_TELEPORT_RECORD;
    if (record) {
      const operation = JSON.parse(readFileSync(record, "utf8"));
      const isTarget = sessionFile === operation.target.session;
      if (isTarget && CASE_FAILURE === "teleport-exit") process.exit(21);
      const abort = isTarget && CASE_FAILURE === "teleport-abort";
      if (!(isTarget && CASE_FAILURE === "teleport-no-arrival")) {
        request({ op: abort ? "abort" : "arrived", record, id: operation.id, ...(abort ? { error: "fixture verification failed" } : {}) },
          isTarget ? ".target-arrival" : ".source-arrival");
      }
    }
    const input = CASE_FILE + ".teleport-request";
    const watch = setInterval(() => {
      if (!existsSync(input)) return;
      const operation = JSON.parse(readFileSync(input, "utf8"));
      unlinkSync(input);
      request({ op: "restart", record: operation.record }, ".teleport-ack");
    }, 20);
    watch.unref();
  }
  if (CASE_FAILURE === "exit-before-label") setTimeout(() => process.exit(21), 1_000);
  if (CASE_FAILURE !== "label" && CASE_FAILURE !== "exit-before-label") {
    const publishLabel = () => {
      const label = JSON.stringify({ pid: process.pid, session: sessionId,
        rpcOwner: Number(PI_HERDR_RPC_OWNER), inspect: 1 });
      if (process.env.PI_HERDR_TEST_HC) {
        execFileSync(process.env.PI_HERDR_TEST_HC, ["label", HC_TERMINAL_ID, "--json", `herdr.pi=${label}`]);
      } else {
        // Match Core's serialized label updates when the supervisor publishes progress concurrently.
        const child = { parent: process.ppid, recovered: args.includes("--herdr-workflow-recovery"),
          childArgs: args, child: { cwd: process.cwd(), sessionFile, ...login } };
        execFileSync("/usr/bin/flock", ["-x", CASE_FILE + ".lock", process.execPath, "-e", `
          const fs = require("node:fs");
          const [path, label, child] = process.argv.slice(1);
          const record = JSON.parse(fs.readFileSync(path));
          Object.assign(record, JSON.parse(child));
          record.labels["herdr.pi"] = label;
          fs.writeFileSync(path + ".next", JSON.stringify(record));
          fs.renameSync(path + ".next", path);
        `, CASE_FILE, label, JSON.stringify(child)]);
      }
    };
    if (CASE_FAILURE === "delayed-label" || CASE_FAILURE === "cold-delayed-label") setTimeout(publishLabel, 13_000);
    else publishLabel();
  }
  const lines = createInterface({ input: process.stdin });
  let reserved = false;
  let settled = false;
  lines.on("line", line => {
    const { type, id, message, command } = JSON.parse(line);
    if (type === "get_commands") writeFileSync(CASE_FILE + ".commands", "ready");
    if (type === "bash") {
      writeFileSync(CASE_FILE + ".bash", JSON.stringify({ command }));
      console.log(JSON.stringify({ type: "response", id, success: true, data: { output: "fixture listing", exitCode: 0, cancelled: false } }));
      return;
    }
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
      // The staged leaf is the saved session's last entry; the headless pane may reopen a session that already has some.
      const proof = { baseLeaf, count: 0, digest: createHash("sha256").digest("hex") };
      const head = { version: 1, sequence: 1, phase: "requested", request, sessionId, leafId: baseLeaf, boundary: { dev, ino, size }, proof };
      console.log(JSON.stringify({ type: "extension_ui_request", method: "setStatus", statusKey: "stereo-history-head",
        statusText: JSON.stringify(head) }));
      console.log(JSON.stringify({ type: "response", id, success: true, data: { disposition: "handled" } }));
      return;
    }
    if (type === "prompt" && message === "Refresh the preview") {
      console.log(JSON.stringify({ type: "agent_start" }));
      if (CASE_FAILURE === "later-history") {
        // A replaced inode makes a real bounded checkpoint read fail after the relay is ready.
        const { dev, ino, size } = statSync(sessionFile);
        const head = { version: 1, sequence: 2, phase: "settled", sessionId, leafId: "fixture-leaf",
          boundary: { dev, ino: ino + 1, size } };
        console.log(JSON.stringify({ type: "extension_ui_request", method: "setStatus", statusKey: "stereo-history-head",
          statusText: JSON.stringify(head) }));
      }
      settled = true;
      console.log(JSON.stringify({ type: "agent_settled" }));
    }
    if (settled && CASE_FAILURE === "later-composer" && type === "get_available_thinking_levels") {
      console.log(JSON.stringify({ type: "response", id, success: false, error: "Could not refresh the preview fixture." }));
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
    if (CASE_FAILURE === "cold-delayed-label" && type === "get_state") {
      setTimeout(() => console.log(JSON.stringify({ type: "response", id, success: true, data })), 13_500);
    } else console.log(JSON.stringify({ type: "response", id, success: true, data }));
  });
  // An RPC Pi that never exits on EOF must not strand the pane in the return.
  if (CASE_FAILURE?.endsWith("return-timeout")) setInterval(() => {}, 1_000);
  if (CASE_FAILURE === "return-crash") lines.once("close", () => process.exit(24));
}
