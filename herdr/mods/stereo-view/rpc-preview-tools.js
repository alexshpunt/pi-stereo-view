import { replyMarkdown } from "./rich-replies.js";

const FILE_TOOLS = new Set(["read", "write", "edit", "replace", "insert", "delete", "copy", "move"]);
const COMMAND_TOOLS = new Set(["bash", "remote_powershell"]);
const SEARCH_TOOLS = new Set(["search", "file_search", "grep", "find"]);

export const toolStatus = { queued: "Queued", running: "Running", completed: "Done", failed: "Failed", "no-result": "No result" };

export function plainHtml(text) {
  return `<p>${text.replace(/[&<>\r\n]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\n": "<br>", "\r": "" })[char])}</p>`;
}

function code(value, language = "text") {
  const longest = Math.max(2, ...Array.from(value.matchAll(/`+/g), match => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${value}\n${fence}`;
}

const json = value => JSON.stringify(value, null, 2);

function callSections(name, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [["Arguments", json(args ?? null), "json"]];
  const { path, file_path, file, offset, limit, content, text, command, cwd, query, pattern, ...extra } = args;
  const filePath = path ?? file_path ?? file;
  if (FILE_TOOLS.has(name) && typeof filePath === "string") {
    const range = [typeof offset === "number" && `from line ${offset}`, typeof limit === "number" && `up to ${limit} lines`].filter(Boolean).join(", ");
    const body = content ?? text;
    return [["File", range ? `${filePath}\n${range}` : filePath], ...(typeof body === "string" ? [[name === "write" ? "Contents" : "Replacement", body]] : []),
      ...(Object.keys(extra).length ? [["Options", json(extra), "json"]] : [])];
  }
  if (COMMAND_TOOLS.has(name) && typeof command === "string") {
    return [["Command", command, name === "bash" ? "bash" : "powershell"], ...(typeof cwd === "string" ? [["Working directory", cwd]] : []),
      ...(Object.keys(extra).length ? [["Options", json(extra), "json"]] : [])];
  }
  if (SEARCH_TOOLS.has(name) && typeof (query ?? pattern) === "string") {
    return [["Query", query ?? pattern], ...(filePath ? [["Scope", String(filePath)]] : []),
      ...(Object.keys(extra).length ? [["Options", json(extra), "json"]] : [])];
  }
  return [["Arguments", json(args), "json"]];
}

export function renderToolBody({ div, v_flex, TextView }, item, result, ctx) {
  const body = v_flex().w_full().gap(ctx.gap);
  if (!result || result.error) return body.child(div().text_color(ctx.theme.muted).child(result?.error ?? "Loading call…"));
  const blocks = result.truncated ? [["Call and result excerpt", result.excerpt]] : callSections(item.name, result.args);
  const label = title => div().text_sm().font_semibold().text_color(ctx.theme.muted).child(title);
  const section = (index, title, source, language) => v_flex().gap(ctx.partGap).w_full().child(label(title))
    .child(replyMarkdown(TextView, `rpc-tool-${item.id}-${index}`, code(source, language), ctx.codeSize, ctx.fontFamily));
  for (const [index, [title, source, language]] of blocks.entries()) body.child(section(index, title, source, language));
  if (result.truncated) return body.child(label("This result exceeds the preview limit. Pi keeps the full result in its session."));
  const output = v_flex().gap(ctx.partGap).w_full();
  const title = COMMAND_TOOLS.has(item.name) ? "Output" : FILE_TOOLS.has(item.name) && item.name === "read" ? "File contents" : "Result";
  for (const [index, block] of (result.content ?? []).entries()) {
    if (block.type === "text" && block.text) output.child(replyMarkdown(TextView, `rpc-result-${item.id}-${index}`, code(block.text), ctx.codeSize, ctx.fontFamily));
    else if (block.type === "image" && block.bitmap) {
      const width = Math.min(ctx.width, block.bitmap.w);
      output.child(ctx.replyImage(block.bitmap, width, width * block.bitmap.h / block.bitmap.w, "Tool image"));
    }
  }
  if (result.content) body.child(v_flex().gap(ctx.partGap).child(label(title)).child(result.content.length ? output : label("No output")));
  if (result.details !== undefined && result.details !== null) body.child(section("details", "Result details", json(result.details), "json"));
  return body;
}
