import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isModSource, scanTypography } from './typography-scan.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const baselinePath = 'scripts/typography-baseline.json';
const sourcePaths = ['herdr/mods/stereo-view', 'src/reply-diagram-renderer.mjs'];

const guidance = {
  'font-family': 'Use the shared typography role family or inherit the parent family.',
  'font-size': 'Use the shared typography role size; apply zoom only at the API boundary.',
  'font-weight': 'Use a named typography weight or inherit the parent weight.',
  'line-height': 'Use the shared typography role leading or inherit the parent leading.',
};

const entryOf = ({ file, rule, context, site, evidence }) => [file, rule, context, site, evidence];
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function baselineOf(violations) {
  return violations.map(entryOf).sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
}

// A list, not a set: a second occurrence of the same key is new debt.
export function difference(actual, allowed, keyOf = JSON.stringify) {
  const counts = new Map();
  for (const entry of allowed) {
    const key = JSON.stringify(entry);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return actual.filter(entry => {
    const key = keyOf(entry);
    const count = counts.get(key) ?? 0;
    if (!count) return true;
    counts.set(key, count - 1);
    return false;
  });
}

function collectSources(directory, sources = new Map()) {
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true }).sort((a, b) => compare(a.name, b.name))) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory() && entry.name !== 'node_modules') collectSources(file, sources);
    if (entry.isFile() && isModSource(file)) sources.set(file, readFileSync(join(root, file), 'utf8'));
  }
  return sources;
}

function scanSources() {
  const sources = new Map();
  for (const path of sourcePaths) {
    if (lstatSync(join(root, path)).isDirectory()) collectSources(path, sources);
    else sources.set(path, readFileSync(join(root, path), 'utf8'));
  }
  return scanTypography(sources);
}

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

function readBase(base) {
  if (!/^[\da-f]{40}$/i.test(base)) throw new Error('TYPOGRAPHY_BASE_SHA must be a full Git commit SHA.');
  // See whether the baseline exists before reading it; any other Git error must fail CI.
  if (git('ls-tree', '--name-only', base, '--', baselinePath).trim()) {
    return JSON.parse(git('show', `${base}:${baselinePath}`));
  }
  // The PR that introduces the guard must not ship changes to the scanned code.
  if (git('diff', '--name-only', base, '--', ...sourcePaths).trim()) {
    throw new Error('The initial typography baseline must be taken without changing scanned source.');
  }
  return undefined;
}

export function compareTypography(findings, allowed, prior) {
  const describe = ([file, rule, context, site]) => `${file} [${rule}]\n  ${context ? context + ': ' : ''}${site}`;
  return [
    ...difference(findings, allowed, finding => JSON.stringify(entryOf(finding))).map(finding =>
      `${finding.file}:${finding.line}:${finding.column} [${finding.rule}] ${guidance[finding.rule]}\n  ${finding.site}`),
    ...difference(allowed, findings.map(entryOf)).map(entry =>
      `Stale baseline entry; remove it from ${baselinePath}: ${describe(entry)}`),
    ...(prior ? difference(allowed, prior).map(entry =>
      `Baseline grew since the target branch: ${describe(entry)}`) : []),
  ];
}

export function checkTypography(base = process.env.TYPOGRAPHY_BASE_SHA) {
  const findings = scanSources();
  const allowed = JSON.parse(readFileSync(join(root, baselinePath), 'utf8'));
  return compareTypography(findings, allowed, base && !/^0{40}$/.test(base) ? readBase(base) : undefined);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv[2] === '--print-baseline') {
    const entries = baselineOf(scanSources());
    console.log(entries.length ? `[\n${entries.map(entry => '  ' + JSON.stringify(entry)).join(',\n')}\n]` : '[]');
  } else {
    const errors = checkTypography();
    if (errors.length) {
      console.error(errors.join('\n'));
      process.exitCode = 1;
    } else {
      console.log('Typography lint passed.');
    }
  }
}
