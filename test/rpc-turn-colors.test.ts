import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { rpcActivityBandSurface, rpcBubbleSurface, rpcReplySurface, rpcActionColor, rpcActionLayers, rpcCardSurface, rpcClockLayers, rpcDividerColor, rpcFoldChevronColor, rpcMarkdownCodeSurface, rpcPlatedActionColor, rpcReasoningColor, rpcRowSurface, rpcTurnColors } from "../herdr/mods/stereo-view/rpc-turn-colors.js";
import { defaults, loadPreferences, savePreferences } from "../src/preferences.ts";

const channels = (color: string) => color.slice(1).match(/../g)!.map(part => parseInt(part, 16));
const distance = (a: string, b: string) => Math.max(...channels(a).map((part, i) => Math.abs(part - channels(b)[i]!)));
const luminance = (color: string) => channels(color).reduce((sum, channel, i) => {
  const x = channel / 255;
  return sum + [0.2126, 0.7152, 0.0722][i]! * (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
}, 0);
const contrast = (a: string, b: string) => {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
};

describe("GUI secondary action colors", () => {
  test.each([
    { background: "#ffffff", foreground: "#1b1b1e", muted: "#69696b", rest: "#b4b4b8", hovered: "#6e6e70" },
    { background: "#111720", foreground: "#eeeeef", muted: "#96989c", rest: "#6e7177", hovered: "#c2c3c6" },
  ])("moves the glyph itself farther from $background on hover", ({ rest, hovered, ...theme }) => {
    const normal = rpcActionColor(theme);
    const hot = rpcActionColor(theme, true);
    expect(distance(normal, rest)).toBeLessThanOrEqual(3);
    expect(distance(hot, hovered)).toBeLessThanOrEqual(3);
    expect(distance(theme.background, hot)).toBeGreaterThan(distance(theme.background, normal));
  });
});

const themes = [
  { name: "Paper", background: "#ffffff", foreground: "#1b1b1e", card: "#f6f6f6", min: 1.05, max: 1.11 },
  { name: "Ink", background: "#111720", foreground: "#eeeeef", card: "#202630", min: 1.07, max: 1.16 },
];

describe("GUI chat bubble colors", () => {
  test("restores independent user and agent color settings and defaults missing choices to Auto", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "stereo-bubble-colors-"));
    const file = path.join(directory, "preferences.json");
    try {
      await writeFile(file, JSON.stringify({ side: "left", chatWidth: null }));
      expect(await loadPreferences(file)).toMatchObject({ userBubbleColor: "auto", agentBubbleColor: "auto" });
      const colors = { userBubbleColor: "#314159", agentBubbleColor: "#abcdef" };
      await savePreferences(file, { ...defaults, ...colors });
      expect(await loadPreferences(file)).toMatchObject(colors);
      await writeFile(file, JSON.stringify({ side: "left", chatWidth: null, userBubbleColor: "not-a-color" }));
      await expect(loadPreferences(file)).rejects.toThrow();
      await writeFile(file, JSON.stringify({ side: "left", chatWidth: null, agentBubbleColor: "#12345" }));
      await expect(loadPreferences(file)).rejects.toThrow();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  test.each(themes)("uses the theme accent for user bubbles and darkens assistant bubbles in $name", ({ background, foreground }) => {
    const accent = "#4385e8";
    const theme = { background, foreground, accent };
    expect(defaults.userBubbleColor).toBe("auto");
    expect(defaults.agentBubbleColor).toBe("auto");
    const user = rpcBubbleSurface(theme, 0, "user", defaults);
    const agent = rpcBubbleSurface(theme, 0, "assistant", defaults);
    expect(user).not.toBe(agent);
    for (const [index, channel] of channels(user).entries()) {
      const base = channels(background)[index]!;
      const target = channels(accent)[index]!;
      expect(channel).toBeGreaterThanOrEqual(Math.min(base, target));
      expect(channel).toBeLessThanOrEqual(Math.max(base, target));
    }
    expect(distance(user, accent)).toBeLessThan(distance(background, accent));
    expect(rpcBubbleSurface({ ...theme, accent: "#e84385" }, 0, "user", defaults)).not.toBe(user);
    expect(luminance(agent)).toBeLessThan(luminance(background));
    expect(contrast(agent, background)).toBeLessThan(1.1);
    expect(contrast(user, background)).toBeGreaterThan(contrast(agent, background));
    expect(rpcBubbleSurface({ ...theme, accent: "#e84385" }, 0, "assistant", defaults)).toBe(agent);
    const backgroundChannels = channels(background);
    const agentChannels = channels(agent);
    const scale = agentChannels[0]! / backgroundChannels[0]!;
    for (const [index, channel] of agentChannels.entries()) {
      expect(Math.abs(channel - backgroundChannels[index]! * scale)).toBeLessThanOrEqual(1.5);
    }
    for (let turn = 0; turn <= 16; turn++) {
      expect(rpcBubbleSurface(theme, turn, "user", defaults)).toBe(user);
      expect(rpcBubbleSurface(theme, turn, "assistant", defaults)).toBe(agent);
      expect(rpcBubbleSurface(theme, turn, "user", {})).toBe(user);
      expect(rpcBubbleSurface(theme, turn, "assistant", {})).toBe(agent);
    }
  });

  test("keeps Ink user bubbles accent-colored while assistant bubbles darken neutrally", () => {
    const theme = { background: "#111720", foreground: "#eeeeef", accent: "#6495ed" };
    for (let turn = 0; turn <= 16; turn++) {
      const user = channels(rpcBubbleSurface(theme, turn, "user", defaults));
      const agent = channels(rpcBubbleSurface(theme, turn, "assistant", defaults));
      const background = channels(theme.background);
      expect(user[2]! - user[0]!).toBeGreaterThanOrEqual(12);
      expect(user[2]! - agent[2]!).toBeGreaterThanOrEqual(12);
      expect(agent.every((channel, index) => channel <= background[index]!)).toBe(true);
    }
  });

  test.each(themes)("applies independent configured colors in $name", ({ background, foreground }) => {
    const theme = { background, foreground };
    const settings = { userBubbleColor: "#314159", agentBubbleColor: "#abcdef", turns: false };
    expect(rpcBubbleSurface(theme, 1, "user", settings)).toBe(settings.userBubbleColor);
    expect(rpcBubbleSurface(theme, 1, "assistant", settings)).toBe(settings.agentBubbleColor);
    expect(rpcBubbleSurface(theme, 1, "user", { ...settings, agentBubbleColor: "#125724" })).toBe(settings.userBubbleColor);
    expect(rpcBubbleSurface(theme, 1, "assistant", { ...settings, userBubbleColor: "#125724" })).toBe(settings.agentBubbleColor);
  });

  test.each(themes)("keeps configured colors unchanged across turns in $name", ({ background, foreground }) => {
    const theme = { background, foreground, accent: "#4385e8" };
    const settings = { userBubbleColor: "#b0b0b0", agentBubbleColor: "#314159" };
    for (let turn = 0; turn <= 16; turn++) {
      expect(rpcBubbleSurface(theme, turn, "user", settings)).toBe(settings.userBubbleColor);
      expect(rpcBubbleSurface(theme, turn, "assistant", settings)).toBe(settings.agentBubbleColor);
      expect(rpcBubbleSurface(theme, turn, "user", { ...settings, turns: false })).toBe(settings.userBubbleColor);
      expect(rpcBubbleSurface(theme, turn, "assistant", { ...settings, turns: false })).toBe(settings.agentBubbleColor);
    }
  });
});

describe("GUI hover hierarchy", () => {
  test.each(themes)("keeps a quiet $name reply without flattening its chip or action", ({ name, background, foreground }) => {
    const dark = name === "Ink";
    const theme = { background, foreground };
    for (let turn = 1; turn <= 16; turn++) {
      for (const turnBackground of [false, true]) {
        const parent = rpcTurnColors(turn, theme, { ...defaults, turnBackground }, true).fill!;
        const reply = rpcReplySurface(theme, parent);
        const ratio = contrast(parent, reply);
        expect(luminance(reply) > luminance(parent)).toBe(dark);
        expect(ratio).toBeGreaterThanOrEqual(dark ? 1.05 : 1.02);
        expect(ratio).toBeLessThanOrEqual(dark ? 1.10 : 1.05);
        expect(contrast(reply, rpcMarkdownCodeSurface(theme, reply))).toBeGreaterThanOrEqual(dark ? 1.07 : 1.03);
        const plate = rpcActionLayers(theme, reply).hot;
        expect(contrast(reply, plate)).toBeGreaterThanOrEqual(dark ? 1.18 : 1.10);
        expect(contrast(reply, plate)).toBeLessThanOrEqual(dark ? 1.22 : 1.12);
        expect(contrast(rpcMarkdownCodeSurface(theme, reply), plate)).toBeGreaterThanOrEqual(dark ? 1.04 : 1.035);
      }
    }
  });

  test.each(themes)("steps $name Activity bands from the surface they are on", ({ name, background, foreground, card }) => {
    const dark = name === "Ink";
    const theme = { background, foreground, raised: card };
    for (let turn = 1; turn <= 16; turn++) {
      for (const turnBackground of [false, true]) {
        const colors = rpcTurnColors(turn, theme, { ...defaults, turnBackground }, true);
        const turnFill = colors.fill!;
        const cardFill = rpcCardSurface(theme, card, colors.tint);
        const collapsed = rpcActivityBandSurface(theme, turnFill, false);
        expect(contrast(turnFill, collapsed)).toBeGreaterThanOrEqual(dark ? 1.15 : 1.08);
        expect(contrast(turnFill, collapsed)).toBeLessThanOrEqual(dark ? 1.25 : 1.12);
        expect(luminance(collapsed) > luminance(cardFill)).toBe(dark);
        expect(Number(contrast(cardFill, collapsed).toFixed(2))).toBeGreaterThanOrEqual(dark ? 1.15 : 1.07);
        expect(rpcActivityBandSurface(theme, cardFill, true)).toBe(rpcRowSurface(theme, cardFill));
      }
    }
  });
});

describe("GUI Markdown code surfaces", () => {
  test.each(themes)("keeps a raised step over replies and cards in $name", ({ name, background, foreground, card }) => {
    const dark = name === "Ink";
    const theme = { background, foreground, muted: dark ? "#96989c" : "#69696b" };
    for (let turn = 1; turn <= 16; turn++) {
      for (const turnBackground of [false, true]) {
        const preferences = { ...defaults, turnBackground };
        const rest = rpcTurnColors(turn, theme, preferences).fill ?? background;
        const hot = rpcTurnColors(turn, theme, preferences, true).fill ?? background;
        const cardRest = rpcCardSurface(theme, card, rest);
        const cardHot = rpcCardSurface(theme, card, hot);
        for (const parent of [rest, rpcRowSurface(theme, hot), cardRest, cardHot, rpcRowSurface(theme, cardHot)]) {
          const surface = rpcMarkdownCodeSurface(theme, parent);
          const ratio = contrast(parent, surface);
          expect(luminance(surface) > luminance(parent)).toBe(dark);
          expect(ratio).toBeGreaterThanOrEqual(dark ? 1.07 : 1.03);
          expect(ratio).toBeLessThanOrEqual(dark ? 1.20 : 1.10);
          expect(contrast(foreground, surface)).toBeGreaterThanOrEqual(4.5);
          expect(contrast(rpcReasoningColor(theme, surface), surface)).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});

describe("GUI plated action ink", () => {
  test("keeps Paper Go to and Copy legible on both actual plate colors", () => {
    const theme = { background: "#ffffff", foreground: "#1b1b1e", muted: "#69696b" };
    for (const row of ["#f4f1f4", "#f2f1f0", "#f6f6f6"]) {
      const plates = rpcActionLayers(theme, row);
      const hotInk = rpcPlatedActionColor(theme, plates.hot);
      const downInk = rpcPlatedActionColor(theme, plates.down, true);
      for (const [ink, plate] of [[hotInk, plates.hot], [downInk, plates.down]] as const) {
        expect(contrast(ink, plate)).toBeGreaterThanOrEqual(5.5);
        expect(contrast(ink, plate)).toBeLessThanOrEqual(7.5);
      }
      expect(luminance(downInk)).toBeLessThan(luminance(hotInk));
    }
  });

  test("keeps Ink action glyphs at their existing hover and pressed colors", () => {
    const theme = { background: "#111720", foreground: "#eeeeef", muted: "#96989c" };
    const plates = rpcActionLayers(theme, "#252a34");
    expect(rpcPlatedActionColor(theme, plates.hot)).toBe(rpcActionColor(theme, true));
    expect(rpcPlatedActionColor(theme, plates.down, true)).toBe(rpcActionColor(theme, true, true));
  });
});

describe("GUI turn colors", () => {
  test.each(themes)("composes all turn hues over the painted parents in $name", ({ background, foreground, card, min, max }) => {
    const theme = { background, foreground };
    const dark = background === "#111720";
    const ruleRatios = [];
    const ruleColors = new Set<string>();
    const separate = (parent: string, child: string) => {
      expect(contrast(parent, child)).toBeGreaterThanOrEqual(min);
      expect(contrast(parent, child)).toBeLessThanOrEqual(max);
      expect(luminance(child) > luminance(parent)).toBe(background === "#111720");
    };
    for (let turn = 1; turn <= 16; turn++) {
      const noLayers = rpcTurnColors(turn, theme, { ...defaults, turnBackground: false }, false);
      ruleRatios.push(contrast(background, noLayers.rule!));
      ruleColors.add(noLayers.rule!);
      for (const turnBackground of [false, true]) {
        const preferences = { ...defaults, turnBackground };
        const normal = rpcTurnColors(turn, theme, preferences);
        const hover = rpcTurnColors(turn, theme, preferences, true);
        if (turnBackground) separate(background, normal.tint!);
        else expect(normal.fill).toBeUndefined();
        const turnHover = contrast(normal.fill ?? background, hover.fill!);
        expect(turnHover).toBeGreaterThanOrEqual(dark ? 1.07 : 1.03);
        expect(turnHover).toBeLessThanOrEqual(dark ? 1.09 : 1.045);
        expect(hover.tint).toBe(normal.tint);
        expect(hover.rule).toBe(noLayers.rule);
        expect(contrast(background, hover.rule!)).toBeGreaterThanOrEqual(dark ? 1.30 : 1.20);
        expect(contrast(background, hover.rule!)).toBeLessThanOrEqual(dark ? 1.50 : 1.30);
        expect(distance(background, hover.stripe!)).toBeGreaterThan(distance(background, normal.stripe!));
        for (const block of [normal, hover]) {
          const base = block.fill ?? background;
          for (const expanded of [false, true]) {
            const panel = expanded ? rpcCardSurface(theme, card, base) : base;
            if (expanded) separate(base, panel);
            for (const hovered of [false, true]) {
              const row = hovered ? rpcRowSurface(theme, panel) : panel;
              if (hovered) {
                expect(contrast(panel, row)).toBeGreaterThanOrEqual(dark ? 1.15 : 1.08);
                expect(contrast(panel, row)).toBeLessThanOrEqual(dark ? 1.20 : 1.10);
              }
              const bubble = rpcCardSurface(theme, card, row);
              separate(row, bubble);
              for (const parent of [row, bubble]) {
                expect(rpcClockLayers(theme, block, parent, hovered)).toEqual(rpcClockLayers(theme, {}, background));
                const action = rpcActionLayers(theme, parent);
                expect(contrast(parent, action.hot)).toBeGreaterThanOrEqual(dark ? 1.14 : 1.10);
                expect(contrast(action.hot, action.down)).toBeGreaterThanOrEqual(dark ? 1.115 : 1.13);
                expect(contrast(parent, action.down)).toBeGreaterThanOrEqual(dark ? 1.35 : 1.25);
                expect(contrast(parent, action.down)).toBeLessThanOrEqual(dark ? 1.50 : 1.29);
              }
            }
          }
        }
      }
    }
    expect(Math.max(...ruleRatios) - Math.min(...ruleRatios)).toBeLessThanOrEqual(0.015);
    expect(ruleColors.size).toBe(16);
  });

  test.each(themes)("keeps the $name clock palette neutral regardless of turn and clock settings", ({ background, foreground }) => {
    const theme = { background, foreground };
    const neutral = rpcClockLayers(theme, {});
    expect(contrast(neutral.rest!, neutral.hot!)).toBeGreaterThan(1);
    expect(contrast(neutral.hot!, neutral.down!)).toBeGreaterThan(1);
    for (const turn of [1, 2, 6]) {
      for (const turnClock of [false, true]) {
        for (const turnClockMix of [1, 10, 100]) {
          const colors = rpcTurnColors(turn, theme, { ...defaults, turnClock, turnClockMix });
          expect(rpcClockLayers(theme, colors)).toEqual(neutral);
        }
      }
    }
  });

  test.each(themes)("gives the $name Shadow core one quiet contrast step", ({ background }) => {
    const dark = background === "#111720";
    const theme = { background, muted: dark ? "#96989c" : "#69696b" };
    const rest = rpcDividerColor(theme, "shadow", false);
    const hover = rpcDividerColor(theme, "shadow", true);
    expect(contrast(background, rest)).toBeCloseTo(dark ? 1.32 : 1.25, 2);
    expect(contrast(background, hover)).toBeGreaterThan(contrast(background, rest));
  });

  test.each(themes)("keeps the $name fold chevron quiet until its row is hovered", ({ background, foreground }) => {
    const dark = background === "#111720";
    const theme = { background, foreground, muted: dark ? "#96989c" : "#69696b" };
    const block = rpcTurnColors(3, theme, { ...defaults, turnBackground: false }, true).fill!;
    const row = rpcRowSurface(theme, block);
    expect(rpcFoldChevronColor(theme, row)).toBe(rpcActionColor(theme));
    const hot = rpcFoldChevronColor(theme, row, true);
    expect(contrast(row, hot)).toBeGreaterThanOrEqual(dark ? 7 : 5.5);
    expect(contrast(row, hot)).toBeLessThanOrEqual(dark ? 10 : 7.5);
    expect(contrast(row, rpcFoldChevronColor(theme, row, true, true))).toBeGreaterThan(contrast(row, hot));
  });

  test.each(themes)("keeps reasoning readable and secondary in $name", ({ background, foreground, card }) => {
    const theme = { background, foreground, muted: background === "#ffffff" ? "#69696b" : "#96989c" };
    const block = rpcTurnColors(3, theme, { ...defaults, turnBackground: true }, true).fill!;
    for (const base of [background, block, rpcRowSurface(theme, rpcCardSurface(theme, card, block))]) {
      const color = rpcReasoningColor(theme, base);
      expect(contrast(base, color)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(base, color)).toBeLessThan(4.75);
      expect(contrast(base, color)).toBeLessThan(contrast(base, foreground));
    }
  });

  test("honors turn hue and preserves the Ink block's warm cast", () => {
    const background = "#111720";
    const theme = { background };
    const preferences = { ...defaults, turnBackground: false };
    const colors = rpcTurnColors(6, theme, preferences, true);
    const delta = channels(colors.fill!).map((color, i) => color - channels(background)[i]!);
    expect(delta[0]).toBeGreaterThan(delta[2]!);
    expect(rpcClockLayers(theme, rpcTurnColors(1, theme, preferences)).rest)
      .toBe(rpcClockLayers(theme, rpcTurnColors(2, theme, preferences)).rest);
  });

  test("layer strengths keep their effect but cannot turn GUI blocks into solid fills", () => {
    const theme = { background: "#ffffff" };
    const preferences = { ...defaults, turnBackground: true, turnHoverColor: "#168951" };
    const normal = rpcTurnColors(1, theme, preferences, true);
    const strong = rpcTurnColors(1, theme, { ...preferences, turnHoverMix: 100 }, true);
    expect(distance(theme.background, strong.fill!)).toBeGreaterThan(distance(theme.background, normal.fill!));
    expect(contrast(theme.background, strong.fill!)).toBeLessThan(1.30);
    expect(strong.fill).not.toBe(rpcTurnColors(1, theme, { ...preferences, turnHoverMix: 100, turnHoverColor: "turn" }, true).fill);
  });

  test("disabled settings draw no corresponding marks without disabling the other layers", () => {
    const theme = { background: "#ffffff" };
    expect(rpcTurnColors(0, theme, defaults, true)).toEqual({});
    expect(rpcTurnColors(1, theme, { ...defaults, turns: false }, true)).toEqual({});
    const preferences = { ...defaults, turnClock: false, turnStripe: "off" as const,
      turnSeparator: false, turnHover: false, turnBackground: true };
    const colors = rpcTurnColors(1, theme, preferences, true);
    expect(colors).toEqual({ tint: colors.fill, fill: rpcTurnColors(1, theme, preferences).fill });
    expect(rpcClockLayers(theme, colors, colors.fill)).toEqual(rpcClockLayers(theme, {}, colors.fill));
  });
});
