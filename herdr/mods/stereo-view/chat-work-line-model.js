const SECOND = 1000;
const MINUTE = 60;
const HOUR = 60 * MINUTE;
const ANIMATION_PERIOD = 1400;
const HOVER_PERIOD = 1000;
const DOT_DELAY = 200;
const FRAME_INTERVAL = 200;

/** Format a duration in milliseconds, preserving the width of all subordinate units. */
export function formatWorkDuration(milliseconds) {
  const seconds = Math.floor(Math.max(0, milliseconds) / SECOND);
  const pad = value => String(value).padStart(2, "0");
  if (seconds < MINUTE) return `${seconds}s`;
  if (seconds < HOUR) return `${Math.floor(seconds / MINUTE)}m ${pad(seconds % MINUTE)}s`;
  return `${Math.floor(seconds / HOUR)}h ${pad(Math.floor(seconds / MINUTE) % MINUTE)}m ${pad(seconds % MINUTE)}s`;
}

/** Each digit has its own cell; unit letters and spaces keep their natural width. */
export function workDurationCells(milliseconds) {
  return [...formatWorkDuration(milliseconds)].map(text => ({ text, digit: /\d/.test(text) }));
}

/** Discrete samples of the mockup's staggered fade and hover hop. */
export function workDotFrame(milliseconds, hovered) {
  const period = hovered ? HOVER_PERIOD : ANIMATION_PERIOD;
  const peak = hovered ? 0.30 : 0.35;
  const end = hovered ? 0.60 : 0.70;
  const low = hovered ? 0.4 : 0.25;
  return [0, 1, 2].map(index => {
    const phase = ((milliseconds - index * DOT_DELAY) % period + period) % period / period;
    const progress = phase < peak ? phase / peak : phase < end ? (end - phase) / (end - peak) : 0;
    const eased = (1 - Math.cos(Math.PI * progress)) / 2;
    return { opacity: low + (1 - low) * eased, lift: hovered ? 3 * eased : 0 };
  });
}

/**
 * One shared animation clock for visible live work lines. The owner calls setActive
 * when viewport/window visibility changes, and dispose when the view is destroyed.
 * `after` returns a cancellable host task; no timer remains when inactive.
 */
export class WorkLineClock {
  constructor({ after, wake, now = Date.now }) {
    this.after = after;
    this.wake = wake;
    this.now = now;
    this.active = false;
    this.task = undefined;
  }

  setActive(active) {
    if (active === this.active) return;
    this.active = active;
    if (!active) {
      this.task?.cancel();
      this.task = undefined;
      return;
    }
    this.wake();
    this.schedule();
  }

  schedule() {
    this.task = this.after(FRAME_INTERVAL, () => {
      this.task = undefined;
      if (!this.active) return;
      this.wake();
      this.schedule();
    });
  }

  frame() { return this.now(); }
  dispose() { this.setActive(false); }
}
