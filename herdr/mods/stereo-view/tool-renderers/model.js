// Width-independent Activity details. One model per fetched call revision,
// never built while the row is collapsed.
const LANGUAGES = Object.freeze({
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  py: "python", rb: "ruby", rs: "rust", go: "go", swift: "swift",
  java: "java", cs: "csharp", c: "c", h: "c", cpp: "cpp", hpp: "cpp",
  css: "css", scss: "scss", html: "html", xml: "xml", svg: "xml",
  sh: "bash", bash: "bash", zsh: "bash", ps1: "powershell", sql: "sql",
  yaml: "yaml", yml: "yaml", toml: "toml", json: "json", jsonl: "json",
  md: "markdown", markdown: "markdown", diff: "diff", patch: "diff",
});

const PROFILES = new Map([
  ["read", "file"], ["bash", "shell"], ["remote_powershell", "shell"],
  ["grep", "listing"], ["find", "listing"], ["ls", "listing"], ["file_search", "listing"],
  ["edit", "mutation"], ["write", "mutation"], ["replace", "mutation"],
  ["insert", "mutation"], ["delete", "mutation"], ["copy", "mutation"], ["move", "mutation"],
  ["search", "search"], ["web_search", "search"], ["image_search", "search"],
  ["outline", "listing"], ["ast_search", "listing"], ["diagnostics", "listing"],
]);

export function toolProfile(name) {
  return PROFILES.get(name) ?? (
    /^(?:mcp__.+__)?computer_/.test(name) ? "computer" :
    /^(?:mcp__.+__)?linear_/.test(name) ? "linear" :
    name.startsWith("mcp__") ? "mcp" : "generic");
}

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const languageOf = path => typeof path === "string" && /\.([\w]+)(?:$|[?#])/.exec(path)?.[1]?.toLowerCase();
const fileLanguage = path => {
  const ext = languageOf(path);
  return ext && Object.hasOwn(LANGUAGES, ext) ? LANGUAGES[ext] : undefined;
};
const pathOf = args => args?.path ?? args?.file_path ?? args?.filePath ?? args?.file;
const HUMAN_LABELS = {
  cwd: "Working directory", filePath: "File", file_path: "File",
  targetPath: "Target path", sourcePath: "Source path",
};
const labelFor = (key, profile) => key === "id" && profile === "linear" ? "Issue" : Object.hasOwn(HUMAN_LABELS, key) ? HUMAN_LABELS[key] : labelOf(key);
const labelOf = key => {
  const spaced = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1).toLowerCase() : key || "Empty key";
};
const displayJson = value => JSON.stringify(value, null, 2);
const terminalControls = /[\x1b\x9b\x9d]/;
const markdownHeading = /(?:^|\r?\n\r?\n) {0,3}(?:#{1,6}[ \t]+\S|>{1,3}[ \t]+\S)/;
const markdownBlocks = /^ {0,3}(?:~{3,}|\u0060{3,})[ \t]*\w|^[^\r\n]+\r?\n {0,3}(?:={3,}|-{3,})[ \t]*$|^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+\S[^\r\n]*\r?\n {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+\S/m;
const markdownInline = /\[[^\]\r\n]+\]\([^\s)\r\n]+\)|(?:\*\*|__)\S(?:(?!\*\*|__)[^\r\n])+(?:\*\*|__)/;

const diffRowKinds = new Set(["added", "removed", "modified", "context", "omitted"]);
const rowKind = row => /^(?:\+\+\+ |--- |diff --git |index |@@)/.test(row) ? "omitted"
  : row.startsWith("+") ? "added" : row.startsWith("-") ? "removed" : "context";
function diffText(text, label) {
  return { kind: "diff", label, rows: text.replace(/\r?\n$/, "").split(/\r?\n/).map(line => ({ kind: rowKind(line), text: line })) };
}

function typedDiff(details) {
  const mutations = Array.isArray(details?.mutationRender) ? details.mutationRender : [];
  const views = mutations.flatMap((resource, index) => {
    const rows = resource?.model?.rows;
    if (!Array.isArray(rows) || !rows.length) return [];
    const numbered = rows.flatMap(row => {
      if (!diffRowKinds.has(row?.kind) || typeof row.text !== "string") return [];
      if (row.kind === "omitted") return [{
        kind: row.kind, text: row.omitted ? "… (" + row.omitted + " lines)" : row.text,
      }];
      const sign = ({ added: "+", removed: "-", modified: "~", context: " " })[row.kind];
      const line = row.kind === "removed" ? row.beforeLine : row.afterLine;
      return [{ kind: row.kind, text: sign + " " + (line ?? " ") + " │ " + row.text }];
    });
    return numbered.length ? [{ kind: "diff", label: resource.path, rows: numbered, numbered: true, field: `mutation:${index}` }] : [];
  });
  if (views.length) return views;
  if (typeof details?.diff !== "string" || !details.diff.trim()) return [];
  const block = { ...diffText(details.diff), field: "diff" };
  return Number.isSafeInteger(details.firstChangedLine) && !hasUnifiedDiff(details.diff)
    ? [{ ...block, numbered: true }] : [block];
}

function hasUnifiedDiff(text) {
  // A line starting with "+" or "-" is also normal output. Require a patch
  // header and a numbered hunk before interpreting any lines as changes.
  return /(?:^|\n)--- [^\n]+\n\+\+\+ [^\n]+\n(?:[^\n]*\n){0,3}@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(text);
}

export function detectText(text, { mode, language } = {}) {
  if (mode === "terminal" || terminalControls.test(text)) return { kind: "terminal", text };
  if (mode === "plain") return { kind: "plain", text, verbatim: true };
  if (language && !["json", "diff", "markdown"].includes(language)) return { kind: "code", language, text };
  if (hasUnifiedDiff(text) || language === "diff") return diffText(text);
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const value = JSON.parse(trimmed);
      return { kind: "json", text: displayJson(value) };
    } catch { /* Pasted snippets or arbitrary output stay legible as text. */ }
  }
  if (language === "json") return { kind: "code", language: "json", text };
  // Generic detection is heuristic. Keep the scan cheap even for a long
  // unmatched code or log line; explicit Markdown still uses the full source.
  const sample = trimmed.slice(0, 2048);
  if (mode === "markdown" || language === "markdown" || markdownHeading.test(sample) ||
    markdownBlocks.test(sample) || markdownInline.test(sample)) return { kind: "markdown", text };
  return { kind: "plain", text };
}

