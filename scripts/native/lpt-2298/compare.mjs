#!/usr/bin/env node
// LPT-2298: renders the accepted mockup (pierdr mockups/ask-user-styles, variant F "Mix": the default "Greenhouse opening plan" form, the "Notes"
// preset and the "Extra many tabs" preset) in the states of the LPT-2298 native frames, in Paper and Ink, in the same way as the LPT-2297 compare:
// with a headless Chromium sized so that its Activity pane has the same DIP size as the native App's, crops the same region as the native
// crop and writes native | mockup side by side. Labels (the native frame names `<case>-<label>.png`):
//   q1-question, q1-pick, q1-notes, q1-signage, q1-type-confirm   the default "Greenhouse opening plan" form and the "Notes" preset
//   q5-jump, q5-jumped, q5-jump-answered                            the "Extra many tabs" preset (fourteen questions) with the question menu
//
// node compare.mjs --run RUN_OUT --mockup index.html [--pw DIR_OF_playwright-core] [--chrome EXE] [--themes paper,ink]
//                  [--sizes wide,280] [--labels question,chosen,...] [--scale 1.5]
// Output: RUN_OUT/compare/<case>-<label>.png (native | mockup, same size), compare/mockup/<case>-<label>.png and
// compare/<case>-<label>-mockup.json (the mockup's measured boxes in DIP).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
  if (value.startsWith("--")) pairs.push([value.slice(2), all[index + 1]]);
  return pairs;
}, []));
const run = resolve(args.run ?? "");
const mockup = resolve(args.mockup ?? "");
if (!args.run || !args.mockup || !existsSync(run) || !existsSync(mockup)) {
  console.error("Usage: node compare.mjs --run RUN_OUT --mockup index.html [--pw playwright-core dir] [--chrome exe] [--themes paper,ink] [--sizes wide,280] [--labels ...]");
  process.exit(2);
}
const require = createRequire(args.pw ? join(resolve(args.pw), "package.json") : import.meta.url);
const { chromium } = require(args.pw ? resolve(args.pw) : "playwright-core");

const WIDTHS = { wide: 520, "280": 280 };
const DIVIDER = 8;                  // DIP between the chat pane and the Activity pane in the native App
const SCALE = Number(args.scale ?? 1.5);
const CHROME_DIP = 66.67;           // DIP of the title bar and tab strip above the native pane
const STATES = {
  "q1-question": "opening", "q1-focus-note": "opening", "q1-focus-own": "opening", "q1-pick": "opening",
  "q1-option-editor": "opening", "q1-notes": "opening", "q1-signage": "opening", "q1-type-confirm": "opening",
  "q1-own-editor": "opening", "q1-review": "opening", "q1-review-notes": "opening", "q1-review-confirm": "opening",
  "q2-review-hidden": "opening", "q2-skipped": "reviewFixture", "q2-review-skipped": "reviewFixture", "q2-jump-skipped": "reviewFixture", "q2-cancel-confirm": "reviewFixture",
  "q3-all-skipped": "reviewFixture", "q5-jump": "extraManyTabs", "q5-jumped": "extraManyTabs", "q5-jump-answered": "extraManyTabs",
  "q5-review14": "extraManyTabs", "q5-dismiss-confirm": "extraManyTabs",
};

