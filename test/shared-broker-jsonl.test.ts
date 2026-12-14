import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SharedBrokerJsonl } from "../src/shared-broker-jsonl.ts";

const limits = { envelopeBytes: 1024, rawBytes: 1024, pendingBytes: 2048 };

async function sockets() {
  const directory = await mkdtemp(join(tmpdir(), "broker-jsonl-"));
  const server = createServer();
  const path = join(directory, "s");
  server.listen(path);
  await once(server, "listening");
  const accepted = once(server, "connection");
  const client = createConnection(path);
  const connected = once(client, "connect");
  const [peer] = await accepted as [Socket];
  await connected;
  return {
    client, peer,
    async close() {
      client.destroy();
      peer.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function readAll(transport: SharedBrokerJsonl) {
  const frames = [];
  for await (const frame of transport) frames.push(frame);
  return frames;
}

describe("shared broker JSONL framing", () => {
  it("reassembles fragmented UTF-8 and ordered single- and two-line frames", async () => {
    const pair = await sockets();
    try {
      const reader = new SharedBrokerJsonl(pair.peer, limits);
      const reading = readAll(reader);
      const raw = JSON.stringify({ text: "ёлка 🐈\\n" });
      const data = Buffer.from(`${JSON.stringify({ type: "registered", value: "да" })}\n${JSON.stringify({ type: "record", byteLength: Buffer.byteLength(raw) })}\n${raw}\n${JSON.stringify({ type: "ack" })}\n`);
      // Cut through a multibyte code point and across frame boundaries.
      const at = data.indexOf(Buffer.from("ёлка")) + 1;
      pair.client.write(data.subarray(0, at));
      pair.client.end(data.subarray(at));
      expect(await reading).toEqual([
        { envelope: { type: "registered", value: "да" } },
        { envelope: { type: "record", byteLength: Buffer.byteLength(raw) }, raw },
        { envelope: { type: "ack" } },
      ]);
    } finally { await pair.close(); }
  });

  it("reassembles a frame delivered in thousands of small fragments", async () => {
    const pair = await sockets();
    try {
      let chunks = 0;
      pair.peer.on("data", () => { chunks++; });
      const reading = readAll(new SharedBrokerJsonl(pair.peer, { envelopeBytes: 1024, rawBytes: 8192, pendingBytes: 16384 }));
      const raw = JSON.stringify({ value: "x".repeat(4096) });
      const envelope = { type: "record", byteLength: Buffer.byteLength(raw) };
      pair.client.write(`${JSON.stringify(envelope)}\n`);
      for (const byte of Buffer.from(raw + "\n")) {
        pair.client.write(Buffer.from([byte]));
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      pair.client.end();
      expect(await reading).toEqual([{ envelope, raw }]);
      expect(chunks).toBeGreaterThan(100);
    } finally { await pair.close(); }
  });

  it.each([
    ["invalid UTF-8", Buffer.from([0x7b, 0x22, 0x74, 0x79, 0x70, 0x65, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d, 0x0a])],
    ["malformed JSON", Buffer.from('{"type":}\n')],
    ["non-object envelope", Buffer.from('[]\n')],
    ["truncated envelope", Buffer.from('{"type":"ack"}')],
    ["missing raw line", Buffer.from('{"type":"record","byteLength":2}\n')],
    ["raw length mismatch", Buffer.from('{"type":"record","byteLength":3}\n{}\n')],
    ["truncated raw line", Buffer.from('{"type":"record","byteLength":2}\n{}')],
    ["invalid raw object", Buffer.from('{"type":"record","byteLength":2}\n[]\n')],
    ["invalid byte length", Buffer.from('{"type":"record","byteLength":null}\n')],
    ["oversized envelope", Buffer.from(`{"type":"${"x".repeat(1024)}"}\n`)],
    ["oversized declared raw", Buffer.from('{"type":"mutation","byteLength":1025}\n')],
    ["raw without a newline exceeds declared length", Buffer.from('{"type":"mutation","byteLength":2}\n{}x')],
  ])("fails closed on %s", async (_name, input) => {
    const pair = await sockets();
    try {
      const reading = readAll(new SharedBrokerJsonl(pair.peer, limits));
      pair.client.end(input);
      await expect(reading).rejects.toBeInstanceOf(Error);
      expect(pair.peer.destroyed).toBe(true);
    } finally { await pair.close(); }
  });

  it("serializes concurrent writes without interleaving raw frames", async () => {
    const pair = await sockets();
    try {
      const sender = new SharedBrokerJsonl(pair.client, limits);
      const reading = readAll(new SharedBrokerJsonl(pair.peer, limits));
      const raw = '{"message":"кот"}';
      await Promise.all([
        sender.send({ type: "record", byteLength: Buffer.byteLength(raw) }, raw),
        sender.send({ type: "ack", sequence: 2 }),
        sender.send({ type: "mutation", byteLength: 2 }, "{}"),
      ]);
      pair.client.end();
      expect(await reading).toEqual([
        { envelope: { type: "record", byteLength: Buffer.byteLength(raw) }, raw },
        { envelope: { type: "ack", sequence: 2 } },
        { envelope: { type: "mutation", byteLength: 2 }, raw: "{}" },
      ]);
    } finally { await pair.close(); }
  });

  it.each([
    { type: "pending-ui-upsert", revision: 1, requestId: "req" },
    { type: "pending-ui-response", requestId: "req" },
    { type: "mutation-result", requestId: "req", outcome: "completed" },
    { type: "future-payload" },
  ])("frames a large raw payload for $type independently of envelope limits", async metadata => {
    const pair = await sockets();
    try {
      const size = 128 * 1024;
      const sender = new SharedBrokerJsonl(pair.client, { envelopeBytes: 1024, rawBytes: size, pendingBytes: size + 1024 });
      const reading = readAll(new SharedBrokerJsonl(pair.peer, { envelopeBytes: 1024, rawBytes: size, pendingBytes: size + 1024 }));
      void reading.catch(() => {}); // The sender can fail before the reader is awaited.
      const raw = JSON.stringify({ text: "🐈".repeat(18_000) });
      const envelope = { ...metadata, byteLength: Buffer.byteLength(raw) };
      await sender.send(envelope, raw);
      pair.client.end();
      expect(await reading).toEqual([{ envelope, raw }]);
    } finally { await pair.close(); }
  });

  it("leaves message-specific payload requirements to the protocol decoder", async () => {
    const pair = await sockets();
    try {
      const sender = new SharedBrokerJsonl(pair.client, limits);
      const reading = readAll(new SharedBrokerJsonl(pair.peer, limits));
      void reading.catch(() => {}); // The sender can fail before the reader is awaited.
      await sender.send({ type: "record" });
      pair.client.end();
      expect(await reading).toEqual([{ envelope: { type: "record" } }]);
    } finally { await pair.close(); }
  });

  it("fails a backpressured write when the peer disconnects", async () => {
    const pair = await sockets();
    try {
      pair.peer.pause();
      const limit = 8 * 1024 * 1024;
      const sender = new SharedBrokerJsonl(pair.client, { envelopeBytes: 1024, rawBytes: limit, pendingBytes: limit + 1024 });
      const raw = JSON.stringify({ text: "x".repeat(limit - 100) });
      const writing = sender.send({ type: "record", byteLength: Buffer.byteLength(raw) }, raw);
      let settled = false;
      void writing.then(() => { settled = true; }, () => { settled = true; });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(settled).toBe(false);
      pair.peer.destroy();
      await expect(writing).rejects.toBeInstanceOf(Error);
      await expect(sender.send({ type: "ack" })).rejects.toBeInstanceOf(Error);
    } finally { await pair.close(); }
  });

  it("rejects invalid outbound frames and bounds pending writes", async () => {
    const pair = await sockets();
    try {
      const sender = new SharedBrokerJsonl(pair.client, { ...limits, pendingBytes: 90 });
      await expect(sender.send({ type: "record", byteLength: 4 }, "{}")).rejects.toBeInstanceOf(Error);
      await expect(sender.send({ type: "ack" }, "{}")).rejects.toBeInstanceOf(Error);
      const first = sender.send({ type: "ack", value: "x".repeat(50) });
      await expect(sender.send({ type: "ack", value: "x".repeat(50) })).rejects.toBeInstanceOf(Error);
      await first;
      pair.client.destroy();
      await expect(sender.send({ type: "ack" })).rejects.toBeInstanceOf(Error);
    } finally { await pair.close(); }
  });
});
