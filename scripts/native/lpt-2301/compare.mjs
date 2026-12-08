#!/usr/bin/env node
// Native | accepted variant F (Mix) at the same scale, in Paper/Ink and Activity wide/280/hidden.
// Use F's "Confirm the print run" fixture, optionally replacing its context with the identical synthetic file used by the driver.
// F hosts the editor in the composer (slice E); the C worktree's fallback editor sits in the form. Compare both in full.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  console.error("Usage: node compare.mjs --run RUN_OUT --mockup index.html [--pw playwright-core dir] [--chrome exe] [--themes paper,ink] [--sizes wide,280] [--labels ...] [--file-context yes]");
  process.exit(2);
}
const require = createRequire(args.pw ? join(resolve(args.pw), "package.json") : import.meta.url);
const { chromium } = require(args.pw ? resolve(args.pw) : "playwright-core");

const WIDTHS = { wide: 520, "280": 280 };
const DIVIDER = 8;                  // DIP between the chat pane and the Activity pane in the native App
const SCALE = Number(args.scale ?? 1.5);
const openContext = async page => page.locator("#ask .ctx-toggle").click();
const addImage = async page => page.locator("[data-act=add-image]:visible").first().click();
const edit = async page => { await page.locator("#ask .own .choice").click(); await addImage(page); };
const review = async page => {
  await edit(page);
  await page.locator("[data-act=edit-save]:visible").first().click();
  await page.locator("#ask [data-act=continue]").click();
};
const preview = (keyboard) => async page => {
  await edit(page);
  const chip = page.locator(".chip-open:visible").first();
  if (keyboard) {
    await chip.focus();
    await page.keyboard.press("Enter");
  } else await chip.click();
  await page.locator("#preview[open] img").evaluate(image => image.decode());
};
const focus = async page => {
  await page.locator("#ask .ctx-toggle").focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
};
const STATES = {
  peek: {},
  "peek-hidden": { full: true, hidden: true },
  "context-focus": { after: focus },
  "context-focus-hidden": { full: true, hidden: true, after: focus },
  "context-window": { full: true, after: openContext },
  "context-window-hidden": { full: true, hidden: true, after: openContext },
  "context-window-keyboard": { full: true, after: async page => { await focus(page); await page.keyboard.press("Enter"); } },
  "context-window-keyboard-hidden": { full: true, hidden: true, after: async page => { await focus(page); await page.keyboard.press("Enter"); } },
  "context-end": { full: true, after: async page => {
    await openContext(page);
    await page.locator(".win-body").evaluate(el => { el.scrollTop = el.scrollHeight; });
  } },
  "editor-images": { full: true, after: edit },
  "editor-failed": { full: true, after: edit }, // no failure state in F: compare against its normal editor.
  error: { full: true, after: edit },
  "review-images": { after: review },
  "preview-pointer": { full: true, after: preview(false) },
  "preview-keyboard": { full: true, after: preview(true) },
};
const labels = (args.labels ?? Object.keys(STATES).join(",")).split(",");
const themes = (args.themes ?? "paper,ink").split(",");
const sizes = (args.sizes ?? "wide,280").split(",");
const compare = join(run, "compare");
mkdirSync(join(compare, "mockup"), { recursive: true });

