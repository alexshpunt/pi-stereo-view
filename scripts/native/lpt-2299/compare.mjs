#!/usr/bin/env node
// Render the accepted Mix mockup using the scripted native fixtures. Native pixels are never resized.
// node compare.mjs --run RUN_OUT --mockup index.html [--pw playwright-core-dir] [--chrome EXE]
//                  [--themes paper,ink] [--sizes wide,280] [--labels dock,sheet,...] [--scale 1.5]
// Reads RUN_OUT/crops/<theme>-<size>-<state>.png; writes RUN_OUT/side-by-side/<state>-<theme>-<size>.png,
// the mockup half, and its layout metrics below side-by-side.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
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
const mode = value => async page => {
  await page.click(`#ask [data-act=mix-mode][data-value="${value}"]`);
  await page.waitForFunction(value => window.__mock.state().mix === value, value);
};
const choose = async page => {
  for (const i of [0, 1]) await page.locator(`#ask #pq-${i} [data-act=choose][data-value="0"]`).click();
};
const answeredPage = async page => {
  await mode("max")(page);
  await choose(page);
  await page.click("#ask #tab-0");
};
const review = modeName => async page => {
  await mode(modeName)(page);
  await choose(page);
  await page.click("#ask [data-act=continue]");
  await page.waitForFunction(() => window.__mock.state().review);
};
const sheetPage = async page => {
  await mode("sheet")(page);
  if (args["preanswered-sheet"] === "yes") await choose(page);
};
const STATES = {
  dock: {},
  "handle-focus": { after: async page => { await page.focus("#ask .mix-handle"); await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Tab"); } },
  dragged: { after: async page => { await page.evaluate(() => window.__mock.setMixHeight(document.querySelector("#ask").getBoundingClientRect().height + 110)); } },
  "dragged-max": { after: async page => { await page.evaluate(() => window.__mock.setMixHeight(window.__mock.mixLimits().max)); } },
  sheet: { full: true, after: sheetPage },
  "sheet-title-focus": { full: true, after: async page => {
    await sheetPage(page);
    await page.focus("#ask .win-title");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
  } },
  "sheet-review": { full: true, after: review("sheet") },
  "focus-outline": { full: true, after: async page => {
    await review("sheet")(page);
    const target = page.locator('#ask #tab-0');
    await target.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
  } },
  "focus-restore": { full: true, after: async page => {
    await review("sheet")(page);
    const target = page.locator('#ask [data-act=mix-mode][data-value=dock]');
    await target.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
  } },
  max: { after: answeredPage },
  "max-review": { after: review("max") },
  "max-hidden": { full: true, hidden: true, after: answeredPage },
  "max-hidden-review": { full: true, hidden: true, after: review("max") },
  "outline14-max": { count: 14, after: mode("max") },
  "outline14-sheet": { count: 14, full: true, after: mode("sheet") },
};
const labels = (args.labels ?? Object.keys(STATES).join(",")).split(",");
const themes = (args.themes ?? "paper,ink").split(",");
const sizes = (args.sizes ?? "wide,280").split(",");
const compare = join(run, "side-by-side");
mkdirSync(join(compare, "mockup"), { recursive: true });

// PNG size from the IHDR chunk; the side-by-side is composed by compose.py (Pillow).
const pngSize = file => { const head = readFileSync(file); return [head.readUInt32BE(16), head.readUInt32BE(20)]; };
const compose = join(dirname(fileURLToPath(import.meta.url)), "compose.py");
// The native App uses Segoe UI and CaskaydiaCove Nerd Font from Windows. Give Linux Chromium the same files through a private
// fontconfig. Set LPT2299_FONT_DIRS to the colon-separated font folders when the fonts are installed per user.
const fontDirs = (process.env.LPT2299_FONT_DIRS ?? "/mnt/c/Windows/Fonts").split(":").filter(existsSync);
const fontConf = join(compare, "fonts.conf");
writeFileSync(fontConf, `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig>
<include ignore_missing="yes">/etc/fonts/fonts.conf</include>${fontDirs.map(dir => `<dir>${dir}</dir>`).join("")}
<cachedir>/tmp/lpt2299-fontcache</cachedir></fontconfig>\n`);
const browser = await chromium.launch({
  args: ["--font-render-hinting=none"],
  env: { ...process.env, FONTCONFIG_FILE: fontConf },
  ...(args.chrome ?? process.env.LPT2299_CHROME ? { executablePath: args.chrome ?? process.env.LPT2299_CHROME } : {}),
});
const summary = [];
const errors = [];
try {
  for (const theme of themes) for (const size of sizes) for (const label of labels) {
    const state = STATES[label];
    if (!state) { console.warn(`Unknown label ${label}`); continue; }
    if ((state.hidden || label.startsWith("outline14")) && size !== "wide") continue;
    const name = `${theme}-${size}`;
    const nativeCrop = join(run, "crops", `${name}-${label}.png`);
    if (!existsSync(nativeCrop)) continue;   // the native chain did not take this frame
    const [nw, nh] = pngSize(nativeCrop);
    const width = WIDTHS[size];
    const paneHeight = nh / SCALE;
    const paneWidth = nw / SCALE;
    const context = await browser.newContext({ viewport: { width: 1700, height: 1000 }, deviceScaleFactor: SCALE });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(`${pathToFileURL(mockup).href}?variant=mix&theme=${theme}`);
      const hideNotes = page.locator('[data-act=notes][aria-pressed="true"]');
      if (await hideNotes.isVisible()) await hideNotes.click();
      // Do not change the checked-in mockup: give the existing Blocking scenario the native synthetic fixture before opening it.
      await page.evaluate(count => {
        const fixture = window.MOCK.blocking;
        const option = label => ({ label });
        fixture.title = count === 2 ? "Window host check" : "Outline check";
        fixture.questions.splice(1, Infinity, ...(count === 2 ? [{ label: "Paper", prompt: "Which paper stock?",
          type: "single", options: [{ label: "Matte", recommended: "Recommended · no glare" }, option("Gloss"), option("Recycled")] }]
          : Array.from({ length: 13 }, (_, index) => ({ label: `Tray ${index + 2}`, prompt: `Which finish for tray ${index + 2}?`,
            type: "single", options: [option("Matte"), option("Gloss"), option("Recycled")] }))));
      }, state.count ?? 2);
      await page.click('[data-act=preset][data-value="11"]');
      if (state.hidden) await page.selectOption("#width", "hidden");
      else await page.selectOption("#width", size === "280" ? "narrow" : "wide");
      // Force the Activity column to the native DIP width, whatever the mockup's own clamp says.
      if (!state.hidden) await page.addStyleTag({ content: `.workspace, .workspace[data-width] { grid-template-columns: minmax(0, 1fr) var(--split-control) ${width}px !important; }` });
      await page.evaluate(() => document.fonts.ready);
      const target = state.full ? "#workspace" : "#activity";
      let viewport = { width: 1700, height: 1000 };
      for (let attempt = 0; attempt < 5; attempt++) {
        const box = await page.locator(target).boundingBox();
        const okHeight = Math.abs(box.height - paneHeight) < 0.2;
        const okWidth = !state.full || Math.abs(box.width - paneWidth) < 0.6;
        if (okHeight && okWidth) break;
        viewport = { width: state.full ? Math.max(1100, Math.round(viewport.width + paneWidth - box.width)) : viewport.width,
          height: Math.max(700, Math.round(viewport.height + paneHeight - box.height)) };
        await page.setViewportSize(viewport);
        await page.waitForTimeout(150);
      }
      if (state.after) await state.after(page);
      await page.waitForTimeout(300);
      const box = await page.locator(target).boundingBox();
      const clip = state.full ? { x: box.x, y: box.y, width: paneWidth, height: paneHeight }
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
      const out = join(compare, `${label}-${name}.png`);
      execFileSync("python3", [compose, nativeCrop, raw, crop, out], { encoding: "utf8" });
      summary.push({ case: name, label, native: relative(run, nativeCrop), mockup: relative(run, crop),
        sideBySide: relative(run, out), size: [nw, nh], ask: metrics.ask });
      console.log(`${name} ${label}: ${out} (${nw}x${nh} each; mockup form ${JSON.stringify(metrics.ask)})`);
    } catch (error) {
      const firstLine = String(error).split("\n")[0];
      errors.push({ case: name, label, error: firstLine });
      console.error(`${name} ${label}: ${firstLine}`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
writeFileSync(join(compare, "summary.json"), JSON.stringify(summary, null, 1));


if (errors.length) {
  writeFileSync(join(compare, "errors.json"), JSON.stringify(errors, null, 1));
  process.exitCode = 1;
}
