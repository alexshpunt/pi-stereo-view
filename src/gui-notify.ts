/**
 * Streams wake on any change of the transcript; Pi calls `notifyGuiChange` where it invalidates the GUI.
 * This module stays free of imports so that the terminal layout never loads the GUI bridge to call it.
 */
export const listeners = new Set<() => void>();
export function notifyGuiChange(): void { for (const listener of listeners) listener(); }
