import type { Readable } from "node:stream";

/** Frame JSONL without rescanning an incomplete record on every chunk. */
export function receiveLines(stream: Readable, max: number, receive: (line: string) => void, invalid: () => void): void {
  let parts: string[] = [];
  let length = 0;
  let rejected = false;
  stream.setEncoding("utf8");
  stream.on("data", (text: string) => {
    if (rejected) return;
    for (let start = 0; start < text.length;) {
      const newline = text.indexOf("\n", start);
      const end = newline === -1 ? text.length : newline;
      if (length + end - start > max) {
        rejected = true;
        parts = [];
        invalid();
        return;
      }
      const part = text.slice(start, end);
      if (newline === -1) {
        parts.push(part);
        length += part.length;
        return;
      }
      let line = part;
      if (parts.length) {
        parts.push(part);
        line = parts.join("");
        parts = [];
        length = 0;
      }
      receive(line);
      start = end + 1;
    }
  });
}
