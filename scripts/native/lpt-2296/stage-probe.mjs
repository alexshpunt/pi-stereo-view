// Patches the STAGED copy of the Stereo mod (never the repository) for the LPT-2296 native channel run.
//
//   1. Once per 200 ms the view prints `stereo-native-ask {...}` to the App's stdout (the case's app.log): the ask store's
//      probe snapshot (counts, ids, statuses; never question or answer text) and the notes of the scripted acts below.
//   2. A scripted act answers open flows by their title, through the view's own client and store (the same path the form
//      occupant of slice S will use), so the run proves the channel inside the real App without any form UI:
//        native-A  draft write, then submit the first option of every question
//        native-B  cancel with a comment
//        native-C  submit twice with the same operation id (the second must be a duplicate acknowledgment)
//        native-D  submit, then cut the extension's connection at once (`ask-test-disconnect`); an uncertain operation is
//                  resolved with `state`, never repeated
//        native-E  first instance writes a draft and waits; an instance that finds the draft already in place (the App was
//                  restarted) answers
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mod] = process.argv.slice(2);
const file = join(mod, "rpc-preview-view.js");
const source = readFileSync(file, "utf8");
const anchor = "  tick() {";
if (source.split(anchor).length !== 2) throw new Error("Expected one GUI v2 tick method.");

const method = `
  async nativeAskAct(flow) {
    const state = (this.nativeAsk ??= { seen: new Map(), notes: [] });
    if (state.seen.has(flow.flowId)) return;
    const title = flow.title ?? "";
    state.seen.set(flow.flowId, title);
    const note = (what, extra = {}) => state.notes.push({ at: Date.now(), flow: title, what, ...extra });
    const answers = Object.fromEntries(flow.questions.map(q => [q.id, { values: [q.options[0].value] }]));
    const send = async (call, fields, opId) => {
      opId ??= this.asks.begin(call, flow.flowId, fields.baseRevision !== undefined ? { baseRevision: fields.baseRevision } : {});
      const reply = await this.client.ask(call, { flowId: flow.flowId, opId, ...fields });
      const status = this.asks.settle(opId, reply);
      note(call, { opId, status, outcome: reply?.outcome, duplicate: reply?.duplicate === true, code: reply?.error?.code, revision: reply?.revision });
      return { opId, reply, status };
    };
    try {
      if (title === "native-A") {
        await send("draft", { baseRevision: flow.revision, draft: { tab: 1 } });
        await send("submit", { response: { kind: "answer", answers } });
      } else if (title === "native-B") {
        await send("cancel", { comment: "not now" });
      } else if (title === "native-C") {
        const first = await send("submit", { response: { kind: "answer", answers } });
        await send("submit", { response: { kind: "answer", answers } }, first.opId);
      } else if (title === "native-D") {
        const pending = send("submit", { response: { kind: "answer", answers } });
        this.client.request("ask-test-disconnect", {}).catch(() => {});
        const result = await pending;
        if (result.status === "uncertain") {
          // \`state\` changes nothing, so asking again is safe; the extension needs a moment to reconnect after the cut.
          let stateReply;
          let asked = 0;
          for (; asked < 30; asked++) {
            stateReply = await this.client.ask("state", { flowId: flow.flowId });
            if (stateReply && !stateReply.error) break;
            await new Promise(resolve => this.cx.timer.after(500, resolve)); // the mod shell has no setTimeout
          }
          note("state", { status: stateReply?.status, closedBy: stateReply?.opId, code: stateReply?.error?.code, asked: asked + 1, resolved: this.asks.resolve(result.opId, stateReply) });
        }
      } else if (title === "native-E") {
        if (flow.draft === undefined) {
          await send("draft", { baseRevision: flow.revision, draft: { tab: 2 } });
          note("waiting for the App restart");
        } else {
          note("resumed with the draft", { draftTab: flow.draft?.tab });
          await send("submit", { response: { kind: "answer", answers } });
        }
      }
    } catch (error) {
      note("act failed", { error: String(error?.message ?? error).slice(0, 160) });
    }
  }
`;

const probe = `
    if (this.asks) {
      const now = Date.now();
      if (this.client && this.asks.ready && !this.asks.stale && !this.nativeAskBusy) {
        for (const flow of this.asks.open()) if (!(this.nativeAsk?.seen.has(flow.flowId))) this.nativeAskAct(flow);
      }
      if (now - (this.nativeAskProbeAt ?? 0) >= 200) {
        this.nativeAskProbeAt = now;
        console.log("stereo-native-ask " + JSON.stringify({ at: now, ready: this.ready, asks: this.asks.snapshotForProbe(), notes: this.nativeAsk?.notes ?? [] }));
      }
    }
`;
writeFileSync(file, source.replace(anchor, method + anchor + probe));
