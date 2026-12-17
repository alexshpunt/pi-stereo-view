import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Produce representative messages without loading their real extensions. */
export default function syntheticCustomMessages(pi: ExtensionAPI): void {
  pi.on("session_start", () => {
    if (process.env.TRANSCRIPT_SYNTHETIC_MESSAGES !== "1") return;
    for (const [customType, content, display] of [
      ["throughput-finding", "SYNTHETIC FINDING", true],
      ["pi-reload-self-continuation", "SYNTHETIC CONTINUATION", true],
      ["herdr", "SYNTHETIC STOP NOTICE", false],
      ["herdr", "SYNTHETIC IDLE REMINDER", false],
      ["herdr", "SYNTHETIC CONTEXT REMINDER", false],
    ] as const) pi.sendMessage({ customType, content, display });
  });
}
