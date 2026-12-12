import { createConnection, type Socket } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { receiveLines } from "./rpc-jsonl.ts";

/** Pi's private connection to the broker; event subscriptions survive socket reconnects. */
export function registerProcessBridge(pi: ExtensionAPI): void {
  const path = process.env.PI_STEREO_PROCESS_SOCKET;
  const token = process.env.PI_STEREO_PROCESS_TOKEN;
  delete process.env.PI_STEREO_PROCESS_SOCKET;
  delete process.env.PI_STEREO_PROCESS_TOKEN;
  if (!path || !token) return;
  let socket: Socket | undefined;
  let closed = false;
  let snapshot: unknown;
  // The upstream result has no request ID. Keep unresolved addresses blocked until their
  // definitive result or a fresh Pi session, so a late result cannot satisfy a later kill.
  const pending = new Map<string, { id: string; timer: ReturnType<typeof setTimeout> }>();
  const MAX_UNRESOLVED_KILLS = 32;
  const send = (record: unknown) => { if (socket && !socket.destroyed) socket.write(JSON.stringify(record) + "\n"); };
  pi.events.on("agent-ide:processes", (value: unknown) => {
    const data = value as { version?: unknown; processes?: unknown } | null;
    if (data?.version !== 1 || !Array.isArray(data.processes)) return;
    snapshot = data.processes;
    send({ type: "snapshot", processes: snapshot });
  });
  pi.events.on("agent-ide:kill-result", (value: unknown) => {
    const result = value as { version?: unknown; address?: unknown; outcome?: unknown; message?: unknown } | null;
    if (result?.version !== 1 || typeof result.address !== "string" || !["stopped", "unknown", "failed"].includes(String(result.outcome))) return;
    const request = pending.get(result.address);
    if (!request) return;
    clearTimeout(request.timer);
    pending.delete(result.address);
    if (result.outcome === "stopped") pi.events.emit("herdr:user-action", { version: 1, action: "kill", address: result.address });
    send({ type: "kill-result", id: request.id, outcome: result.outcome, ...(typeof result.message === "string" ? { message: result.message } : {}) });
  });
  const connect = () => {
    if (closed) return;
    const current = createConnection(path);
    socket = current;
    current.on("error", () => current.destroy());
    current.on("connect", () => {
      send({ type: "hello", version: 1, token });
      if (snapshot !== undefined) send({ type: "snapshot", processes: snapshot });
      pi.events.emit("agent-ide:processes:request", { version: 1 });
    });
    receiveLines(current, 1024 * 1024, line => {
      let record: Record<string, unknown>;
      try { record = JSON.parse(line); } catch { current.destroy(); return; }
      if (!record || typeof record !== "object") { current.destroy(); return; }
      if (record.type === "refresh") {
        pi.events.emit("agent-ide:processes:request", { version: 1 });
      } else if (record.type === "action" && typeof record.id === "string" && (record.action === "send" || record.action === "stop")) {
        pi.events.emit("herdr:user-action", { version: 1, action: record.action, ...(typeof record.text === "string" ? { text: record.text } : {}), ...((typeof record.turn === "string" || typeof record.turn === "number") ? { turn: record.turn } : {}) });
        send({ type: "action-result", id: record.id });
      } else if (record.type === "kill" && typeof record.address === "string" && typeof record.id === "string") {
        const address = record.address;
        if (pending.has(address)) {
          send({ type: "kill-result", id: record.id, outcome: "failed", message: "A previous stop has an unknown outcome. This address is blocked until its result arrives or Pi restarts." });
          return;
        }
        if (pending.size >= MAX_UNRESOLVED_KILLS) {
          send({ type: "kill-result", id: record.id, outcome: "failed", message: "Too many unresolved stops. Wait for their results or restart Pi." });
          return;
        }
        const id = record.id;
        const timer = setTimeout(() => {
          send({ type: "kill-result", id, outcome: "failed", message: "The stop outcome is unknown. This address is blocked until its result arrives or Pi restarts." });
        }, 14000);
        timer.unref();
        pending.set(address, { id, timer });
        pi.events.emit("agent-ide:kill", { version: 1, address });
      }
    }, () => current.destroy());
    current.on("close", () => {
      if (socket === current) socket = undefined;
      if (!closed) setTimeout(connect, 500).unref();
    });
  };
  pi.on("session_shutdown", async () => {
    closed = true;
    socket?.destroy();
    for (const request of pending.values()) clearTimeout(request.timer);
    pending.clear();
  });
  connect();
}
