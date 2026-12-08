#!/usr/bin/env node
// Renders the accepted mockup (pierdr mockups/ask-user-styles, variant F "Mix") in the queue states of the LPT-2300 native frames,
// in Paper and Ink, with a headless Chromium sized so that its Activity pane has the same DIP size as the native App's (520 or 280
// wide, the native pane height, device scale = the native DPI / 96), crops the same region as the native crop and writes native |
// mockup side by side (`compose.py` of the LPT-2297 harness, Pillow). Same method as scripts/native/lpt-2297/compare.mjs.
//
//   label             mockup state                                                                   region
//   queued            default: "Greenhouse opening plan", "2 pending" and "Put questions aside"     Activity column
//   queued-list       the same, the pill's list open ("Open")                                         Activity column
//   queued-focus      the same, keyboard focus on the pill                                            Activity column
//   aside             first option chosen, then "Put questions aside": the Resume questions strip     Activity column
//   blocking-pending  background put aside, Mock blocking call: "Confirm the print run", "2 pending"  Activity column
//   blocking-list     the same, the pill's list ("Open", "Aside")                                      Activity column
//   blocking-focus    the same, keyboard focus on the pill                                            Activity column
//   queued-three      first option chosen, Mock background call: "3 pending" list ("Open", "Queued")  Activity column
//   hidden            the same, list closed and Activity hidden                                       whole pane
//
// node compare.mjs --run RUN_OUT --mockup index.html [--pw DIR_OF_playwright-core] [--chrome EXE] [--themes paper,ink]
//                  [--sizes wide,280] [--labels ...] [--scale 1.5]
// Output: RUN_OUT/compare/<case>-<label>.png (native | mockup), compare/mockup/<case>-<label>.png and
// compare/<case>-<label>-mockup.json (the mockup's measured boxes in DIP).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
const click = (page, action) => page.locator(`[data-act=${action}]`).first().click();
const pickBench = page => page.locator('#ask [data-act=choose][data-value="0"]').click();
const ringOnPill = control => async page => {
  await page.focus(`#ask [data-act=${control}]`);
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press("Shift+Tab");
    if (await page.locator("#ask .pending-pill:focus-visible").count()) return;
  }
  throw new Error("Could not reach the mockup's pending pill with Shift-Tab");
};
const aside = async page => { await pickBench(page); await click(page, "defer"); };
const blocking = async page => { await aside(page); await click(page, "foreground"); };
const queuedThree = async page => { await pickBench(page); await click(page, "background"); };
const STATES = {
  queued: {},
  "queued-list": { after: page => click(page, "queue") },
  "queued-focus": { after: ringOnPill("defer") },
  aside: { after: aside },
  "blocking-pending": { after: blocking },
  "blocking-list": { after: async page => { await blocking(page); await click(page, "queue"); } },
  "blocking-focus": { after: async page => { await blocking(page); await ringOnPill("dismiss")(page); } },
  "queued-three": { after: async page => { await queuedThree(page); await click(page, "queue"); } },
  hidden: { full: true, hidden: true, after: queuedThree },
};
const labels = (args.labels ?? Object.keys(STATES).join(",")).split(",");
const themes = (args.themes ?? "paper,ink").split(",");
const sizes = (args.sizes ?? "wide,280,hidden").split(",");
const compare = join(run, "compare");
mkdirSync(join(compare, "mockup"), { recursive: true });

const pngSize = file => { const head = readFileSync(file); return [head.readUInt32BE(16), head.readUInt32BE(20)]; };
const compose = join(dirname(fileURLToPath(import.meta.url)), "../lpt-2297/compose.py");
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
    const hidden = state.hidden || size === "hidden";
    const full = state.full || hidden;
    const name = `${theme}-${size}`;
    const nativeCrop = join(run, "crops", `${name}-${label}.png`);
    if (!existsSync(nativeCrop)) continue;   // the native run did not take this frame
    const [nw, nh] = pngSize(nativeCrop);
    const width = WIDTHS[size];
    const paneHeight = nh / SCALE;
    const paneWidth = nw / SCALE;
    const context = await browser.newContext({ viewport: { width: 1700, height: 1000 }, deviceScaleFactor: SCALE });
    const page = await context.newPage();
    await page.goto(`${pathToFileURL(mockup).href}?variant=mix&theme=${theme}`);
    await page.click('[data-act=notes][aria-pressed="true"]').catch(() => {});
    if (hidden) await page.selectOption("#width", "hidden");
    else await page.selectOption("#width", size === "280" ? "narrow" : "wide");
    if (state.after) await state.after(page);
    // Force the Activity column to the native DIP width, whatever the mockup's own clamp says.
    if (!hidden) await page.addStyleTag({ content: `.workspace, .workspace[data-width] { grid-template-columns: minmax(0, 1fr) var(--split-control) ${width}px !important; }` });
    await page.evaluate(() => document.fonts.ready);
    const target = full ? "#workspace" : "#activity";
    let viewport = { width: 1700, height: 1000 };
    for (let attempt = 0; attempt < 5; attempt++) {
      const box = await page.locator(target).boundingBox();
      const okHeight = Math.abs(box.height - paneHeight) < 0.2;
      const okWidth = !full || Math.abs(box.width - paneWidth) < 0.6;
      if (okHeight && okWidth) break;
      viewport = { width: full ? Math.max(1100, Math.round(viewport.width + paneWidth - box.width)) : viewport.width,
        height: Math.max(700, Math.round(viewport.height + paneHeight - box.height)) };
      await page.setViewportSize(viewport);
      await page.waitForTimeout(150);
    }
    await page.waitForTimeout(700);
    const box = await page.locator(target).boundingBox();
    const clip = full ? { x: box.x, y: box.y, width: paneWidth, height: paneHeight }
      : { x: box.x - DIVIDER, y: box.y, width: width + DIVIDER, height: paneHeight };
    const raw = join(compare, "mockup", `${name}-${label}-raw.png`);
    await page.screenshot({ path: raw, clip });
    const metrics = await page.evaluate(() => {
      const rect = selector => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      };
      return {
        activity: rect("#activity"), ask: rect("#ask"), pill: rect("#ask .pending-pill"), queue: rect("#queue"),
        away: rect("#ask [data-act=defer]"), dismiss: rect("#ask [data-act=dismiss]"), reopen: rect("#ask [data-act=reopen]"),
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