// Set only the mockup's synthetic fixture and in-memory answer state, not its rendering or layout. The selected choices,
// note text and review state match the native driver; the mockup uses its own render, fit, scroll and focus rules.
async function setState(page, fixture, label) {
  await page.evaluate(({ fixture, label }) => {
    forms = []; reservations = [];
    const form = addForm('foreground', M[fixture]);
    const [bench, signage, labels] = form.questions;
    if (fixture === 'opening') {
      if (!['q1-question', 'q1-focus-note', 'q1-focus-own'].includes(label)) bench.selected = [0];
      const note = text => ({ text, images: [] });
      const east = 'East has 12 free trays but the label is missing; the aisle is wide enough for two carts.\nAsk Dana to reprint the label first.';
      if (['q1-notes', 'q1-signage', 'q1-type-confirm', 'q1-own-editor'].includes(label) || label.startsWith('q1-review')) {
        bench.note = note('Both benches are workable. Visitors should see labeled plants on day one, so I would rather delay the east bench than open it unlabeled.');
        bench.notes = { 0: note('Ready now. I will confirm the misting schedule with the lead before Monday.'), 1: note(east), 2: note('Only if the delivery is late.') };
      }
      if (['q1-signage', 'q1-type-confirm', 'q1-own-editor'].includes(label)) form.tab = 1;
      if (label === 'q1-type-confirm') {
        signage.selected = [0, 1];
        guard = 'type'; notice = 'Switching to one answer clears the chosen options.';
      }
      if (label === 'q1-own-editor' || label.startsWith('q1-review')) signage.selected = [0];
      if (label.startsWith('q1-review')) {
        signage.custom = note('A QR code that links to the plan'); signage.customSelected = true;
        form.tab = form.questions.length;
      }
      if (['q1-review-notes', 'q1-review-confirm'].includes(label)) {
        form.comments.submit = note('Thanks. Please send the final plan to the lead when you are done.');
        form.comments.cancel = note('If I cancel, keep my notes and do not open any bench.');
      }
      if (label === 'q2-review-hidden') { signage.skipped = true; form.tab = form.questions.length; }
      if (label === 'q1-review-confirm') confirmReview('submit', true);
      if (label === 'q1-option-editor' || label === 'q1-own-editor') {
        openEditor(label === 'q1-own-editor' ? 'custom' : 'option', label === 'q1-option-editor' ? 1 : undefined);
        editor.text = label === 'q1-own-editor' ? 'A QR code that links to the plan' : east;
      }
    } else if (fixture === 'reviewFixture') {
      bench.skipped = true;
      if (label === 'q2-skipped') form.tab = 1;
      else {
        signage.skipped = true; form.tab = form.questions.length;
        if (label === 'q3-all-skipped') labels.skipped = true; else labels.selected = [1];
        if (label === 'q2-jump-skipped') ui.jump = true;
        if (label === 'q2-cancel-confirm') {
          form.comments.cancel = { text: 'Order placed by phone, so no bench decision is needed today.', images: [] };
          confirmReview('cancel', true);
        }
      }
    } else {
      if (['q5-jumped', 'q5-jump-answered'].includes(label)) form.tab = 10;
      if (['q5-jump-answered', 'q5-review14', 'q5-dismiss-confirm'].includes(label)) form.questions[10].selected = [0];
      if (['q5-jump', 'q5-jump-answered'].includes(label)) ui.jump = true;
      if (label === 'q5-review14') form.tab = form.questions.length;
      if (label === 'q5-dismiss-confirm') {
        form.tab = 13;
        form.questions[13].note = { text: 'Escape order check', images: [] };
        guard = 'dismiss'; notice = 'This form has a draft. Cancel again to discard it.';
      }
    }
    render(undefined, false);
  }, { fixture, label });
  // Use keyboard modality for the focus-visible ring (not JS focus alone).
  if (label === 'q1-focus-note' || label === 'q1-focus-own') {
    await page.keyboard.press('Tab');
    await page.locator(label === 'q1-focus-note' ? '#ask [data-act=question-note]' : '#ask [data-act=choose][data-value="3"]').focus();
  }
}
const labels = (args.labels ?? Object.keys(STATES).join(",")).split(",");
const themes = (args.themes ?? "paper,ink").split(",");
const sizes = (args.sizes ?? "wide,280,hidden").split(",");
const compare = join(run, "compare");
mkdirSync(join(compare, "mockup"), { recursive: true });

