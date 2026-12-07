#!/usr/bin/env node
// Renders the accepted mockup (pierdr mockups/ask-user-styles, variant F "Mix", case 11 "Blocking": "Confirm the print run") in the
// states of the LPT-2297 native frames, in Paper and Ink, with a headless Chromium sized so that its Activity pane has the same
// DIP size as the native App's (520 or 280 wide, the native pane height, device scale = the native DPI / 96), crops the same
// region as the native crop and writes native | mockup side by side. It also records the mockup's measured boxes, so layout can
// be compared in numbers (the mockup's DIP x scale = native pixels).
//
//   label      mockup state                                                    region
//   question   case 11, first question                                        Activity column
//   focus      "24 labels" picked and focused (native: after the click; the App rings any focus)   Activity column
//   chosen     "12 labels" chosen                                              Activity column
//   review     Next pressed                                                    Activity column
//   confirm    Submit answers pressed once ("Confirm submit")                  Activity column
//   hidden     Activity hidden, "12 labels" chosen                              whole pane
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
const choose = async page => { await page.click('#ask [data-act=choose][data-value="0"]'); };
const STATES = {
  question: {},
  focus: { after: async page => { await page.click('#ask [data-act=choose][data-value="1"]'); await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Tab"); } },
  chosen: { after: choose },
  review: { after: async page => { await choose(page); await page.click("#ask [data-act=continue]"); } },
  confirm: { after: async page => { await choose(page); await page.click("#ask [data-act=continue]"); await page.click("#ask [data-act=submit]"); } },
  hidden: { full: true, hidden: true, after: choose },
};
const labels = (args.labels ?? Object.keys(STATES).join(",")).split(",");
const themes = (args.themes ?? "paper,ink").split(",");
const sizes = (args.sizes ?? "wide,280").split(",");
const compare = join(run, "compare");
mkdirSync(join(compare, "mockup"), { recursive: true });

// PNG size from the IHDR chunk; the side-by-side is composed by compose.py (Pillow).
const pngSize = file => { const head = readFileSync(file); return [head.readUInt32BE(16), head.readUInt32BE(20)]; };
const compose = join(dirname(fileURLToPath(import.meta.url)), "compose.py");
// The native App uses Segoe UI and CaskaydiaCove Nerd Font from Windows. Give Linux Chromium the same files through a private
// fontconfig (font dirs: LPT2297_FONT_DIRS, colon separated; default the Windows and the user's font folders).
const fontDirs = (process.env.LPT2297_FONT_DIRS ?? "/mnt/c/Windows/Fonts:/mnt/c/Users/ZinLaptop/AppData/Local/Microsoft/Windows/Fonts:/mnt/c/Users/user/AppData/Local/Microsoft/Windows/Fonts").split(":").filter(existsSync);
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
    const state = STATES[label];
    if (!state) { console.warn(`Unknown label ${label}`); continue; }
    if (state.hidden && size !== "wide") continue;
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
    await page.click('[data-act=notes][aria-pressed="true"]').catch(() => {});
    await page.click('[data-act=preset][data-value="11"]');
    if (state.hidden) await page.selectOption("#width", "hidden");
    else await page.selectOption("#width", size === "280" ? "narrow" : "wide");
    if (state.after) await state.after(page);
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
    await page.waitForTimeout(700);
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
