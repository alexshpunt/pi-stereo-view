// Patches the STAGED copy of the Stereo mod (never the repository) for the LPT-2302 native run: the LPT-2253 probe (the view prints
// `stereo-native-dock {...}` to the App's stdout, the case's app.log) extended with what the answer editor needs to be asserted:
//   - `asks`, `placement`, `dockMeasuredChat`, `paneHeight` as in the LPT-2297 probe
//   - `answer`: the ask answer bridge's own probe() (attached, open, windowOpen, revision, editor facts, stats)
//   - `composer`: answering/answerable, whether the answer field has the keyboard, the ORDINARY message draft (length and hash only),
//     the staged image count
//   - `windows`: the window kit's snapshot (kinds and rectangles) and the form box rectangle
//   - `form`: per question, the lengths and djb2 hashes of the custom text, the note and the option notes, the comments, the step
// Texts are never printed: only lengths and a 32-bit djb2 hash that the driver computes for the text it typed.
// Nothing here clicks or answers: the real UI is driven by the harness's input like a reader would.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [mod] = process.argv.slice(2);
if (!mod) throw new Error("Usage: node stage-probe.mjs STAGED_MOD_DIR");

execFileSync(process.execPath, [join(here, "../lpt-2253/stage-probe.mjs"), mod], { stdio: "inherit" });

const file = join(mod, "rpc-preview-view.js");
let source = readFileSync(file, "utf8");
const from = "dockHeight: safe(() => this.dockHeight?.()),";
if (source.split(from).length !== 2) throw new Error(`Expected exactly one: ${from}`);
source = source.replace(from, `${from}
          asks: safe(() => this.asks?.snapshotForProbe?.()),
          placement: safe(() => this.dockPlacement?.()),
          dockMeasuredChat: safe(() => this.dockMeasuredChat),
          paneHeight: safe(() => this.height),
          paneWidth: safe(() => this.width),
          answer: safe(() => this.askAnswer?.probe?.()),
          askForm: safe(() => this.askForm?.probe?.()),
          askFocused: safe(() => this.askOccupant?.probe?.().focused),
          composer: safe(() => {
            const c = this.composer;
            if (!c) return null;
            const h = (text) => { let n = 5381; for (let i = 0; i < text.length; i++) n = ((n * 33) ^ text.charCodeAt(i)) >>> 0; return n; };
            const t = (text) => ({ len: text.length, hash: h(text) });
            const ordinary = c.input.value();
            let staged = null;
            try { staged = c.stagedShown(c.state()).length; } catch { staged = null; }
            return { answering: c.answering?.(), answerable: c.answerable?.(), fieldFocused: c.fieldFocused, ordinary: t(ordinary),
              ordinaryCaret: c.input.selected_range?.(), staged, sending: c.sending, pending: c.pendingCount?.(),
              completionCount: c.answering?.() ? c.menuItems?.()?.length ?? 0 : 0,
              answerImagesAllowed: c.answerRoute?.()?.editor.client.spec?.allow.images === true };
          }),
          windows: safe(() => { const s = windowKit.snapshot(); delete s.log; return s; }),
          formBox: safe(() => this.formBox.box()),
          form: safe(() => {
            const f = this.askForm?.form?.();
            if (!f) return null;
            const h = (text) => { let n = 5381; for (let i = 0; i < text.length; i++) n = ((n * 33) ^ text.charCodeAt(i)) >>> 0; return n; };
            const t = (text) => (text ? { len: text.length, hash: h(text) } : null);
            const answers = {};
            for (const [id, a] of Object.entries(f.answers ?? {})) {
              answers[id] = { values: a.values?.length ?? 0, customSelected: a.customSelected === true, custom: t(a.customText), note: t(a.note),
                noteImages: a.images?.note?.length ?? 0,
                optionNotes: Object.fromEntries(Object.entries(a.optionNotes ?? {}).filter(([, v]) => v).map(([k, v]) => [k, t(v)])) };
            }
            return { step: f.step, answers, comments: { submit: t(f.comments?.submit), cancel: t(f.comments?.cancel) }, editor: f.editor?.kind ?? null };
          }),`);
writeFileSync(file, source);
