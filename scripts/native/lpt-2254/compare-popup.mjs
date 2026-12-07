#!/usr/bin/env node
// Renders the terminal popup of the LPT-2254 mockup (pierdr mockups/background-terminals, preset "Show me" `popup`) in Paper
// and Ink with a headless Chromium at device scale 1.5, brings it into the state of each native frame and writes
//   native (left) | mockup (right), both cropped to the popup plus a 10 DIP margin.
//
// node compare-popup.mjs --run RUN_OUT --mockup index.html [--pw PATH_TO_playwright-core] [--chrome EXE] [--themes paper,ink] [--sizes wide,280]
// Native crops come from the driver: RUN_OUT/crops/<theme>-<size>-popup-popup-<state>-popup.png.
// Output: RUN_OUT/compare/<theme>-<size>-popup-<state>.png, RUN_OUT/compare/mockup/<theme>-<size>-popup-<state>.png.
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
  console.error("Usage: node compare-popup.mjs --run RUN_OUT --mockup index.html [--pw dir] [--chrome exe] [--themes paper,ink] [--sizes wide,280]");
  process.exit(2);
}
const require = createRequire(args.pw ? join(resolve(args.pw), "package.json") : import.meta.url);
const { chromium } = require(args.pw ? resolve(args.pw) : "playwright-core");
const SCALE = 1.5;
const MARGIN = 10;
const themes = (args.themes ?? "paper,ink").split(",");
const sizes = (args.sizes ?? "wide,280").split(",");
const states = ["follow", "scrolled", "confirm", "stopped"];
const compare = join(run, "compare");
mkdirSync(join(compare, "mockup"), { recursive: true });
const magick = (...argv) => execFileSync(argv[0], argv.slice(1), { encoding: "utf8" }).trim();
const fontDirs = (process.env.LPT2254_FONT_DIRS ?? "/mnt/c/Windows/Fonts:/mnt/c/Users/user/AppData/Local/Microsoft/Windows/Fonts").split(":").filter(existsSync);
const fontConf = join(compare, "fonts-popup.conf");
writeFileSync(fontConf, `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig>
<include ignore_missing="yes">/etc/fonts/fonts.conf</include>${fontDirs.map(dir => `<dir>${dir}</dir>`).join("")}
<cachedir>/tmp/lpt2254-fontcache</cachedir></fontconfig>\n`);
const browser = await chromium.launch({
  args: ["--font-render-hinting=none"],
  env: { ...process.env, FONTCONFIG_FILE: fontConf },
  ...(args.chrome ?? process.env.LPT2254_CHROME ? { executablePath: args.chrome ?? process.env.LPT2254_CHROME } : {}),
});
const summary = [];
try {
  for (const theme of themes) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 996 }, deviceScaleFactor: SCALE });
    const page = await context.newPage();
    await page.goto(pathToFileURL(mockup).href);
    await page.click(`#${theme}`);
    await page.click('[data-preset="popup"]');
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(1500);
    const popup = page.locator(".popup");
    const shoot = async state => {
      const box = await popup.boundingBox();
      const clip = { x: box.x - MARGIN, y: box.y - MARGIN, width: box.width + 2 * MARGIN, height: box.height + 2 * MARGIN };
      const raw = join(compare, "mockup", `${theme}-popup-${state}-raw.png`);
      await page.screenshot({ path: raw, clip });
      return { raw, box };
    };
    const frames = {};
    frames.follow = await shoot("follow");
    // Scrolled away from the tail: the transcript's scroller goes to the top.
    await page.evaluate(() => {
      const scroller = [...document.querySelectorAll(".popup *")].find(e => e.scrollHeight > e.clientHeight + 5 && getComputedStyle(e).overflowY !== "visible");
      if (scroller) { scroller.scrollTop = 0; scroller.dispatchEvent(new Event("scroll")); }
    });
    await page.waitForTimeout(400);
    frames.scrolled = await shoot("scrolled");
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press("d");
    await page.waitForTimeout(400);
    frames.confirm = await shoot("confirm");
    await page.keyboard.press("y");
    await page.waitForTimeout(800);
    frames.stopped = await shoot("stopped");
    for (const size of sizes) {
      for (const state of states) {
        const native = join(run, "crops", `${theme}-${size}-popup-popup-${state}-popup.png`);
        if (!existsSync(native)) { console.warn(`${theme}-${size} ${state}: no native crop ${native}; skipped`); continue; }
        const [nw, nh] = magick("identify", "-format", "%w %h", native).split(" ").map(Number);
        const crop = join(compare, "mockup", `${theme}-${size}-popup-${state}.png`);
        magick("convert", frames[state].raw, "-background", "white", "-gravity", "NorthWest", "-extent", `${nw}x${nh}`, crop);
        const out = join(compare, `${theme}-${size}-popup-${state}.png`);
        magick("convert", native, "(", "-size", "12x" + nh, "xc:#888888", ")", crop, "+append", out);
        summary.push({ theme, size, state, native, mockup: crop, sideBySide: out, mockupBox: frames[state].box });
        console.log(`${theme}-${size} ${state}: ${out}`);
      }
    }
    await context.close();
  }
} finally {
  await browser.close();
}
writeFileSync(join(compare, "popup-summary.json"), JSON.stringify(summary, null, 1));
