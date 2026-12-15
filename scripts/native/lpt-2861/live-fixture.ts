import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// This extension is installed only into the private native test profile.
export default function liveFixture(pi: ExtensionAPI): void {
  let sent = false;
  pi.on("tool_execution_start", event => {
    if (sent || event.toolName !== "bash" || !JSON.stringify(event.args).includes("LPT2861_LIVE_MARKER")) return;
    sent = true;
    pi.sendUserMessage("Plannotator: live-review.md (pn-abc123) — Approved.\nTarget: /project/live-review.md\n\nThe user approved.", { deliverAs: "steer" });
  });
  pi.on("context", async event => {
    if (!sent || !JSON.stringify(event.messages).includes("Plannotator: live-review.md")) return;
    // Keep the real Pi agent active long enough to inspect the delivered steer.
    await new Promise(resolve => setTimeout(resolve, 120_000));
  });
}
