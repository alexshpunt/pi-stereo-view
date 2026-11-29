// Frame counters are input-routing tokens, not visible pixels. Keep them fresh without repainting an unchanged view.
export function surfaceSignature(value) {
  return value ? JSON.stringify([value.active, value.focused, value.piWindow, value.width, value.lines]) : "null";
}
export function overlaysSignature(value) {
  return value ? JSON.stringify([value.columns, value.rows, value.overlays.map(({ frame, mouseFrame, ...layer }) => layer)]) : "null";
}
