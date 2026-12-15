// Capture starttime as decimal text: kernel clock ticks may exceed JS's safe integers.
export function readPaneChildStartTime(readFile, childPid, rootPid) {
  if (!Number.isSafeInteger(childPid) || childPid <= 0 || !Number.isSafeInteger(rootPid) || rootPid <= 0) {
    throw new Error("Invalid Pi child identity");
  }
  const stat = readFile(`/proc/${childPid}/stat`, "utf8");
  const close = stat.lastIndexOf(")");
  const match = /^(\d+) \(/.exec(stat);
  if (!match || match[1] !== String(childPid) || close < match[0].length || stat[close + 1] !== " ") {
    throw new Error("Invalid Pi child stat");
  }
  // The command name in parentheses may itself contain spaces and closing parentheses.
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  const start = fields[19]; // stat field 22; the state field 3 is at index 0.
  if (fields[1] !== String(rootPid) || !/^(?:0|[1-9][0-9]*)$/.test(start ?? "")) throw new Error("Pi child identity changed");
  return start;
}
