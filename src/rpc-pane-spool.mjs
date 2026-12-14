// Dependencies are supplied by the supervisor so this source can be staged
// before Pi replaces the process. A spool belongs to one live stub only.
export function createPaneSpool(fs, path, crypto, parent, uid, quotaBytes) {
  const error = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });
  if (!Number.isSafeInteger(quotaBytes) || quotaBytes <= 0) throw error("SPOOL_QUOTA", "Invalid spool quota");
  const info = fs.lstatSync(parent);
  if (!path.isAbsolute(parent) || !info.isDirectory() || (info.mode & 0o077) || info.uid !== uid || fs.realpathSync(parent) !== parent) {
    throw error("SPOOL_IO", "Unsafe spool parent directory");
  }
  const directory = fs.mkdtempSync(path.join(parent, "spool-"));
  const entries = new Map();
  let next = 1;
  let acknowledged = 0;
  let released = 0;
  let used = 0;
  let fault;
  // The head survives normal prefix release. It is bounded independently of the
  // replay quota; a status envelope can contain escaped 16 KiB of history JSON.
  const maxHeadBytes = 128 * 1024;
  let historyHead;
  const filename = sequence => path.join(directory, String(sequence));
  const fail = cause => {
    fault = error("SPOOL_IO", "Spool storage failed", cause);
    throw fault;
  };
  const check = () => { if (fault) throw fault; };
  const gap = () => { throw error("SPOOL_GAP", "Spool replay has a gap or damaged record"); };
  const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
  const validate = bytes => {
    if (!Buffer.isBuffer(bytes) || bytes.length < 2 || bytes.at(-1) !== 10 || bytes.subarray(0, -1).includes(10)) {
      throw error("SPOOL_RECORD", "Spool requires one complete RPC record");
    }
    let value;
    try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch (cause) { throw error("SPOOL_RECORD", "Invalid RPC record", cause); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw error("SPOOL_RECORD", "Invalid RPC record");
  };
  const read = sequence => {
    const entry = entries.get(sequence);
    if (!entry) return gap();
    let fd;
    let bytes;
    try {
      fd = fs.openSync(filename(sequence), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== uid || stat.nlink !== 1 || stat.size !== entry.size) return gap();
      bytes = fs.readFileSync(fd);
    } catch (cause) {
      if (cause?.code === "SPOOL_GAP") throw cause;
      if (cause?.code === "ENOENT" || cause?.code === "ELOOP") return gap();
      return fail(cause);
    } finally { if (fd !== undefined) fs.closeSync(fd); }
    if (digest(bytes) !== entry.digest) return gap();
    return bytes;
  };
  return {
    directory,
    // Requests establish a minimum, so a retried request cannot lower a later increase.
    increaseQuota(value) {
      if (!Number.isSafeInteger(value) || value <= 0) throw error("SPOOL_QUOTA", "Invalid spool quota");
      quotaBytes = Math.max(quotaBytes, value);
    },
    pinHistory(sequence, record) {
      check();
      // Invalidate the old head even when the new status is unrepresentable.
      historyHead = undefined;
      if (!Number.isSafeInteger(sequence) || sequence <= 0 || sequence >= next) throw error("SPOOL_GAP", "Invalid history head position");
      validate(record);
      if (record.length > maxHeadBytes) throw error("SPOOL_RECORD", "History head exceeds its limit");
      historyHead = { sequence, record: Buffer.from(record) };
    },
    historyHead() {
      check();
      return historyHead && { sequence: historyHead.sequence, record: Buffer.from(historyHead.record) };
    },
    /** Store one JSONL RPC record; quota includes acknowledged records until explicitly released. */
    append(record) {
      check();
      validate(record);
      if (record.length > quotaBytes) throw error("SPOOL_CAPACITY", "RPC record exceeds spool capacity");
      if (record.length > quotaBytes - used) throw error("SPOOL_QUOTA", "Spool quota exceeded");
      if (!Number.isSafeInteger(next + 1)) throw error("SPOOL_GAP", "Spool sequence exhausted");
      const sequence = next;
      let fd;
      let phase = "open";
      try {
        fd = fs.openSync(filename(sequence), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        phase = "write";
        fs.writeFileSync(fd, record);
        phase = "close";
        fs.closeSync(fd);
        fd = undefined;
      } catch (cause) {
        // Retry only when an uncommitted record is known to have been removed.
        if ((cause?.code === "ENOSPC" || cause?.code === "EDQUOT") && phase !== "close") {
          try {
            if (fd !== undefined) { fs.closeSync(fd); fd = undefined; fs.unlinkSync(filename(sequence)); }
          } catch (cleanup) { return fail(cleanup); }
          throw error("SPOOL_SPACE", "Spool storage is full", cause);
        }
        if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* The spool is faulted regardless. */ } }
        return fail(cause);
      }
      entries.set(sequence, { size: record.length, digest: digest(record) });
      used += record.length;
      next++;
      return sequence;
    },
    /** Replay a contiguous range in order; old or future starting points are gaps. */
    *replay(from) {
      check();
      if (!Number.isSafeInteger(from) || from < released + 1 || from > next) return gap();
      const end = next;
      for (let sequence = from; sequence < end; sequence++) {
        check();
        yield { sequence, record: read(sequence) };
      }
    },
    /** Record a processed prefix without dropping replay data. The caller validates broker ownership. */
    ack(through) {
      check();
      if (!Number.isSafeInteger(through) || through < 0 || through >= next) return gap();
      acknowledged = Math.max(acknowledged, through);
    },
    /** Discard an acknowledged prefix only after its recovery checkpoint is no longer needed. */
    release(through) {
      check();
      if (!Number.isSafeInteger(through) || through < 0 || through > acknowledged) return gap();
      while (released < through) {
        const sequence = released + 1;
        const entry = entries.get(sequence);
        if (!entry) return gap();
        try { fs.unlinkSync(filename(sequence)); } catch (cause) {
          if (cause?.code === "ENOENT") return gap();
          return fail(cause);
        }
        entries.delete(sequence);
        used -= entry.size;
        released = sequence;
      }
    },
  };
}
