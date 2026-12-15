import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Model an external notification delivered independently as a headless Pi starts. */
export default function startupNotice(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    pi.sendMessage({ customType: "startup-notice-fixture", content: "synthetic startup notification", display: true },
      { triggerTurn: true, deliverAs: "followUp" });
    // Finish this external startup event before Pi can process the broker's
    // checkpoint command. The real model and session manager write the turn.
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const entries = ctx.sessionManager.getEntries();
      if (entries.some(entry => entry.type === "custom_message" && entry.customType === "startup-notice-fixture") &&
          entries.some(entry => entry.type === "message" && entry.message.role === "assistant")) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error("Synthetic startup notification did not finish");
  });
}
