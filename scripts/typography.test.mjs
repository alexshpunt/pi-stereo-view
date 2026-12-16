import assert from 'node:assert/strict';
import test from 'node:test';
import { baselineOf, checkTypography, compareTypography } from './lint-typography.mjs';
import { isModSource, scanTypography } from './typography-scan.mjs';

const file = 'mods/fixture/render.js';
const scan = (source, filename = file) => scanTypography(new Map([[filename, source]]));
const summarize = source => scan(source).map(({ rule, evidence }) => [rule, evidence]);

test('mod typography uses shared settings and tokens', () => {
  assert.deepEqual(checkTypography(), []);
});

test('flags color literals outside theme definitions, including CSS and templates', () => {
  const findings = scan('div().bg("#abc").text_color("#12345678"); const css = `color: rgb(1, 2, 3); background: hsla(0 0% 0% / .5)`;');
  assert.deepEqual(findings.map(({ rule, evidence }) => [rule, evidence]), [
    ['color-literal', '#abc'], ['color-literal', '#12345678'],
    ['color-literal', 'rgb(1, 2, 3)'], ['color-literal', 'hsla(0 0% 0% / .5)'],
  ]);
  assert.deepEqual(scan('const x = "#abc";', 'mods/fixture/theme.js'), []);
  assert.deepEqual(scan('/* #abc */ .x { color: hsl(10 20% 30%); }', 'mods/fixture/view.css').map(v => v.evidence), ['hsl(10 20% 30%)']);
  assert.equal(isModSource('mods/ui/__tests__/view.js'), false);
  assert.equal(isModSource('mods/ui/view.test.js'), false);
  assert.equal(isModSource('mods/ui/fixtures/view.js'), false);
});

test('detects numeric color constructors but permits colors derived from theme values', () => {
  assert.deepEqual(scan('rgb(1, 2, 3); rgba(1, 2, 3, 0.5); hsl(20, 30, 40); hsla(20, 30, 40, 1); rgb(theme.foreground);')
    .map(v => v.rule), ['color-literal', 'color-literal', 'color-literal', 'color-literal']);
});

test('color baseline rejects additions, duplicates and stale entries', () => {
  const prior = baselineOf(scan('div().bg("#abc");'));
  const current = scan('div().bg("#abc"); div().bg("#abc");');
  assert.match(compareTypography(current, prior, prior).join('\n'), /\[color-literal\]/);
  assert.match(compareTypography(current, baselineOf(current), prior).join('\n'), /Baseline grew/);
  assert.match(compareTypography([], prior, prior).join('\n'), /Stale baseline entry/);
});

test('flags literal families, unit sizes, weights, and heights in typography APIs', () => {
  assert.deepEqual(summarize(`
    div().font_family("Segoe UI, sans-serif").text_size("0.875rem").line_height(1.3);
    div()["text_size"](\`12px\`).font_weight(600).font_bold().text_sm();
    Editor({ font_size: "9pt", fontFamily: 'JetBrains Mono' });
    div().text_size(14).line_height(uiSize(20));
    window.font_metrics("Arial");
    markdown().static_code("panel", 13).inline_code_style(color, 0.3, foreground, 11);
  `), [
    ['font-family', '"Segoe UI, sans-serif"'], ['font-size', '"0.875rem"'], ['line-height', '1.3'],
    ['font-size', '`12px`'], ['font-weight', '600'], ['font-weight', ''], ['font-size', ''],
    ['font-size', '"9pt"'], ['font-family', "'JetBrains Mono'"],
    ['font-size', '14'], ['line-height', '20'], ['font-family', '"Arial"'],
    ['font-size', '13'], ['font-size', '11'],
  ]);
});

test('recognizes const aliases, unit wrappers, inline branches and settings fallbacks', () => {
  assert.deepEqual(summarize(`
    const size = 14;
    const alias = size;
    const LINE_HEIGHT = 1.4;
    div().text_size(big ? pt(alias) : uiText.body).font_weight(typography.weight ?? 700);
    div().text_size(uiText.body * 0.875);
    const scale = (settings()["ui_font_size_pt"] || 9.75) / settings().reference_size_pt;
  `), [
    ['line-height', '1.4'], ['font-size', '14'], ['font-weight', '700'], ['font-size', '0.875'], ['font-size', '9.75'],
  ]);
  assert.deepEqual(scan('div().text_size((11 as number));', 'mods/fixture/render.ts').map(v => v.rule), ['font-size']);
});

test('allows inherited typography, tokens, and non-typographic numbers and text', () => {
  assert.deepEqual(scan(`
    // div().font_family("Arial")
    import { fontFamily } from "./theme.js";
    const size = 24;
    const role = uiText.body;
    function render(size = role) {
      return div().w(14).gap(uiSize(4)).font_family(fontFamily).text_size(size)
        .line_height(uiSize(typography.lineHeight)).font_weight(typography.weight)
        .line_height(typography.lineHeightDip + 'px')
        .child(icon("close").size(14)).child('Try "13px" or .font_bold()')
        .child(Editor({ font_size: settings().mono_font_size, width: 48, value: 'Arial' }));
    }
    const label = { text: "0.875rem", width: "9pt", iconSize: 13 };
    const scaled = settings().ui_font_size ?? typography.size;
    window.line_height();
    markdown().static_code("panel").inline_code_style(color, 0.2);
  `), []);
  assert.equal(isModSource('mods/ui/main.mjs'), true);
  assert.equal(isModSource('mods/ui/view.tsx'), true);
  assert.equal(isModSource('mods/ui/gpui-kit.d.ts'), false);
  assert.equal(isModSource('mods/ui/mod.json'), false);
});

