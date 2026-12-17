// Assemble bounded Pi JSONL records before journalling or forwarding any bytes.
export function createPaneStream(journal, maxBytes, onRecord, headless = false) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || typeof onRecord !== "function") {
    throw new Error("Invalid Pi stream limits");
  }
  let buffer = Buffer.alloc(0);
  let size = 0;
  let remainder;
  let blockedReason;
  let fault;
  let ended = false;
  const fail = error => { fault = error; throw error; };
  const check = () => {
    if (fault) throw fault;
    if (ended) throw new Error("Pi stream already ended");
  };
  function appendRecord() {
    const record = buffer.subarray(0, size + 1);
    let position;
    try { position = journal.append(record); }
    catch (error) {
      if (error?.code === "SPOOL_QUOTA" || (headless && (error?.code === "SPOOL_CAPACITY" || error?.code === "SPOOL_SPACE"))) {
        blockedReason = error.code;
        return false;
      }
      throw error;
    }
    blockedReason = undefined;
    onRecord(position, record.subarray(0, size));
    buffer = Buffer.alloc(0);
    size = 0;
    return true;
  }
  function consume(chunk) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const required = size + end - start;
      if (required > maxBytes) throw Object.assign(new Error("Pi record exceeds its limit"), { code: "SPOOL_RECORD" });
      if (required + 1 > buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(maxBytes + 1, Math.max(256, buffer.length * 2, required + 1)));
        buffer.copy(grown, 0, 0, size);
        buffer = grown;
      }
      chunk.copy(buffer, size, start, end);
      size = required;
      if (newline < 0) break;
      buffer[size] = 10;
      start = newline + 1;
      if (!appendRecord()) {
        remainder = Buffer.from(chunk.subarray(start));
        return false;
      }
    }
    return true;
  }
  return {
    blockedReason: () => blockedReason,
    // False means the caller must pause the pipe until storage can accept the record.
    write(chunk) {
      check();
      if (remainder !== undefined) throw new Error("Pi stream is backpressured");
      try {
        if (!Buffer.isBuffer(chunk) || chunk.length > maxBytes + 1) throw new Error("Invalid Pi stream chunk");
        return consume(chunk);
      } catch (error) { return fail(error); }
    },
    resume() {
      check();
      if (remainder === undefined) throw new Error("Pi stream is not backpressured");
      try {
        if (!appendRecord()) return false;
        const chunk = remainder;
        remainder = undefined;
        return consume(chunk);
      } catch (error) { return fail(error); }
    },
    end() {
      check();
      if (remainder !== undefined) throw new Error("Pi stream is backpressured");
      if (size) return fail(Object.assign(new Error("Incomplete Pi record"), { code: "SPOOL_RECORD" }));
      ended = true;
    },
  };
}
