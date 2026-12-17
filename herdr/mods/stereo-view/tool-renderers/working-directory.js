import { stringWidth } from "../wrap.js";

export function fitWorkingDirectory(path, host, cells) {
  if (cells < 1) return "";
  const withHost = value => host ? host + " " + value : value;
  const fits = value => stringWidth(value) <= cells;
  if (fits(withHost(path))) return withHost(path);

  // Try whole suffixes, longest first, and ignore trailing separators when
  // finding the final segment. Keep the original separator style in view.
  const last = path.replace(/[\\/]+$/, "").length;
  const suffixes = [path, ...[...path.matchAll(/[\\/]+/g)]
    .filter(match => match.index + match[0].length < last)
    .map(match => "…" + path.slice(match.index + match[0].length - 1))];
  const fullHost = suffixes.find(suffix => fits(withHost(suffix)));
  if (fullHost !== undefined) return withHost(fullHost);

  // Drop the host rather than introducing a second ellipsis.
  if (fits(path)) return path;
  const tail = suffixes.at(-1);
  return fits(tail) ? tail : "…";
}
