import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { registerProcessBridge } from "../../src/process-bridge.ts";

const file = process.env.CASE_FILE ?? join(process.env.PI_CODING_AGENT_DIR ?? process.cwd(), "process-bridge.events");
const log = (event, value) => appendFileSync(file, JSON.stringify({ event, value }) + "\n");

/** A real Pi extension that forwards the same process bridge events as the IDE hub. */
export default function processBridgeFixture(pi) {
  pi.events.on("agent-ide:processes:request", value => {
    log("refresh", value);
    pi.events.emit("agent-ide:processes", { version: 1, processes: [{ address: "shell:worker", title: "Worker" }] });
  });
  pi.events.on("herdr:user-action", value => log("action", value));
  pi.events.on("agent-ide:kill", value => {
    log("kill", value);
    pi.events.emit("agent-ide:kill-result", { version: 1, address: value.address,
      outcome: value.address === "shell:worker" ? "stopped" : "failed", message: "fixture result" });
  });
  registerProcessBridge(pi);
}
