/** Recover the complete call from the broker's original payload, never its clipped header or preview. */
export function toolCopyParts(name, source) {
  const payload = JSON.parse(source);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid tool copy payload.");
  const args = payload.args && typeof payload.args === "object" && !Array.isArray(payload.args) ? payload.args : {};
  const details = payload.details && typeof payload.details === "object" && !Array.isArray(payload.details) ? payload.details : {};
  const explicit = typeof details.command === "string" ? details.command
    : typeof args.command === "string" ? args.command : name === "codemode" && typeof args.code === "string" ? args.code : undefined;
  const command = explicit ?? `${name} ${JSON.stringify(payload.args ?? {})}`;
  const content = Array.isArray(payload.content) ? payload.content.map(block =>
    block?.type === "text" && typeof block.text === "string" ? block.text : JSON.stringify(block)).join("\n") : "";
  const output = typeof details.output === "string" ? details.output : content;
  return { name, command, output };
}

function fenced(text) {
  let longest = 2;
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

/** A tool's menu formats are derived from the same complete payload. */
export function formatToolCopy(parts, format) {
  if (format === "command") return parts.command;
  if (format === "output") return parts.output;
  if (format !== "markdown") throw new Error("Unknown tool copy format.");
  return [fenced(parts.command), parts.output ? fenced(parts.output) : ""].filter(Boolean).join("\n\n");
}

/** `read` fetches one original source at a time: the broker owns one transfer per connection. */
export async function formatWorkCopy(members, format, read) {
  if (format !== "markdown" && format !== "commands") throw new Error("Unknown work copy format.");
  const sections = [];
  for (const member of members) {
    if (member.kind === "tool") {
      const parts = toolCopyParts(member.name, await read(member));
      sections.push(formatToolCopy(parts, format === "commands" ? "command" : "markdown"));
    } else if (format === "markdown" && (member.kind === "reasoning" || member.kind === "delivery")) {
      sections.push(await read(member));
    }
  }
  return sections.join("\n\n");
}
