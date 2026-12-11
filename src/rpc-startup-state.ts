export const STARTUP_STATUS = "stereo-startup-state";
const MAX_STATUS_BYTES = 64 * 1024;
const MAX_SCOPE_MODELS = 256;
const MAX_CONFIGURED_ENTRIES = 128;
const MAX_CONFIGURED_INSPECTED = 512;
const MAX_CONFIGURED_BYTES = 24 * 1024;
const MAX_CONFIGURED_NAME = 128;
const MAX_CONFIGURED_SOURCE = 4096;
const MAX_LABEL = 512;

type Model = { provider: string; id: string; thinking?: string };
type Configured = { complete: boolean; entries: string[] };
export type StartupState = { version: 1; sessionId: string; quiet?: boolean | "header"; scope?: Model[]; configured?: Configured };
type ScopedModel = { model: { provider: string; id: string }; thinkingLevel?: string };
type EffectiveSettings = { quietStartup?: unknown; packages?: unknown; extensions?: unknown };

// A source name is metadata, but never send directories, URL authorities, queries or credentials.
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const SENSITIVE_NAME = /(?:password|passwd|secret|token|credential|api[_-]?key|private|^id_rsa$|^\.env$|^gh[pousr]_|^sk-)/i;
const safeName = (value: string): boolean => value.length > 0 && value.length <= MAX_CONFIGURED_NAME &&
  SAFE_NAME.test(value) && value !== "." && value !== ".." && !SENSITIVE_NAME.test(value) &&
  !/[A-Za-z0-9]{24}/.test(value);
const safeConfiguredLabel = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const match = /^(package|extension): (?:disabled )?(@[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+|[A-Za-z0-9._-]+)$/.exec(value);
  if (!match) return false;
  const name = match[2]!;
  return name.startsWith("@") ? match[1] === "package" && name.slice(1).split("/").every(safeName) : safeName(name);
};

/** Derive a display name only; source strings can contain credentials or private paths. */
function configuredLabel(kind: "package" | "extension", source: unknown): string | undefined {
  if (typeof source !== "string" || !source || source.length > MAX_CONFIGURED_SOURCE || /[\x00-\x1f\x7f]/.test(source)) return undefined;
  const disabled = /^[!-]/.test(source);
  const spec = /^[!+-]/.test(source) ? source.slice(1) : source;
  const prefix = `${kind}: ${disabled ? "disabled " : ""}`;
  if (kind === "package" && spec.startsWith("npm:")) {
    const match = /^npm:(@[A-Za-z0-9._-]+\/)?([A-Za-z0-9._-]+)(?:@[^/?#]+)?$/.exec(spec);
    if (!match || !safeName(match[2]!) || (match[1] && !safeName(match[1].slice(1, -1)))) return undefined;
    return `${prefix}${match[1] ?? ""}${match[2]}`;
  }
  // Deliberately discard the URL query, fragment and authority. A name with escapes is omitted.
  const path = spec.split(/[?#]/, 1)[0]!.replace(/\/+$/, "");
  if (/^(?:git:)?(?:https?|ssh):\/\//i.test(path)) {
    try {
      const url = new URL(path.replace(/^git:(?=https?:\/\/)/i, ""));
      if (!url.pathname || url.pathname === "/") return undefined;
      const raw = url.pathname.split("/").at(-1) ?? "";
      const name = raw.endsWith(".git") ? raw.slice(0, -4) : raw;
      return safeName(name) ? `${prefix}${name}` : undefined;
    } catch { return undefined; }
  }
  const raw = path.split(/[\\/:]/).at(-1) ?? "";
  const name = raw.endsWith(".git") ? raw.slice(0, -4) : raw;
  return safeName(name) ? `${prefix}${name}` : undefined;
}

/** Effective settings are not a loaded-extension list; trusted project arrays may replace globals. */
function configuredEntries(settings: EffectiveSettings | undefined, projectTrusted: boolean | undefined): Configured | undefined {
  if (!settings || (settings.packages !== undefined && !Array.isArray(settings.packages)) ||
      (settings.extensions !== undefined && !Array.isArray(settings.extensions))) return undefined;
  const entries: string[] = [];
  let complete = projectTrusted === false;
  let bytes = 1; // JSON array brackets and separators, as checked by the receiver.
  let inspected = 0;
  for (const [kind, sources] of [["package", settings.packages ?? []], ["extension", settings.extensions ?? []]] as const) {
    for (const source of sources as unknown[]) {
      if (++inspected > MAX_CONFIGURED_INSPECTED) { complete = false; break; }
      const spec = kind === "package" && source && typeof source === "object" && "source" in source ? source.source : source;
      const entry = configuredLabel(kind, spec);
      if (!entry || entries.length >= MAX_CONFIGURED_ENTRIES) { complete = false; continue; }
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (bytes > MAX_CONFIGURED_BYTES) { complete = false; continue; }
      entries.push(entry);
    }
  }
  return { complete, entries };
}

/** Project only startup fields; never put the whole effective settings object on the wire. */
export function startupState(sessionId: string, settings: EffectiveSettings | undefined,
  models: readonly ScopedModel[] | undefined, projectTrusted?: boolean): StartupState {
  const quiet = settings && (settings.quietStartup === true || settings.quietStartup === "header" ? settings.quietStartup : false);
  let scope = models && models.length <= MAX_SCOPE_MODELS
    ? models.map(({ model, thinkingLevel }) => ({ provider: model.provider, id: model.id, ...(thinkingLevel ? { thinking: thinkingLevel } : {}) }))
    : undefined;
  if (scope && (!scope.every(model => label(model.provider) && label(model.id) &&
      (model.thinking === undefined || label(model.thinking))) || Buffer.byteLength(JSON.stringify(scope)) > MAX_STATUS_BYTES / 2)) {
    scope = undefined;
  }
  const configured = configuredEntries(settings, projectTrusted);
  return { version: 1, sessionId, ...(quiet !== undefined ? { quiet } : {}), ...(scope ? { scope } : {}),
    ...(configured ? { configured } : {}) };
}

const label = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_LABEL;

/** Validate the bounded RPC status before forwarding it to the pane. */
export function parseStartupState(text: string): StartupState | null {
  if (Buffer.byteLength(text) > MAX_STATUS_BYTES) return null;
  let value: StartupState;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || value.version !== 1 || !label(value.sessionId) ||
      (value.quiet !== undefined && value.quiet !== true && value.quiet !== false && value.quiet !== "header") ||
      (value.scope !== undefined && (!Array.isArray(value.scope) || value.scope.length > MAX_SCOPE_MODELS ||
        !value.scope.every(model => model && label(model.provider) && label(model.id) &&
          (model.thinking === undefined || label(model.thinking))))) ||
      (value.configured !== undefined && (!value.configured || typeof value.configured.complete !== "boolean" ||
        !Array.isArray(value.configured.entries) || value.configured.entries.length > MAX_CONFIGURED_ENTRIES ||
        !value.configured.entries.every(safeConfiguredLabel) ||
        Buffer.byteLength(JSON.stringify(value.configured.entries)) > MAX_CONFIGURED_BYTES))) return null;
  return { version: 1, sessionId: value.sessionId, ...(value.quiet !== undefined ? { quiet: value.quiet } : {}),
    ...(value.scope !== undefined ? { scope: value.scope.map(({ provider, id, thinking }) =>
      ({ provider, id, ...(thinking ? { thinking } : {}) })) } : {}),
    ...(value.configured !== undefined ? { configured: { complete: value.configured.complete, entries: [...value.configured.entries] } } : {}) };
}
