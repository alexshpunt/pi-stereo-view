import { EventEmitter } from "node:events";
import { appendFileSync } from "node:fs";
import { registerProcessBridge } from "../../src/process-bridge.ts";

const events = new EventEmitter();
const log = (event, value) => appendFileSync(process.env.CASE_FILE + ".events", JSON.stringify({ event, value }) + "\n");
events.on("agent-ide:processes:request", value => {
  log("refresh", value);
  events.emit("agent-ide:processes", { version: 1, processes: [{ address: "shell:worker", title: "Worker" }] });
});
events.on("herdr:user-action", value => log("action", value));
events.on("agent-ide:kill", value => {
  log("kill", value);
  events.emit("agent-ide:kill-result", { version: 1, address: value.address,
    outcome: value.address === "shell:worker" ? "stopped" : "failed", message: "fixture result" });
});
registerProcessBridge({ events, on() {} });
