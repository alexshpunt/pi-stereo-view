#!/usr/bin/env node
// Compare the native captures with variant F of the accepted mockup, at the same theme, Activity width, and display scale.
// Output: review/side-by-side (native left, mockup right), review/mockup-crops, review/mockup-metrics.json.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
  if (value.startsWith("--")) pairs.push([value.slice(2), all[index + 1]]);
  return pairs;
}, []));
if (!args.review || !args.mockup || !args.pw || !args.chrome) {
  console.error("Usage: node compare.mjs --review REVIEW_DIR --mockup index.html --pw playwright-core-dir --chrome EXE [--theme paper,ink] [--size wide,280,hidden]");
  process.exit(2);
}
const review = resolve(args.review);
const mockup = resolve(args.mockup);
const playwright = resolve(args.pw);
const { chromium } = createRequire(join(playwright, "package.json"))(playwright);
const scale = Number(args.scale ?? 1.5);
const note = "The east bench label is missing, so check it first.";
const own = "Open the north bench behind the misting station.";
const option = "Only after the label check.";
const draft = "Remember the east bench";
const imageNote = "Keep this note.";
const sheetNote = "Keep this note beside the sheet.";
const gutterWidth = 12;
const fill = (page, value) => page.locator("#edit-text").fill(value);
const action = (page, name, value) => page.locator(`[data-act='${name}']${value == null ? "" : `[data-value='${value}']`}`).filter({ visible: true }).first().evaluate(button => button.click());
const saveNote = async (page, name, value, text) => {
  await action(page, name, value);
  await fill(page, text);
  await action(page, "edit-save");
};
const noteDone = page => saveNote(page, "question-note", null, note);
const optionDone = async page => {
  await noteDone(page);
  await saveNote(page, "option-note", 1, option);
};
const openCustom = async page => {
  await optionDone(page);
  await page.getByRole("button", { name: "Write your own" }).first().evaluate(button => button.click());
};
const custom = async (page, text = own, save = false) => {
  await openCustom(page);
  await fill(page, text);
  if (save) await action(page, "edit-next");
};
const windowAnswer = async (page, size) => {
  await custom(page, own, true);
  if (size === "wide") await saveNote(page, "question-note", null, "Keyboard note");
  await action(page, "option-note", 1);
  await fill(page, "Check the water");
  await action(page, "answer-tall");
};
const sheetAnswer = async page => {
  await action(page, "mix-mode", "sheet");
  await page.locator("#win-sheet [data-act='question-note'][data-q='0']").click();
  await fill(page, sheetNote);
};
const compose = (native, raw, mockupCrop, paired, width, height) => {
  execFileSync("convert", [raw, "-background", "white", "-gravity", "NorthWest", "-extent", `${width}x${height}`, "+repage", mockupCrop]);
  execFileSync("convert", [native, "(", "-size", `${gutterWidth}x${height}`, "xc:#888", ")", mockupCrop, "+append", paired]);
};
const STATES = {
  "note-open": page => action(page, "question-note"),
  "note-typed": async page => { await action(page, "question-note"); await fill(page, note); },
  "note-saved": noteDone,
  "optnote-open": async page => { await noteDone(page); await action(page, "option-note", 1); },
  "optnote-typed": async page => { await noteDone(page); await action(page, "option-note", 1); await fill(page, option); },
  "optnote-saved": optionDone,
  "custom-open": openCustom,
  "custom-typed": page => custom(page),
  "custom-next": page => custom(page, own, true),
  "sheet-answer": sheetAnswer,
  "sheet-esc-kept": async page => {
    await sheetAnswer(page);
    await page.locator("#edit-text").press("Escape");
    await page.locator("#win-answer").waitFor({ state: "hidden" });
  },
  "answer-image": async page => {
    await action(page, "question-note");
    await fill(page, imageNote);
    await action(page, "add-image");
  },
  "answer-image-removed": async page => {
    await action(page, "question-note");
    await fill(page, imageNote);
  },
  "window-open": windowAnswer,
  "window-restored": async (page, size) => {
    await windowAnswer(page, size);
    await fill(page, "Check the water pressure");
    await action(page, "answer-tall");
  },
  "window-esc": async (page, size) => {
    await windowAnswer(page, size);
    await fill(page, "Check the water pressure");
    await page.locator("#edit-text").press("Escape");
    await page.locator("#win-answer").waitFor({ state: "hidden" });
  },
  "file-menu": async page => {
    await action(page, "question-note");
    await fill(page, "First line\nSee @READ the suffix");
    await action(page, "files");
  },
  "file-completed": async page => {
    await action(page, "question-note");
    // F's file menu has canned names; show the same completed field as the real workspace run.
    await fill(page, "First line\nSee @README.md the suffix");
  },
};
const mockups = join(review, "mockup-crops");
const sideBySide = join(review, "side-by-side");
mkdirSync(mockups, { recursive: true });
mkdirSync(sideBySide, { recursive: true });
// Use the Windows UI fonts without changing system fontconfig. The worker can add per-user font directories.
const fontDirs = (process.env.LPT2302_FONT_DIRS ?? "/mnt/c/Windows/Fonts").split(":").filter(existsSync);
const fontConfig = join(review, "fonts.conf");
const escapeXml = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
writeFileSync(fontConfig, `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig>
<include>/etc/fonts/fonts.conf</include>
${fontDirs.map(dir => `<dir>${escapeXml(dir)}</dir>`).join("\n")}
</fontconfig>\n`);
const browser = await chromium.launch({
  executablePath: args.chrome, args: ["--font-render-hinting=none"],
  env: { ...process.env, FONTCONFIG_FILE: fontConfig },
});
const summary = [];
try {
  for (const theme of (args.theme ?? "paper,ink").split(",")) {
    for (const size of (args.size ?? "wide,280,hidden").split(",")) {
      for (const [label, apply] of Object.entries(STATES)) {
        if (args.label && !args.label.split(",").includes(label)) continue;
        const name = `${theme}-${size}-${label}.png`;
        const native = join(review, "native-crops", name);
        if (!existsSync(native)) continue;
        const header = readFileSync(native);
        const width = header.readUInt32BE(16), height = header.readUInt32BE(20);
        const context = await browser.newContext({ viewport: { width: Math.round(width / scale), height: Math.round(height / scale) }, deviceScaleFactor: scale });
        try {
          const page = await context.newPage();
          page.setDefaultTimeout(5000);
          await page.goto(`${pathToFileURL(mockup).href}?variant=mix&theme=${theme}`);
          await page.selectOption("#width", size === "280" ? "narrow" : size);
          await page.addStyleTag({ content: `.guide, .scenario { display: none; } .stage { flex: 1; } .stage > :not(.product) { display:none !important; }
            .app-tabs, .pane-header { ${label === "window-open" || label.startsWith("sheet-") ? "" : "display:none !important;"} }
            ${size === "hidden" ? "" : `.workspace[data-width] { grid-template-columns: minmax(0, 1fr) var(--split-control) ${size === "wide" ? 520 : 280}px !important; }`}` });
          await page.fill("#draft", draft);
          await apply(page, size);
          await page.evaluate(() => document.fonts.ready);
          // Use one complete workspace per frame: answer text is in the composer below both columns or in a floating window.
          const raw = join(mockups, name.replace(".png", "-raw.png"));
          await page.screenshot({ path: raw });
          compose(native, raw, join(mockups, name), join(sideBySide, name), width, height);
          const metrics = await page.evaluate(() => {
            function rect(selector) {
              const element = document.querySelector(selector);
              if (!element || !element.getClientRects().length) return null;
              const { x, y, width, height } = element.getBoundingClientRect();
              return { x, y, width, height };
            }
            const field = document.querySelector("#edit-text");
            return { activity: rect("#activity"), form: rect("#ask"), composer: rect("#composer"),
              pinIcon: rect("#answer-box .pin-icon"), pinText: rect("#answer-box .pin-text"), answerField: rect("#edit-text"),
              answerTextX: field ? field.getBoundingClientRect().x + Number.parseFloat(getComputedStyle(field).paddingLeft) + field.clientLeft : null,
              answerWindow: rect("#win-answer"), sheet: rect("#win-sheet") };
          });
          summary.push({ name, scale, ...metrics });
          console.log(`Compared ${name}`);
        } finally {
          await context.close();
        }
      }
    }
  }
} finally {
  await browser.close();
}
writeFileSync(join(review, "mockup-metrics.json"), JSON.stringify(summary, null, 2));
