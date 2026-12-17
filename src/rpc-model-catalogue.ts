import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const MODEL_CATALOGUE_COMMAND = "stereo-model-catalogue";
export const MODEL_CATALOGUE_STATUS = "stereo-model-catalogue";
const PAGE_BYTES = 48 * 1024;

type Model = { provider: string; id: string; name?: string };
export type ModelEntry = { id: string; provider: string; modelId: string; name: string };
export type ModelPage = { sessionId: string; generation: string; scope: "all" | "scoped"; models: ModelEntry[]; nextCursor: number | null };

type Snapshot = { sessionId: string; generation: string; scope: "all" | "scoped"; models: ModelEntry[]; source: Model[] };

/** Snapshot the session's effective model scope; never substitute an unknown scope with all models. */
export function modelSnapshot(sessionId: string, scoped: readonly { model: Model }[] | undefined, settings: unknown, argv: readonly string[], available: () => Model[]): Snapshot {
  if (!Array.isArray(scoped) || !settings || typeof settings !== "object") throw new Error("Model scope is unavailable.");
  const enabled = (settings as { enabledModels?: unknown }).enabledModels;
  if (enabled !== undefined && (!Array.isArray(enabled) || !enabled.every(item => typeof item === "string"))) throw new Error("Model scope is unavailable.");
  const cliScope = argv.some(arg => arg === "--models" || arg.startsWith("--models="));
  const scope = scoped.length || cliScope || (Array.isArray(enabled) && enabled.length) ? "scoped" : "all";
  const candidates = scope === "scoped" ? scoped.map(item => item.model) : available();
  const identities = new Map<string, Model>();
  const source: Model[] = [];
  const models: ModelEntry[] = [];
  for (const model of candidates) {
    if (!model || typeof model.provider !== "string" || !model.provider || typeof model.id !== "string" || !model.id ||
        (model.name !== undefined && typeof model.name !== "string")) throw new Error("Invalid model catalogue.");
    const id = `${model.provider}/${model.id}`;
    const existing = identities.get(id);
    if (existing) {
      if (existing.provider !== model.provider || existing.id !== model.id) throw new Error("Ambiguous model catalogue.");
      continue; // Pi can scope the same model at multiple thinking levels.
    }
    identities.set(id, model);
    source.push(model);
    models.push({ id, provider: model.provider, modelId: model.id, name: model.name ?? model.id });
  }
  const generation = createHash("sha256").update(JSON.stringify([sessionId, scope, models])).digest("hex");
  return { sessionId, generation, scope, models, source };
}

/** Pack a complete, byte-bounded page; oversized entries fail rather than disappearing. */
export function modelPage(snapshot: Snapshot, cursor: number, generation?: string): ModelPage {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > snapshot.models.length || (cursor > 0 && !generation) ||
      (generation !== undefined && generation !== snapshot.generation)) throw new Error("Model catalogue changed.");
  const models: ModelEntry[] = [];
  let bytes = 0;
  for (const model of snapshot.models.slice(cursor)) {
    const size = Buffer.byteLength(JSON.stringify(model)) + 1;
    if (size > PAGE_BYTES) throw new Error("Model catalogue entry is too large.");
    if (bytes + size > PAGE_BYTES) break;
    models.push(model);
    bytes += size;
  }
  const next = cursor + models.length;
  return { sessionId: snapshot.sessionId, generation: snapshot.generation, scope: snapshot.scope, models, nextCursor: next < snapshot.models.length ? next : null };
}

/** RPC-only bridge: page and selection are both checked against Pi's current effective scope. */
export function registerModelCatalogueBridge(pi: ExtensionAPI): void {
  pi.registerCommand(MODEL_CATALOGUE_COMMAND, {
    description: "Internal: inspect the effective model catalogue for the GUI broker",
    handler: async (args, ctx: ExtensionContext) => {
      if (ctx.mode !== "rpc" || Buffer.byteLength(args) > 16 * 1024) return;
      let request: { request?: unknown; sessionId?: unknown; cursor?: unknown; generation?: unknown; model?: unknown };
      try { request = JSON.parse(args); } catch { return; }
      if (!request || typeof request.request !== "string" || !/^[0-9a-f-]{36}$/i.test(request.request)) return;
      const sessionId = ctx.sessionManager.getSessionId();
      const respond = (value: object) => ctx.ui.setStatus(MODEL_CATALOGUE_STATUS, JSON.stringify({ request: request.request, sessionId, ...value }));
      try {
        if (request.sessionId !== sessionId) throw new Error("Session changed.");
        const api = pi as ExtensionAPI & { getSettings?: () => unknown };
        if (!api.getSettings || !ctx.modelRegistry?.getAvailable) throw new Error("Model catalogue is unavailable.");
        const snapshot = modelSnapshot(sessionId, ctx.scopedModels, api.getSettings(), process.argv, () => ctx.modelRegistry.getAvailable());
        if (request.model !== undefined) {
          if (typeof request.model !== "string" || request.generation !== snapshot.generation) throw new Error("Model catalogue changed.");
          const index = snapshot.models.findIndex(item => item.id === request.model);
          if (index < 0) throw new Error("Model is outside the effective scope.");
          if (!await pi.setModel(snapshot.source[index] as Parameters<typeof pi.setModel>[0])) throw new Error("Model could not be selected.");
          respond({ ok: true });
        } else {
          if (request.generation !== undefined && typeof request.generation !== "string") throw new Error("Invalid model catalogue generation.");
          respond({ page: modelPage(snapshot, request.cursor === undefined ? 0 : request.cursor as number, request.generation) });
        }
      } catch (error) {
        respond({ error: error instanceof Error ? error.message : "Model catalogue is unavailable." });
      }
    },
  });
}