const PATH_KEY = /(?:^|\W)(?:path|file|folder|directory|cwd|target|source|url)(?:$|\W)/i;
const CODE_KEYS = /^(?:contents?|(?:old|new)?text|replacement|code|diff)$/i;

function argumentBlocks(args, profile, name, language) {
  if (args === undefined) return [];
  const entries = isObject(args) ? Object.entries(args) : [["Input", args]];
  return entries.map(([key, value]) => {
    const field = `argument:${key}`;
    let label = labelFor(key, profile);
    if (profile === "mutation" && name === "write" && key === "content") label = "Written content";
    if (typeof value !== "string") {
      return { field, label, kind: value !== null && typeof value === "object" ? "json" : "chip", text: displayJson(value) };
    }
    if (key === "command") return { field, label, kind: "code", text: value, command: true, language: name === "remote_powershell" ? "powershell" : "bash" };
    if (CODE_KEYS.test(key) && (language || key === "code" || profile === "mutation")) {
      return { field, label, kind: "code", text: value, language };
    }
    const path = PATH_KEY.test(label);
    if (!/[\r\n]/.test(value)) return { field, label, kind: "chip", text: value, ...(path ? { path } : {}) };
    return { field, label, kind: "plain", text: value };
  });
}

function approach(profile, name, language, failed) {
  switch (profile) {
    case "shell": return { mode: "terminal" };
    case "listing": return { mode: "plain" };
    case "file": return { language: failed ? undefined : language };
    case "linear": return { mode: "markdown" };
    case "search": return name === "search" ? { mode: "plain" } : { mode: "markdown" };
    default: return {};
  }
}

export function describeToolDetails(name, result, failed = false) {
  // A standalone App mod may connect to an older broker after it is hot-reloaded.
  if (typeof result.excerpt === "string") {
    return { arguments: [], output: [{ kind: "plain", text: result.excerpt }],
      hasResult: true, truncated: true };
  }
  const profile = toolProfile(name);
  const language = fileLanguage(pathOf(result.args));
  const options = approach(profile, name, language, failed);
  const changes = typedDiff(result.details).map(block => ({ ...block, language: fileLanguage(block.label) ?? language }));
  const normalizeDiff = text => text.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  const renderedDiffs = changes.map(change => change.rows.map(row => row.text).join("\n"));
  const duplicateDiffs = new Set([...renderedDiffs, renderedDiffs.join("\n")].map(normalizeDiff));
  const report = [];
  for (const [index, block] of (result.content ?? []).entries()) {
    if (block?.type === "image") report.push({ kind: "image", bitmap: block.bitmap });
    else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
      // The exact same diff can be returned both as a typed detail and text.
      if (changes.length && duplicateDiffs.has(normalizeDiff(block.text))) continue;
      report.push({ ...detectText(block.text, options), field: `content:${index}` });
    } else if (block?.type !== "text") report.push({ kind: "plain", text: "Unsupported result content" });
  }
  const output = [...changes, ...report];
  return {
    arguments: argumentBlocks(result.args, profile, name, language),
    output,
    details: result.details == null ? undefined : { kind: "json", text: displayJson(result.details) },
    hasResult: result.content !== undefined || result.details !== undefined,
    truncated: result.truncated === true,
  };
}

const models = new WeakMap();

/** The response object changes on a live revision. Scope classification to
 * the row and allow evicted responses to be garbage-collected. */
export function detailsFor(row, result) {
  let slot = models.get(result);
  if (!slot || slot.id !== row.id) {
    slot = { id: row.id, model: describeToolDetails(row.name, result, row.status === "failed") };
    models.set(result, slot);
  }
  return slot;
}
