import { expect, test } from "vitest";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { messageChrome } from "../herdr/mods/stereo-view/message-chrome.js";
import { stringWidth, wrapRows } from "../herdr/mods/stereo-view/wrap.js";

test("message metadata fits identically in the terminal and the GUI at different widths", () => {
  const input = { width: 40, label: "12:34:56", showTime: true, annotation: "↑42 ↓91 R1024 W256 $0.10", inline: true,
    copy: true, goTo: true, icons: true, hasBody: true, standalone: false };
  for (const width of [8, 12, 20, 40, 80]) {
    const state = { ...input, width };
    expect(messageChrome(state, stringWidth, wrapRows)).toEqual(messageChrome(state, visibleWidth, wrapTextWithAnsi));
  }
});
