import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const NOTICE_SAMPLES = [
  ["info", "Compacted session trimmed: 36.5 MB → 10.3 MB"],
  ["warning", ".env is world-readable"],
  ["error", "Linear token expired"],
] as const;
export const WRAPPING_NOTICE =
  "The previous command produced a warning while Pi was idle. This line is deliberately long so it wraps at narrow view widths while its time and severity dot remain on the first line.";

function emitNotices(ctx: ExtensionContext) {
  for (const [severity, message] of NOTICE_SAMPLES) ctx.ui.notify(message, severity);
}

export default function rpcNoticeExtension(pi: ExtensionAPI): void {
  pi.registerCommand("fixture-notices", {
    description: "Emit the three native notice samples",
    async handler(_args, ctx) { emitNotices(ctx); },
  });
  pi.registerCommand("fixture-notice-repeat", {
    description: "Emit two equal notices and a wrapping warning after a delay",
    async handler(_args, ctx) {
      setTimeout(() => {
        ctx.ui.notify(NOTICE_SAMPLES[0][1]);
        ctx.ui.notify(NOTICE_SAMPLES[0][1], "info");
        ctx.ui.notify(WRAPPING_NOTICE, "warning");
      }, 3_000).unref();
    },
  });
}
