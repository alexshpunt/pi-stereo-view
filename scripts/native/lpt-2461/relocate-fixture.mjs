import { createReadStream, createWriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";

const [source, target] = process.argv.slice(2);
const input = createReadStream(source);
for await (const line of createInterface({ input })) {
  const header = JSON.parse(line);
  input.destroy();
  if (header.type !== "session" || typeof header.id !== "string") throw Error("Invalid session header");
  await writeFile(target, JSON.stringify({ ...header, cwd: dirname(target) }) + "\n", { flag: "wx", mode: 0o600 });
  await pipeline(createReadStream(source, { start: Buffer.byteLength(line) + 1 }), createWriteStream(target, { flags: "a" }));
  break;
}
