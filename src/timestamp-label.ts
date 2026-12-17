export const validTime = (value: unknown): number | undefined => {
  const time = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) && Number.isFinite(new Date(time).getTime()) ? time : undefined;
};

/** Format a reliable source in the process's local zone; never substitute now. */
export function timestampLabel(value: unknown): string {
  const time = validTime(value);
  if (time === undefined) return "";
  // Every visible block asks for its clock on every frame.
  let label = labels.get(time);
  if (label !== undefined) return label;
  const date = new Date(time);
  label = [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map(part => String(part).padStart(2, "0")).join(":");
  if (labels.size >= 8192) labels.clear();
  labels.set(time, label);
  return label;
}
const labels = new Map<number, string>();