test('baseline survives line shifts and fixes next to an existing exception', () => {
  const prior = baselineOf(scan('function render() { return div().font_bold().text_size(12); }'));
  const current = scan('\n\nfunction render() { return div().font_bold().text_size(uiText.body); }');
  assert.match(compareTypography(current, prior, prior).join('\n'), /Stale baseline entry.*\[font-size\]/);
  assert.deepEqual(compareTypography(current, baselineOf(current), prior), []);
});

test('new literals fail with a location and guidance, including duplicate sites', () => {
  const prior = baselineOf(scan('div().text_size(12);'));
  const current = scan('div().text_size(12);\ndiv().text_size(12);');
  const errors = compareTypography(current, prior, prior);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^mods\/fixture\/render\.js:2:7 \[font-size\] Use the shared typography role size/);
  const expanded = baselineOf(current);
  assert.match(compareTypography(current, expanded, prior).join('\n'), /^Baseline grew since the target branch/);
});

test('a different value behind an existing const reference is new debt', () => {
  const prior = baselineOf(scan('const size = 12; div().text_size(size);'));
  const current = scan('const size = 14; div().text_size(size);');
  const errors = compareTypography(current, prior, prior);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /\[font-size\] Use the shared typography role size/);
  assert.match(errors[1], /^Stale baseline entry/);
});

test('detects local arithmetic at typography APIs without linting layout math', () => {
  assert.deepEqual(summarize('const scale = 0.62; div().size(Math.round(size * scale)).text_size(Math.round(size * scale));'), [
    ['font-size', '0.62'],
  ]);
});

test('follows local helper returns and aliased settings fallbacks at typography sites', () => {
  assert.deepEqual(summarize(`
    function selectedFamily() { return typography.family ?? "Arial"; }
    const labelSize = () => typography.sizeDip - 1;
    const profile = settings();
    const actualHeight = profile.line_height ?? 1.4;
    div().font_family(selectedFamily()).text_size(labelSize());
  `), [
    ['line-height', '1.4'], ['font-family', '"Arial"'], ['font-size', '1'],
  ]);
});

test('checks authored CSS, presentation attributes and template aliases with source locations', () => {
  const findings = scan([
    'const face = "Arial";',
    'const style = `<style>.label {',
    '  font-family: ${face}, sans-serif;',
    '  font-size: var(--body, 13px);',
    '  font-weight: 600;',
    '  line-height: 1.4;',
    '}</style>`;',
    "const svg = ' font-family=\"Tahoma\"';",
  ].join('\n'));
  assert.deepEqual(findings.map(({ line, column, rule }) => [line, column, rule]), [
    [3, 3, 'font-family'], [4, 3, 'font-size'], [5, 3, 'font-weight'], [6, 3, 'line-height'],
    [8, 15, 'font-family'],
  ]);
  assert.match(findings[0].evidence, /"Arial".*sans-serif/);
  assert.match(findings[1].evidence, /13px/);
  assert.deepEqual(scan('/* font-size: 4px; */\n.x { font-size: .9rem }', 'mods/ui/web.css')
    .map(({ line, rule }) => [line, rule]), [[2, 'font-size']]);
  assert.equal(isModSource('mods/ui/web.css'), true);
});

test('checks CSS shorthand and direct DOM style writes', () => {
  assert.deepEqual(summarize(`
    el.style.fontSize = "12px";
    el.style.setProperty("line-height", "1.5");
    const sheet = ".note { font: 600 12px Tahoma; }";
  `), [
    ['font-size', '"12px"'], ['line-height', '"1.5"'], ['font-size', '600 12px Tahoma'],
  ]);
});

test('allows CSS tokens, dynamic roles, inherited text and unrelated layout', () => {
  assert.deepEqual(scan([
    'const css = `<style>.label {',
    '  font-family: var(--role-family);',
    '  font-size: ${role.sizeDip}px;',
    '  font-weight: var(--role-weight);',
    '  line-height: inherit;',
    '  padding: 9px;',
    '}</style>`;',
    "const svg = `<text font-family='${role.family}' font-size='${role.sizeDip}px'>type</text>`;",
    "const attributes = 'font-weight font-size font-family';",
    'const html = externalAuthorPage;',
  ].join('\n')), []);
});
test("finds renderer-owned chart defaults without treating arbitrary font fields as styles", () => {
  const code = [
    'renderMermaidSVG(source, { font: "Example Serif" });',
    'compile(sized, { config: { axis: { labelFontSize: 13, titleFontWeight: "bold", titleFont: role.family } } });',
  ].join('\n');
  expectChartRules(code, ["font-family", "font-size", "font-weight"]);
  assert.deepEqual(scan(code), []);
});

function expectChartRules(code, rules) {
  const findings = scanTypography(new Map([["src/reply-diagram-renderer.mjs", code]]));
  assert.deepEqual(findings.map(({ rule }) => rule), rules);
}
