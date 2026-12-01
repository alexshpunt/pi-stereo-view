// The static renderers run outside Pi's event loop. Their only input is a
// bounded JSON request on stdin; the only output is a checked SVG on stdout.
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";

const MAX_SVG_BYTES = 512 * 1024;
const MAX_NODES = 8000;
const MAX_RENDERED_SIDE = 8192;
const SVG_NS = "http://www.w3.org/2000/svg";
const MERMAID_HEADER = /^(?:graph|flowchart|stateDiagram(?:-v2)?|sequenceDiagram|classDiagram|erDiagram|xychart(?:-beta)?)\b/i;
const SVG_ELEMENTS = new Set("svg defs g marker polygon polyline line path rect circle ellipse text tspan title desc clipPath linearGradient radialGradient stop".split(" "));
const SVG_ATTRS = new Set(("xmlns viewBox preserveAspectRatio width height id x y x1 y1 x2 y2 cx cy r rx ry fx fy fr dx dy points d transform " +
  "fill fill-opacity fill-rule stroke stroke-opacity stroke-width stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset opacity " +
  "text-anchor font-family font-style font-weight font-size dominant-baseline alignment-baseline letter-spacing direction unicode-bidi " +
  "marker-start marker-mid marker-end markerWidth markerHeight markerUnits refX refY orient clip-path clip-rule clipPathUnits " +
  "gradientUnits gradientTransform spreadMethod offset stop-color stop-opacity shape-rendering vector-effect display visibility").split(" "));
const URL_ATTRS = new Set(["fill", "stroke", "marker-start", "marker-mid", "marker-end", "clip-path"]);
const RESOURCE_FIELDS = new Set(["url", "href", "src"]);
const EXPRESSION_FIELDS = new Set(["calculate", "expr", "labelExpr", "test", "init", "update", "signal", "param", "params"]);
const OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

class Unsupported extends Error {}

function containsFilterExpression(filter) {
  if (typeof filter === "string") return true;
  if (!filter || typeof filter !== "object") return false;
  return ["and", "or", "not"].some(key => {
    const child = filter[key];
    return Array.isArray(child) ? child.some(containsFilterExpression) : containsFilterExpression(child);
  });
}

/** The reply is data: no resource references, user-authored expressions or active chart features. */
function assertInline(value, data = false, depth = 0, budget = { left: 12000 }, parent = "") {
  if (--budget.left < 0 || depth > 30) throw new Unsupported("The chart is too complex");
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const child of value) assertInline(child, data, depth + 1, budget, parent);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (OBJECT_KEYS.has(key)) throw new Unsupported("The chart contains an unsupported field");
    if (!data) {
      if (RESOURCE_FIELDS.has(key) || (key === "mark" && (child === "image" || child?.type === "image"))) {
        throw new Unsupported("Charts must use inline data, without links or image marks");
      }
      if (EXPRESSION_FIELDS.has(key) || (key === "filter" && containsFilterExpression(child))) {
        throw new Unsupported("This chart uses an expression or interactive option that is not supported");
      }
      if (key === "format" && child && typeof child === "object" && ![undefined, "json", "csv", "tsv", "dsv", "topojson"].includes(child.type)) {
        throw new Unsupported("This chart data format is not supported");
      }
    }
    // Data row keys like "url" remain ordinary labels. Only the data-bearing
    // fields recognized by Vega-Lite stop being interpreted as chart options.
    const literalRows = (key === "values" && parent === "data") || (key === "datasets" && depth === 0);
    assertInline(child, data || literalRows, depth + 1, budget, key);
  }
}

function mixColors(background, foreground, percentage) {
  const channels = [1, 3, 5].map(offset => {
    const bg = parseInt(background.slice(offset, offset + 2), 16);
    const fg = parseInt(foreground.slice(offset, offset + 2), 16);
    return Math.round(bg + (fg - bg) * percentage / 100).toString(16).padStart(2, "0");
  });
  return `#${channels.join("")}`;
}

