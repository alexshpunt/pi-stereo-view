/** Pick the agent's own recent messages and calls, not prompts or tool results. */
export function recentActivity(rows, replyLimit, toolLimit) {
  const messages = new Map();
  const calls = [];
  for (const row of rows) {
    if (row.kind === "assistant" && row.text) {
      // A broker row is one content block; all blocks before the final .part belong to one Pi message.
      const id = row.id.replace(/\.\d+$/, "");
      const previous = messages.get(id);
      if (previous) {
        previous.text += `\n${row.text}`;
        previous.streaming ||= row.streaming;
      } else messages.set(id, { ...row, id });
    } else if (row.kind === "tool") calls.push(row);
  }
  const recent = calls.reverse();
  return {
    replies: [...messages.values()].reverse().slice(0, replyLimit),
    tools: [...recent.filter(row => row.status === "running"), ...recent.filter(row => row.status !== "running")].slice(0, toolLimit),
  };
}
