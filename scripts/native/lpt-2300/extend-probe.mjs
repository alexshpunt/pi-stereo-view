// Additional probes only for this native fixture, so the real composer and broker need no test hooks.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const view = join(process.argv[2], "rpc-preview-view.js");
const source = readFileSync(view, "utf8");
const anchor = "        console.log(\"stereo-native-dock \" + JSON.stringify({";
if (source.split(anchor).length !== 2) throw new Error("Missing unique dock probe");
const next = source.replace(anchor, `
        // Use the owning view's client so this tests the busy/marker rule, not the writer lock.
        if (this.composerState?.canDeferAnswerWait && this.composerState?.writable && !this.nativeUnmarkedPrompt) {
          this.nativeUnmarkedPrompt = "pending";
          this.client.request("prompt", { message: "Unmarked fixture prompt" }).then(
            reply => { this.nativeUnmarkedPrompt = reply?.error === "Pi is already working" ? "busy-refused" : "unexpected"; },
            () => { this.nativeUnmarkedPrompt = "unexpected"; });
        }
${anchor}
          answerWait: this.composerState?.canDeferAnswerWait === true,
          unmarkedPrompt: this.nativeUnmarkedPrompt,
          composer: safe(() => {
            const draft = this.composer?.input?.value();
            return {
              focused: this.composer?.fieldFocused === true, empty: draft === "",
              refusalDraft: draft === "!echo native-test", baselineDraft: draft === "Remember the east bench",
              failed: Boolean(this.composer?.error),
            };
          }),`);
writeFileSync(view, next);