// Read the original PNG dimensions. Compose at the App's scale without resizing either image.
const pngSize = file => { const head = readFileSync(file); return [head.readUInt32BE(16), head.readUInt32BE(20)]; };
// The native App uses Segoe UI and CaskaydiaCove Nerd Font from Windows. Give Linux Chromium the same files through a private
// fontconfig (font dirs: LPT2301_FONT_DIRS, colon separated; default the Windows and the user's font folders).
const fontDirs = (process.env.LPT2301_FONT_DIRS ?? "/mnt/c/Windows/Fonts").split(":").filter(existsSync);
const fontConf = join(compare, "fonts.conf");
writeFileSync(fontConf, `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig>
<include ignore_missing="yes">/etc/fonts/fonts.conf</include>${fontDirs.map(dir => `<dir>${dir}</dir>`).join("")}
<cachedir>/tmp/lpt2301-fontcache</cachedir></fontconfig>\n`);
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
    const notes = page.locator('[data-act=notes][aria-pressed="true"]');
    if (await notes.count()) await notes.click();
    if (args["file-context"] === "yes") {
      // Only fixture data changes; the accepted mockup's markup, rendering and styles stay untouched.
      await page.evaluate(({ caseName, hidden }) => {
        const firstLines = "There are 12 trays on the east bench.\nPrinting can’t start until you choose a quantity.\nUse the west bench if trays spill over.\n";
        const end = "[END-2301]";
        if (hidden) {
          window.MOCK.blocking.questions[0].context = { text: firstLines + end };
          return;
        }
        const trays = Array.from({ length: 320 }, (_, i) =>
          `    Tray ${String(i).padStart(5, "0")}\tEast bench | labels still to print | stock: matte\n`).join("");
        window.MOCK.blocking.questions[0].context = {
          file: `greenhouse/${caseName}-trays.txt`, text: firstLines + trays + end,
        };
      }, { caseName: name, hidden: state.hidden === true });
    }
    const fixture = join(run, "x11-fixture.png");
    if (label.startsWith("preview-") && existsSync(fixture)) {
      // Only the sample image changes. Both previews show the same PNG and title.
      await page.evaluate(src => {
        sampleImages[0] = src;
        window.MOCK.samples[0] = "Image 1";
      }, `data:image/png;base64,${readFileSync(fixture).toString("base64")}`);
    }
    await page.click(`[data-act=preset][data-value="${state.preset ?? 11}"]`);
    if (state.hidden) await page.selectOption("#width", "hidden");
    else await page.selectOption("#width", size === "280" ? "narrow" : "wide");
    // Force the Activity column to the native DIP width, whatever the mockup's own clamp says.
    if (!state.hidden) await page.addStyleTag({ content: `.workspace, .workspace[data-width] { grid-template-columns: minmax(0, 1fr) var(--split-control) ${width}px !important; }` });
    await page.evaluate(() => document.fonts.ready);
    // The F composer is a sibling of the workspace. A workspace-only crop hides the editor it claims to compare.
    const target = state.full ? "#product" : "#activity";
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
    await page.mouse.move(2, 2);
    await page.waitForTimeout(400);
    const box = await page.locator(target).boundingBox();
    const composer = state.after && await page.locator("#composer.answering").boundingBox({ timeout: 500 }).catch(() => null);
    if (composer && composer.y + composer.height > box.y + Math.min(paneHeight, box.height) + 1) {
      throw new Error(`${name} ${label}: the crop cuts off the F answer composer`);
    }
    const clip = state.full ? { x: box.x, y: box.y, width: Math.min(paneWidth, box.width), height: Math.min(paneHeight, box.height) }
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
    execFileSync("convert", [raw, "-background", theme === "ink" ? "#202020" : "white", "-gravity", "northwest", "-extent", `${nw}x${nh}`, crop]);
    const functional = ["editor-images", "editor-failed", "error", "review-images"].includes(label);
    const mockupTitle = functional ? "Accepted F | functional comparison" : "Accepted F | Mix";
    const band = (label, image) => [
      "(", "-size", `${nw}x38`, "xc:#282d31", "-font", "DejaVu-Sans", "-pointsize", "17", "-fill", "white",
      "-gravity", "west", "-annotate", "+14+0", label, image, "-append", ")",
    ];
    execFileSync("convert", [...band("Native | Slice C", nativeCrop), "-size", `12x${nh + 38}`, "xc:#888888",
      ...band(mockupTitle, crop), "+append", out]);
    summary.push({ case: name, label, native: nativeCrop, mockup: crop, sideBySide: out, size: [nw, nh], ask: metrics.ask });
    console.log(`${name} ${label}: ${out} (${nw}x${nh} each; mockup form ${JSON.stringify(metrics.ask)})`);
    await context.close();
  }
} finally {
  await browser.close();
}
writeFileSync(join(compare, "summary.json"), JSON.stringify(summary, null, 1));
