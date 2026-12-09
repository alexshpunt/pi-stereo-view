import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { STARTUP_STATUS, startupState } from "./rpc-startup-state.ts";

/** Report this Pi session's own effective settings and scope, without loading resources again. */
export function registerStartupBridge(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    if (ctx.mode !== "rpc") return;
    // Older Pi versions need not provide these APIs. Unavailable is distinct from an empty scope.
    const api = pi as ExtensionAPI & { getSettings?: () => { quietStartup?: unknown; packages?: unknown; extensions?: unknown } };
    const context = ctx as ExtensionContext & { scopedModels?: readonly {
      model: { provider: string; id: string }; thinkingLevel?: string;
    }[]; isProjectTrusted?: () => boolean };
    let settings: ReturnType<NonNullable<typeof api.getSettings>> | undefined;
    let projectTrusted: boolean | undefined;
    try { settings = api.getSettings?.(); } catch { /* Older or invalidated Pi contexts have no trusted settings. */ }
    try { projectTrusted = context.isProjectTrusted?.(); } catch { /* Completeness remains unknown. */ }
    const state = startupState(ctx.sessionManager.getSessionId(), settings, context.scopedModels, projectTrusted);
    ctx.ui.setStatus(STARTUP_STATUS, JSON.stringify(state));
  });
}