// GPUI's SVG decoder does not resolve CSS custom properties or color-mix.
function inlineMermaidColors(svg, background, foreground) {
  const mix = percentage => mixColors(background, foreground, percentage);
  const colors = {
    bg: background, fg: foreground, _text: foreground,
    "_text-sec": mix(60), "_text-muted": mix(40), "_text-faint": mix(25),
    _line: mix(50), _arrow: mix(85), "_node-fill": mix(3), "_node-stroke": mix(20),
    "_group-fill": background, "_group-hdr": mix(5), "_inner-stroke": mix(12), "_key-badge": mix(10),
  };
  return svg.replace(/<style>[\s\S]*?<\/style>/g, "")
    .replace(/ style="--bg:[^"]*"/, ' font-family="Arial, sans-serif"')
    .replace(/var\(--([\w-]+)\)/g, (_, name) => {
      if (!Object.hasOwn(colors, name)) throw new Unsupported("This Mermaid styling is not supported");
      return colors[name];
    });
}

const MERMAID_PADDING = 8;
const elementChildren = node => Array.from(node.childNodes).filter(child => child.nodeType === 1);

// The flowchart layout leaves a blank lane below simple rectangular nodes,
// even with labels. Trim against the actual boxes and edges. For curves,
// clusters, edge labels or other shapes use the renderer's original bounds.
function tightenFlowchart(root, viewBox) {
  let top = Infinity, bottom = -Infinity, boxes = 0;
  const include = (low, high = low) => { top = Math.min(top, low); bottom = Math.max(bottom, high); };
  for (const child of elementChildren(root)) {
    if (child.tagName === "defs") continue;
    if (child.hasAttribute("transform")) return viewBox;
    if (child.tagName === "polyline") {
      const points = child.getAttribute("points").trim().split(/[\s,]+/).map(Number);
      if (points.length < 4 || points.length % 2 !== 0 || !points.every(Number.isFinite)) return viewBox;
      for (let i = 1; i < points.length; i += 2) include(points[i]);
      continue;
    }
    const group = elementChildren(child);
    if (child.tagName !== "g" || group.length !== 2 || group[0].tagName !== "rect" || group[1].tagName !== "text" ||
        group.some(element => element.hasAttribute("transform")) || elementChildren(group[1]).length) return viewBox;
    const rect = group[0], label = group[1];
    const y = Number(rect.getAttribute("y")), height = Number(rect.getAttribute("height"));
    const baseline = Number(label.getAttribute("y")) + Number(label.getAttribute("dy") || "0");
    const font = Number(label.getAttribute("font-size"));
    if (![y, height, baseline, font].every(Number.isFinite) || font <= 0 || height <= 0 ||
        baseline - font < y || baseline + font / 3 > y + height) return viewBox;
    include(y, y + height);
    boxes++;
  }
  if (!boxes || !Number.isFinite(top) || !Number.isFinite(bottom)) return viewBox;
  const [x, originalTop, width, originalHeight] = viewBox;
  const croppedTop = Math.max(originalTop, Math.floor(top - MERMAID_PADDING));
  const croppedBottom = Math.min(originalTop + originalHeight, Math.ceil(bottom + MERMAID_PADDING));
  const height = croppedBottom - croppedTop;
  if (height < 1 || height >= originalHeight) return viewBox;
  const result = [x, croppedTop, width, height];
  root.setAttribute("viewBox", result.join(" "));
  root.setAttribute("height", String(height));
  return result;
}

