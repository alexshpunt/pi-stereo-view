import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";

const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_ID_LENGTH = 128;
const MAX_ERROR_LENGTH = 4096;
const REQUEST_FAILED = "Teleport broker could not accept this request.";

export type TeleportChannelHandlers = {
  restart(record: string): Promise<void | ((delivery: "flushed" | "disconnected") => void)>;
  arrived(record: string, id: string): Promise<{ committed: boolean; error?: string }>;
  abort(record: string, id: string, error: string): Promise<void>;
};

type Request =
  | { op: "restart"; record: string }
  | { op: "arrived"; record: string; id: string }
  | { op: "abort"; record: string; id: string; error: string };

function parseRequest(line: string, token: string | undefined): Request | undefined {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const request = value as Record<string, unknown>;
  if (request.version !== 1 || typeof request.token !== "string" || !token) return;
  const supplied = Buffer.from(request.token);
  const expected = Buffer.from(token);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return;
  if (typeof request.record !== "string" || !isAbsolute(request.record) || request.record.includes("\0")) return;
  if (request.op === "restart") return { op: "restart", record: request.record };
  if (typeof request.id !== "string" || !request.id || request.id.length > MAX_ID_LENGTH) return;
  if (request.op === "arrived") return { op: "arrived", record: request.record, id: request.id };
  if (request.op === "abort" && typeof request.error === "string" && request.error.length > 0 && request.error.length <= MAX_ERROR_LENGTH) {
    return { op: "abort", record: request.record, id: request.id, error: request.error };
  }
}

/** A private, one-request-per-connection channel for the current Pi child. */
export async function listenTeleportChannel(directory: string, handlers: TeleportChannelHandlers): Promise<{
  socket: string;
  rotateToken(): string;
  close(): Promise<void>;
}> {
  if (!isAbsolute(directory)) throw new Error("Teleport channel needs an absolute private directory.");
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw new Error("Teleport channel needs a private directory owned by this user.");
  }
  const path = join(directory, "teleport");
  let token: string | undefined;
  const connections = new Set<Socket>();
  const server = createServer(socket => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => socket.destroy());
    let input = Buffer.alloc(0);
    socket.on("data", chunk => {
      input = Buffer.concat([input, chunk]);
      const newline = input.indexOf(10);
      if (input.length > MAX_REQUEST_BYTES || (newline >= 0 && newline !== input.length - 1)) {
        socket.destroy();
        return;
      }
      if (newline < 0) return;
      socket.pause();
      const request = parseRequest(input.subarray(0, newline).toString("utf8"), token);
      input = Buffer.alloc(0);
      if (!request) { socket.destroy(); return; }
      if (request.op === "restart") {
        void handlers.restart(request.record).then(afterAck => {
          let delivered = false;
          const finish = (delivery: "flushed" | "disconnected") => {
            if (delivered) return;
            delivered = true;
            socket.off("close", disconnected);
            afterAck?.(delivery);
          };
          const disconnected = () => finish("disconnected");
          if (socket.destroyed) { finish("disconnected"); return; }
          socket.once("close", disconnected);
          socket.end('{"accepted":true}\n', () => finish(socket.destroyed ? "disconnected" : "flushed"));
        }, () => socket.end(JSON.stringify({ accepted: false, error: REQUEST_FAILED }) + "\n"));
        return;
      }
      const response = request.op === "arrived" ? handlers.arrived(request.record, request.id)
        : handlers.abort(request.record, request.id, request.error).then(() => ({ committed: false, error: request.error }));
      void response.then(value => socket.end(JSON.stringify(value) + "\n"), () => {
        socket.end(JSON.stringify({ error: REQUEST_FAILED }) + "\n");
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolve(); });
  });
  try { chmodSync(path, 0o600); }
  catch (error) { server.close(); throw error; }
  let closing: Promise<void> | undefined;
  return {
    socket: path,
    rotateToken() { const next = randomBytes(32).toString("hex"); token = next; return next; },
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
        for (const socket of connections) socket.destroy();
        server.close(error => error ? reject(error) : resolve());
      });
      return closing;
    },
  };
}
