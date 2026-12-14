// Dependencies are supplied by the supervisor so this source can be staged
// alongside it before Pi replaces the process. The same function is testable
// without starting a pane.
export function createPaneDiagnosticLog(fs, path, planFile, terminal, uid) {
  const LIMIT = 1024 * 1024;
  const RECORD_LIMIT = 8192;
  const directory = path.dirname(planFile);
  if (!path.isAbsolute(planFile) || !/^[A-Za-z0-9_-]{1,128}$/.test(terminal)) throw new Error("Invalid diagnostic log identity");
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== uid) {
    throw new Error("Unsafe diagnostic log directory");
  }
  // The agent directory may be reached through a symlink; open only the verified real directory.
  const file = path.join(fs.realpathSync(directory), `${terminal}.diagnostic.log`);
  const safeOpen = () => {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o077) || info.uid !== uid || info.nlink !== 1) {
      fs.closeSync(fd);
      throw new Error("Unsafe diagnostic log file");
    }
    return { fd, size: info.size };
  };
  return {
    file,
    write(source, message, rowId) {
      const safe = String(message).slice(0, RECORD_LIMIT)
        .replace(/\b(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
        .replace(/\b(api[_-]?key|token|password|secret|authorization)(["']?\s*[=:]\s*["']?)[^\s"',;]+/gi, "$1$2[redacted]");
      const record = JSON.stringify({ at: new Date().toISOString(), source, ...(rowId ? { rowId } : {}), message: safe }) + "\n";
      let { fd, size } = safeOpen();
      try {
        if (size + Buffer.byteLength(record) > LIMIT) {
          fs.closeSync(fd);
          fd = undefined;
          fs.renameSync(file, `${file}.1`);
          ({ fd } = safeOpen());
        }
        fs.writeSync(fd, record);
      } finally { if (fd !== undefined) fs.closeSync(fd); }
    },
  };
}