// PNG size from the IHDR chunk; the side-by-side is composed by compose.py (Pillow).
const pngSize = file => { const head = readFileSync(file); return [head.readUInt32BE(16), head.readUInt32BE(20)]; };
const compose = join(dirname(fileURLToPath(import.meta.url)), "compose.py");
// The native App uses Segoe UI and CaskaydiaCove Nerd Font from Windows. Give Linux Chromium the same files through a private
// fontconfig. Set LPT2297_FONT_DIRS (colon-separated) to include additional font folders.
const fontDirs = (process.env.LPT2297_FONT_DIRS ?? "/mnt/c/Windows/Fonts").split(":").filter(existsSync);
const fontConf = join(compare, "fonts.conf");
writeFileSync(fontConf, `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig>
<include ignore_missing="yes">/etc/fonts/fonts.conf</include>${fontDirs.map(dir => `<dir>${dir}</dir>`).join("")}
<cachedir>/tmp/lpt2297-fontcache</cachedir></fontconfig>\n`);
const browser = await chromium.launch({
  args: ["--font-render-hinting=none"],
  env: { ...process.env, FONTCONFIG_FILE: fontConf },
  ...(args.chrome ?? process.env.LPT2297_CHROME ? { executablePath: args.chrome ?? process.env.LPT2297_CHROME } : {}),
});
const summary = [];
try {
  for (const theme of themes) for (const size of sizes) for (const label of labels) {
    const fixture = STATES[label];
    if (!fixture) { console.warn(`Unknown label ${label}`); continue; }
    const hidden = size === "hidden";
    const name = `${theme}-${size}`;
    const nativeCrop = join(run, "crops", `${name}-${label}.png`);
    if (!existsSync(nativeCrop)) continue;   // the native chain did not take this frame
    const [nw, nh] = pngSize(nativeCrop);
    const width = WIDTHS[size];
    const paneHeight = nh / SCALE;
    const paneWidth = nw / SCALE;
    const context = await browser.newContext({ viewport: { width: 1700, height: 1000 }, deviceScaleFactor: SCALE });
    const page = await context.newPage();
    await page.goto(`${pathToFileURL(mockup).href}?variant=mix&theme=${theme}`);
    const notesButton = page.locator('[data-act=notes][aria-pressed="true"]');
    if (await notesButton.count()) await notesButton.click();
    await page.selectOption("#width", hidden ? "hidden" : size === "280" ? "narrow" : "wide");
    await setState(page, fixture, label);
    // Force the Activity column to the native DIP width, whatever the mockup's own clamp says.
    if (!hidden) await page.addStyleTag({ content: `.workspace, .workspace[data-width] { grid-template-columns: minmax(0, 1fr) var(--split-control) ${width}px !important; }` });
    await page.evaluate(() => document.fonts.ready);
    const target = hidden ? "#workspace" : "#activity";
    let viewport = { width: 1700, height: 1000 };
    for (let attempt = 0; attempt < 5; attempt++) {
      const box = await page.locator(target).boundingBox();
      const okHeight = Math.abs(box.height - paneHeight) < 0.2;
      const okWidth = !hidden || Math.abs(box.width - paneWidth) < 0.6;
      if (okHeight && okWidth) break;
      viewport = { width: hidden ? Math.max(1100, Math.round(viewport.width + paneWidth - box.width)) : viewport.width,
        height: Math.max(700, Math.round(viewport.height + paneHeight - box.height)) };
      await page.setViewportSize(viewport);
      await page.waitForTimeout(150);
    }
    await page.waitForTimeout(700);
    const box = await page.locator(target).boundingBox();
    const clip = hidden ? { x: box.x, y: box.y, width: paneWidth, height: paneHeight }
      : { x: box.x - DIVIDER, y: box.y, width: width + DIVIDER, height: paneHeight };
    const raw = join(compare, "mockup", `${name}-${label}-raw.png`);
    await page.screenshot({ path: raw, clip });
    const metrics = await page.evaluate(() => {
      const rect = (selector, root = document) => {
        const element = root.querySelector(selector);
        if (!element) return null;
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      };
      const textRect = element => {
        if (!element) return null;
        const range = document.createRange();
        range.selectNodeContents(element);
        const { x, y, width, height } = range.getBoundingClientRect();
        return { x, y, width, height };
      };
      const ask = document.querySelector("#ask");
      return {
        activity: rect("#activity"), ask: rect("#ask"),
        title: textRect(ask?.querySelector(".mix-title")), trail: textRect(ask?.querySelector(".crumb-now .ellipsis")),
        step: textRect(ask?.querySelector(".step-text")), prompt: textRect(ask?.querySelector(".prompt-row h3")),
        contextHead: textRect(ask?.querySelector(".ctx-title")), contextText: textRect(ask?.querySelector(".peek-text")),
        mode: textRect(ask?.querySelector(".choice-mode")),
        choices: [...(ask?.querySelectorAll(".choice") ?? [])].map(el => ({ box: (({ x, y, width, height }) => ({ x, y, width, height }))(el.getBoundingClientRect()),
          text: textRect(el.querySelector(".choice-text")), rec: textRect(el.querySelector(".rec")), mark: rect(".mark", el) })),
        footer: rect(".ask-foot"), buttons: [...(ask?.querySelectorAll(".ask-foot button") ?? [])].map(el => ({ label: el.textContent.trim(), ...rect(":scope", el.parentElement) })),
        viewport: [innerWidth, innerHeight],
      };
    });
    writeFileSync(join(compare, `${name}-${label}-mockup.json`), JSON.stringify({ clip, scale: SCALE, ...metrics }, null, 1));

    const crop = join(compare, "mockup", `${name}-${label}.png`);
    const out = join(compare, `${name}-${label}.png`);
    execFileSync("python3", [compose, nativeCrop, raw, crop, out], { encoding: "utf8" });
    summary.push({ case: name, label, native: nativeCrop, mockup: crop, sideBySide: out, size: [nw, nh], ask: metrics.ask });
    console.log(`${name} ${label}: ${out} (${nw}x${nh} each; mockup form ${JSON.stringify(metrics.ask)})`);
    await context.close();
  }
} finally {
  await browser.close();
}
writeFileSync(join(compare, "summary.json"), JSON.stringify(summary, null, 1));
void CHROME_DIP;