/** Return a standalone set of drawing primitives, never a document with actions or resources. */
export function inertSvg(svg, { flowchart = false } = {}) {
  if (Buffer.byteLength(svg) > MAX_SVG_BYTES) throw new Unsupported("The diagram is too large to display");
  if (!svg.startsWith("<svg ") || /<!|<\?/.test(svg)) throw new Unsupported("The renderer did not return a static diagram");
  const parser = new DOMParser({ onError: (level, message) => { throw new Error(`${level}: ${message}`); } });
  const doc = parser.parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  if (root.tagName !== "svg" || root.namespaceURI !== SVG_NS) throw new Unsupported("The renderer did not return a static diagram");
  const viewBox = root.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number) ?? [];
  if (viewBox.length !== 4 || !viewBox.every(Number.isFinite) || viewBox[2] < 1 || viewBox[3] < 1 ||
      viewBox.some(number => Math.abs(number) > MAX_RENDERED_SIDE)) throw new Unsupported("The diagram dimensions are not supported");

  const elements = root.getElementsByTagName("*");
  if (elements.length > MAX_NODES) throw new Unsupported("The diagram is too large to display");
  for (const node of [root, ...Array.from(elements)]) {
    if (!SVG_ELEMENTS.has(node.tagName) || node.namespaceURI !== SVG_NS) {
      throw new Unsupported("The diagram contains unsupported drawing elements");
    }
    for (const attribute of Array.from(node.attributes)) {
      const { name, value } = attribute;
      if (name === "xmlns" && value === SVG_NS) continue;
      if (!SVG_ATTRS.has(name) || attribute.namespaceURI ||
          ((URL_ATTRS.has(name) && /[\\()]/.test(value)) &&
            !/^(?:url\(#[\w.-]+\)|(?:rgb|rgba|hsl|hsla)\([\d.,%+\s-]+\))$/i.test(value))) {
        node.removeAttributeNode(attribute);
      }
    }
  }
  const [, , width, height] = flowchart ? tightenFlowchart(root, viewBox) : viewBox;
  const safe = new XMLSerializer().serializeToString(root);
  if (Buffer.byteLength(safe) > MAX_SVG_BYTES) throw new Unsupported("The diagram is too large to display");
  return { svg: safe, width, height };
}

export async function renderDiagram({ kind, text, width, height, background, foreground, muted, border, accent, category }) {
  if (kind === "mermaid") {
    const source = text.replace(/^(?:[\t ]*%%[^\n]*\n|[\t ]*\n)*/, "");
    if (!MERMAID_HEADER.test(source.trimStart())) throw new Unsupported("This Mermaid diagram type is not supported");
    const { renderMermaidSVG } = await import("beautiful-mermaid");
    const svg = renderMermaidSVG(source, { bg: background, fg: foreground, padding: MERMAID_PADDING, transparent: true, font: "Arial", interactive: false });
    return inertSvg(inlineMermaidColors(svg, background, foreground), { flowchart: /^(?:graph|flowchart)\b/i.test(source.trimStart()) });
  }
  const spec = JSON.parse(text);
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Unsupported("Vega-Lite needs a chart object");
  assertInline(spec);
  const [vega, vegaLite, { expressionInterpreter }] = await Promise.all([
    import("vega"), import("vega-lite"), import("vega-interpreter"),
  ]);
  const sized = { ...spec, width, height, autosize: { type: "fit", contains: "padding" } };
  const compiled = vegaLite.compile(sized, { config: {
    background: "transparent", font: "Arial", view: { stroke: null },
    mark: { color: accent },
    range: { category, ordinal: category, ramp: [mixColors(background, accent, 20), accent], heatmap: [mixColors(background, accent, 20), accent] },
    axis: { labelColor: foreground, titleColor: foreground, labelFontSize: 13, titleFontSize: 13,
      titleFontWeight: "bold", domainColor: border, tickColor: border, gridColor: mixColors(background, border, 40) },
    legend: { labelColor: muted, titleColor: foreground }, title: { color: foreground },
  } }).spec;
  const reject = async () => { throw new Unsupported("Charts must use inline data, without links or image marks"); };
  const loader = { load: reject, sanitize: reject };
  const view = new vega.View(vega.parse(compiled, null, { ast: true }), { renderer: "none", loader, expr: expressionInterpreter });
  try { await view.runAsync(); return inertSvg(await view.toSVG()); } finally { view.finalize(); }
}

async function main() {
  try {
    process.stdin.setEncoding("utf8");
    let input = "";
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 300_000) throw new Unsupported("The diagram source is too large");
    }
    const request = JSON.parse(input);
    if (!request || !["mermaid", "vega-lite"].includes(request.kind) ||
        typeof request.text !== "string" || request.text.length > 48_000 ||
        ![request.width, request.height].every(side => Number.isSafeInteger(side) && side > 0 && side <= 1600) ||
        !Array.isArray(request.category) || !request.category.length || request.category.length > 7 ||
        ![request.background, request.foreground, request.muted, request.border, request.accent, ...request.category]
          .every(color => typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color))) {
      throw new Unsupported("The diagram input is not supported");
    }
    process.stdout.write(JSON.stringify(await renderDiagram(request)));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error instanceof Unsupported ? error.message : "Could not render this diagram" }));
  }
}

if (import.meta.main) await main();
