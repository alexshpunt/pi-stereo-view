// Install the test hooks in the isolated mod copy, never in the checkout. The command mailbox accepts only synthetic attach
// fixtures from the Windows driver. The probe emits counts, ids and tile states; never the bytes or contents of a question.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [mod] = process.argv.slice(2);
if (!mod) throw new Error("Usage: node stage-probe.mjs STAGED_MOD_DIR");
execFileSync(process.execPath, [join(here, "../lpt-2253/stage-probe.mjs"), mod], { stdio: "inherit" });

function patch(file, transform) {
  const path = join(mod, file);
  writeFileSync(path, transform(readFileSync(path, "utf8")));
}
function one(source, from, to) {
  if (source.split(from).length !== 2) throw new Error(`Expected exactly one: ${from}`);
  return source.replace(from, to);
}

patch("rpc-ask-context-window.js", source => {
  source += "\nexport const nativeContext = {};\n";
  return one(source, "    const out = [];", `    nativeContext.rendered = {
      from: range.start, to: range.end, rows: rows.length, rowHeight: rowH, columns: cols,
      layoutDone: layout.done, layoutOffset: layout.offset,
      endVisible: rows.slice(range.start, range.end).some(row => row.includes("[END-2301]")),
    };
    nativeContext.read = () => ({
      ...nativeContext.rendered, offset: mine.handle.offset().y, focused: mine.focus.is_focused(),
      closeFocused: copy.closeButton.is_focused(), titleFocused: copy.title.is_focused(),
    });
    const out = [];`);
});

// A dialog paints over the App's workspace but its Close button is not always exposed to Windows UI Automation.
patch("main.js", source => {
  source = `import { nativeImageDialogs } from "./tool-renderers/image-dialog.js";\n` + source;
  return one(source, "    this.toolImageCloseFocus?.release();", `    if (this.nativeImageOverlay) nativeImageDialogs.delete(this.nativeImageOverlay);
    this.toolImageCloseFocus?.release();`);
});
patch("tool-renderers/image-dialog.js", source => {
  source += "\nexport const nativeImageDialogs = new Set();\n";
  return source;
});
patch("main.js", source => one(source, "    if (props()?.overlay && props()?.toolImageDialog) {", `    if (props()?.overlay && props()?.toolImageDialog) {
      this.nativeImageOverlay = props().overlay;
      nativeImageDialogs.add(this.nativeImageOverlay);`));

patch("rpc-preview-view.js", source => {
  source = `import { appHome as nativeAppHome } from "herdr";
import { exists as nativeExists, readFile as nativeRead, unlink as nativeUnlink } from "fs/promises";
import { nativeContext } from "./rpc-ask-context-window.js";
import { nativeImageDialogs } from "./tool-renderers/image-dialog.js";
` + source;
  source = one(source, "  tick() {", `  async nativeReadAskCommand() {
    if (this.nativeAskReading || !this.askForm?.visible() || Date.now() - (this.nativeAskCheckAt ?? 0) < 200) return;
    this.nativeAskReading = true;
    this.nativeAskCheckAt = Date.now();
    const mailbox = nativeAppHome() + "/native-ask-command.json";
    let serial;
    try {
      if (!(await nativeExists(mailbox))) return;
      const { serial: requestSerial, operation, mimeType, data, fail } = JSON.parse(await nativeRead(mailbox, "utf8"));
      serial = requestSerial;
      await nativeUnlink(mailbox);
      if (operation === "attach") {
        const images = this.askForm.images;
        if (!this.nativeAskTrace) {
          this.nativeAskTrace = [];
          const call = images.transport.call;
          images.transport.call = async (name, fields) => {
            const trace = { name, index: fields.index, length: fields.data?.length, id: fields.imageId };
            this.nativeAskTrace.push(trace);
            if (this.nativeAskTrace.length > 12) this.nativeAskTrace.shift();
            try {
              if (this.nativeAskFault && name === "image" && fields.index === 1) {
                this.nativeAskFault = false;
                trace.code = "injected";
                return { error: { code: "not-connected" } };
              }
              const reply = await call(name, fields);
              trace.code = reply?.error?.code ?? (reply?.error ? "error" : reply ? "ok" : "no-reply");
              trace.complete = reply?.complete;
              return reply;
            } catch (error) {
              trace.code = "threw";
              trace.message = String(error?.message ?? error).slice(0, 100);
              throw error;
            }
          };
        }
        this.nativeAskFault = Boolean(fail);
        this.nativeAskResult = { serial, ...images.attach(this.askForm.imageTarget(), { mimeType, data }) };
      }
    } catch (error) {
      this.nativeAskResult = { serial, ok: false, testError: String(error?.message ?? error).slice(0, 200) };
    } finally { this.nativeAskReading = false; }
  }
  tick() {
    void this.nativeReadAskCommand();`);
  const from = "dockHeight: safe(() => this.dockHeight?.()),";
  return one(source, from, `${from}
          asks: safe(() => this.asks?.snapshotForProbe?.()),
          placement: safe(() => this.dockPlacement?.()),
          paneHeight: safe(() => this.height),
          kit: safe(() => windowKit.snapshot()),
          contexts: safe(() => this.askContexts.probe()),
          contextWindow: safe(() => windowKit.isOpen("context") ? nativeContext.read?.() : null),
          imageDialogs: nativeImageDialogs.size,
          askImages: safe(() => {
            const flow = this.askForm.flow(), form = this.askForm.form();
            if (!flow || !form) return null;
            const groups = flow.questions.flatMap(question => this.askForm.images.groups(question));
            return { notice: form.imageNotice, busy: Boolean(form.imageBusy), editor: form.editor?.kind,
              staged: (flow.images ?? []).map(({ id, bytes, mimeType }) => ({ id, bytes, mimeType })), result: this.nativeAskResult, trace: this.nativeAskTrace,
              groups: groups.map(group => ({ target: group.target, tiles: group.tiles.map(({ id, state, bytes, mimeType, width, height, path }) => ({ id, state, bytes, mimeType, width, height, hasPath: Boolean(path) })) })) };
          }),`);
});
