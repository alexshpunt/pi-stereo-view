// Installed by the native fixture only into its disposable staged mod.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mod] = process.argv.slice(2);
if (!mod) throw new Error("Expected staged Stereo mod directory");
const file = join(mod, "rpc-preview-view.js");
const source = readFileSync(file, "utf8");
const anchor = "  tick() {";
if (source.split(anchor).length !== 2) throw new Error("Expected exactly one Stereo tick method");
const probe = `
    if (this.askPeek && this.shown() && typeof window.text_baselines === "function" && typeof window.element_bounds === "function") {
      const ids = ["rpc-ask-tab-0-number", "rpc-ask-tab-0-label", "rpc-ask-tab-1-number", "rpc-ask-tab-1-label",
        "rpc-ask-footer-hint", "rpc-ask-cancel-label", "rpc-ask-continue-label",
        "rpc-ask-option-0-label", "rpc-ask-option-0-description"];
      const boundIds = ["rpc-ask-option-0-mark", "rpc-ask-option-0-label", "rpc-ask-option-0-description"];
      const text = Object.fromEntries(ids.map(id => [id, window.text_baselines(id)]));
      const bounds = Object.fromEntries(boundIds.map(id => [id, window.element_bounds(id)]));
      const value = JSON.stringify({ flowId: this.askPeekId, text, bounds });
      if (value !== this.askBaselineProbeValue) {
        this.askBaselineProbeValue = value;
        setShared("stereo-native.ask-baselines", value);
      }
    }
`;
writeFileSync(file, source.replace(anchor, anchor + probe));
