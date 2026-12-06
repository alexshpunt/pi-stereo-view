import { cellWidth, stringWidth } from "../wrap.js";

function shortenHost(host, cells) {
  if (stringWidth(host) <= cells) return host;
  if (cells < 1) return "";
  let prefix = "", used = 1;
  for (const char of host) {
    used += cellWidth(char.codePointAt(0));
    if (used > cells) break;
    prefix += char;
  }
  return prefix + "…";
}

export function fitWorkingDirectory(path, host, cells) {
  if (cells < 1) return "";
  const withHost = (name, value) => name ? name + " " + value : value;
  const fits = value => stringWidth(value) <= cells;
  if (fits(withHost(host, path))) return withHost(host, path);

  // Try whole suffixes, longest first, and ignore trailing separators when
  // finding the final segment. Keep the original separator style in view.
  const last = path.replace(/[\\/]+$/, "").length;
  const suffixes = [path, ...[...path.matchAll(/[\\/]+/g)]
    .filter(match => match.index + match[0].length < last)
    .map(match => "…" + path.slice(match.index + match[0].length - 1))];
  const fullHost = suffixes.find(suffix => fits(withHost(host, suffix)));
  if (fullHost !== undefined) return withHost(host, fullHost);

  // Shorten the host before giving up the complete final path segment.
  const shortest = suffixes.reduce((a, b) => stringWidth(a) <= stringWidth(b) ? a : b);
  if (fits(shortest)) {
    const name = shortenHost(host, cells - stringWidth(shortest) - 1);
    const room = cells - (name ? stringWidth(name) + 1 : 0);
    return withHost(name, suffixes.find(suffix => stringWidth(suffix) <= room));
  }
  // With no room for even the final segment, ellipsize at the boundary.
  return withHost(shortenHost(host, cells - 2), "…");
}
