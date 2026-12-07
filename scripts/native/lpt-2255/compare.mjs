#!/usr/bin/env node
// Renders the accepted mockup (pierdr mockups/background-terminals at 35034b9) in the states of the LPT-2255 native frames, in
// Paper and Ink, with a headless Chromium sized so that its panes have the same DIP size as the native App's pane (Activity
// 520 or 280 wide, 929.3 high, device scale 1.5), crops the same region as the native crops and writes native | mockup:
//
//   label        mockup state                                              region
//   three        preset "live" (280: preset "narrow")                      Activity column
//   form         preset "ask"                                              Activity column
//   form-chosen  preset "ask" with the East option chosen                  Activity column
//   strip        preset "live", the dock header clicked                    Activity column
//   many         preset "many" (eight terminals)                           Activity column
//   hidden       preset "chat" (Activity hidden)                           whole pane
//   hidden-many  preset "many", then Activity hidden                       whole pane
//
// node compare.mjs --run RUN_OUT --mockup index.html [--pw PATH_TO_playwright-core] [--chrome EXE] [--themes paper,ink]
//                  [--sizes wide,280] [--labels three,form,...]
// Output: RUN_OUT/compare/<case>-<label>.png (native | mockup, same size), RUN_OUT/compare/mockup/<case>-<label>.png and
// RUN_OUT/compare/<case>-<label>-mockup.json (the mockup's measured boxes).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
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
const DIVIDER = 8;                 // DIP between the chat pane and the Activity pane in the native App
const SCALE = 1.5;
const PANE_HEIGHT = 1394 / SCALE;  // DIP; the native pane is 1394 px high
const PANE_WIDTH = 1920 / SCALE;   // DIP; the native window is 1920 px wide
const STATES = {
  three: { preset: size => (size === "280" ? "narrow" : "live") },
  form: { preset: () => "ask" },
  "form-chosen": { preset: () => "ask", after: async page => { await page.check('input[value="East"]'); } },
  strip: { preset: () => "live", after: async page => { await page.click("#dock-toggle"); } },
  many: { preset: () => "many" },
  hidden: { preset: () => "chat", full: true },
  "hidden-many": { preset: () => "many", full: true, after: async page => { await page.click("#hide-activity"); } },
};
const labels = (args.labels ?? Object.keys(STATES).join(",")).split(",");
const themes = (args.themes ?? "paper,ink").split(",");
const sizes = (args.sizes ?? "wide,280").split(",");
const compare = join(run, "compare");
mkdirSync(join(compare, "mockup"), { recursive: true });

const magick = (...argv) => execFileSync(argv[0], argv.slice(1), { encoding: "utf8" }).trim();
// The native App uses Segoe UI and CaskaydiaCove Nerd Font from Windows. Give Linux Chromium the same files through a
// private fontconfig (font dirs: LPT2253_FONT_DIRS, colon separated; default the Windows and the user's font folders).
const fontDirs = (process.env.LPT2253_FONT_DIRS ?? "/mnt/c/Windows/Fonts:/mnt/c/Users/user/AppData/Local/Microsoft/Windows/Fonts").split(":").filter(existsSync);
const fontConf = join(compare, "fonts.conf");
writeFileSync(fontConf, `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig>
<include ignore_missing="yes">/etc/fonts/fonts.conf</include>${fontDirs.map(dir => `<dir>${dir}</dir>`).join("")}
<cachedir>/tmp/lpt2255-fontcache</cachedir></fontconfig>\n`);
const browser = await chromium.launch({
  args: ["--font-render-hinting=none"],
  env: { ...process.env, FONTCONFIG_FILE: fontConf },
  ...(args.chrome ?? process.env.LPT2253_CHROME ? { executablePath: args.chrome ?? process.env.LPT2253_CHROME } : {}),
});
const summary = [];
try {
  for (const theme of themes) for (const size of sizes) for (const label of labels) {
    const state = STATES[label];
    if (!state) { console.warn(`Unknown label ${label}`); continue; }
    const name = `${theme}-${size}`;
    const nativeCrop = join(run, "crops", `${name}-${label}.png`);
    if (!existsSync(nativeCrop)) continue;   // the native chain did not take this frame (hidden is wide only, or the case failed)
    const width = WIDTHS[size];
    const context = await browser.newContext({ viewport: { width: 1700, height: 1000 }, deviceScaleFactor: SCALE });
    const page = await context.newPage();
    await page.goto(pathToFileURL(mockup).href);
    await page.click(`#${theme}`);
    await page.click(`[data-preset="${state.preset(size)}"]`);
    if (state.after) await state.after(page);
    // Force the Activity column to the native DIP width, whatever the mockup's own clamp or "narrow" mode says.
    await page.addStyleTag({ content: `.panes, [data-width] .panes { grid-template-columns: minmax(0, 1fr) ${width}px !important; }` });
    await page.evaluate(() => document.fonts.ready);
    const target = state.full ? "#workspace" : "#activity";
    let viewport = { width: 1700, height: 1000 };
    for (let attempt = 0; attempt < 4; attempt++) {
      const box = await page.locator(target).boundingBox();
      if (state.full ? Math.abs(box.height - PANE_HEIGHT) < 0.1 && Math.abs(box.width - PANE_WIDTH) < 0.6 : Math.abs(box.height - PANE_HEIGHT) < 0.1) break;
      viewport = { width: state.full ? Math.max(1100, Math.round(viewport.width + PANE_WIDTH - box.width)) : viewport.width,
        height: Math.max(700, Math.round(viewport.height + PANE_HEIGHT - box.height)) };
      await page.setViewportSize(viewport);
    }
    await page.waitForTimeout(1500); // let the simulated terminals tick, as in the native run
    const box = await page.locator(target).boundingBox();
    const clip = state.full ? { x: box.x, y: box.y, width: PANE_WIDTH, height: PANE_HEIGHT }
      : { x: box.x - DIVIDER, y: box.y, width: width + DIVIDER, height: PANE_HEIGHT };
    const raw = join(compare, "mockup", `${name}-${label}-raw.png`);
    await page.screenshot({ path: raw, clip });
    const metrics = await page.evaluate(() => {
      const rect = selector => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      };
      return { activity: rect("#activity"), workspace: rect("#workspace"), dock: rect("#dock"), dockItems: rect("#dock-items"), ask: rect("#ask"),
        viewport: [innerWidth, innerHeight] };
    });
    writeFileSync(join(compare, `${name}-${label}-mockup.json`), JSON.stringify({ clip, ...metrics }, null, 1));

    const crop = join(compare, "mockup", `${name}-${label}.png`);
    const [nw, nh] = magick("identify", "-format", "%w %h", nativeCrop).split(" ").map(Number);
    // Same size as the native crop, whatever the browser rounded to.
    magick("convert", raw, "-background", "white", "-gravity", "NorthWest", "-extent", `${nw}x${nh}`, crop);
    const out = join(compare, `${name}-${label}.png`);
    magick("convert", nativeCrop, "(", "-size", "12x" + nh, "xc:#888888", ")", crop, "+append", out);
    summary.push({ case: name, label, native: nativeCrop, mockup: crop, sideBySide: out, size: [nw, nh], dock: metrics.dock, ask: metrics.ask });
    console.log(`${name} ${label}: ${out} (${nw}x${nh} each; mockup dock ${JSON.stringify(metrics.dock)})`);
    await context.close();
  }
} finally {
  await browser.close();
}
writeFileSync(join(compare, "summary.json"), JSON.stringify(summary, null, 1));
