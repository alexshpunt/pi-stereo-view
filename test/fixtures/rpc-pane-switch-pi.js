import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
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
  const sessionId = JSON.parse(readFileSync(sessionFile, "utf8")).id;
  if (CASE_FAILURE !== "label") {
    const label = JSON.stringify({ pid: process.pid, session: sessionId,
      rpcOwner: Number(PI_HERDR_RPC_OWNER), inspect: 1 });
    if (process.env.PI_HERDR_TEST_HC) {
      execFileSync(process.env.PI_HERDR_TEST_HC, ["label", HC_TERMINAL_ID, "--json", `herdr.pi=${label}`]);
    } else {
      const record = JSON.parse(readFileSync(CASE_FILE));
      record.labels["herdr.pi"] = label;
      record.parent = process.ppid;
      record.recovered = args.includes("--herdr-workflow-recovery");
      record.child = { cwd: process.cwd(), sessionFile, ...login };
      writeFileSync(CASE_FILE + ".next", JSON.stringify(record));
      renameSync(CASE_FILE + ".next", CASE_FILE);
    }
  }
  const lines = createInterface({ input: process.stdin });
  let reserved = false;
  let settled = false;
  lines.on("line", line => {
    const { type, id, message } = JSON.parse(line);
    if (type === "prompt" && message.startsWith("/herdr-rpc-fence reserve ")) {
      reserved = true;
      console.log(JSON.stringify({ type: "extension_ui_request", method: "setStatus", statusKey: "herdr-rpc-fence",
        statusText: "reserved:" + message.split(" ").at(-1) }));
    }
    if (CASE_FAILURE === "history" && type === "get_entries") {
      console.log(JSON.stringify({ type: "response", id, success: false, error: "Private tool output must not appear in the label." }));
      return;
    }
    if (type === "prompt" && message === "Refresh the preview") {
      console.log(JSON.stringify({ type: "agent_start" }));
      settled = true;
      console.log(JSON.stringify({ type: "agent_settled" }));
    }
    const refreshType = CASE_FAILURE === "later-history" ? "get_entries"
      : CASE_FAILURE === "later-composer" ? "get_available_thinking_levels" : undefined;
    if (settled && type === refreshType) {
      console.log(JSON.stringify({ type: "response", id, success: false, error: "Could not refresh the preview fixture." }));
      return;
    }
    const data = {
      get_state: { sessionFile, sessionId, model: { provider: "offline", id: reserved ? "new" : "fixture" },
        thinkingLevel: reserved ? "low" : "off", isStreaming: false, isCompacting: false, pendingMessageCount: 0 },
      get_available_thinking_levels: { levels: ["off", "low"] },
      get_available_models: { models: [] },
      get_commands: { commands: [{ name: "paste-composer-control", source: "extension" }] },
      get_entries: { entries: [], leafId: null },
    }[type];
    console.log(JSON.stringify({ type: "response", id, success: true, data }));
  });
  // An RPC Pi that never exits on EOF must not strand the pane in the return.
  if (CASE_FAILURE?.endsWith("return-timeout")) setInterval(() => {}, 1_000);
  if (CASE_FAILURE === "return-crash") lines.once("close", () => process.exit(24));
}
