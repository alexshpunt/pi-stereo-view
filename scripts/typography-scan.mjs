import ts from 'typescript';

const { SyntaxKind: K } = ts;
const fields = new Map([
  ['fontfamily', 'font-family'],
  ['fontweight', 'font-weight'],
  ['fontsize', 'font-size'],
  ['uifontfamily', 'font-family'],
  ['uifontsize', 'font-size'],
  ['monofontsize', 'font-size'],
  ['textsize', 'font-size'],
  ['lineheight', 'line-height'],
]);

const chartFields = new Map([
  ['font', 'font-family'],
  ...['label', 'title', 'header', 'subtitle'].flatMap(role => [
    [role + 'font', 'font-family'], [role + 'fontsize', 'font-size'], [role + 'fontweight', 'font-weight'],
  ]),
]);
const spelling = name => name.replace(/[-_]/g, '').toLowerCase();
const fieldRule = name => fields.get(spelling(name));
const settingRule = name => fields.get(spelling(name).replace(/^(ui|terminal|mono)/, '').replace(/pt$/, ''));

const styleMethods = new Map([
  ['font_family', ['font-family', 0]],
  ['font_metrics', ['font-family', 0]],
  ['font_weight', ['font-weight', 0]],
  ['text_size', ['font-size', 0]],
  ['font_size', ['font-size', 0]],
  ['static_code', ['font-size', 1]],
  ['inline_code_style', ['font-size', 3]],
  ['line_height', ['line-height', 0]],
]);
const fixedMethods = new Map([
  ...['black', 'bold', 'extrabold', 'extralight', 'light', 'medium', 'normal', 'semibold', 'thin']
    .map(weight => [`font_${weight}`, 'font-weight']),
  ...['2xl', '3xl', 'base', 'lg', 'sm', 'xl', 'xs'].map(size => [`text_${size}`, 'font-size']),
]);
const lengthWrappers = new Set(['uiSize', 'uiPixels', 'uiText', 'px', 'pt', 'rem', 'textExtent']);
const mathWrappers = new Set(['round', 'ceil', 'floor', 'trunc', 'min', 'max']);
const literalOperators = new Set([
  K.PlusToken, K.MinusToken, K.AsteriskToken, K.AsteriskAsteriskToken, K.SlashToken, K.PercentToken,
  K.QuestionQuestionToken, K.BarBarToken,
]);

function nameOf(node) {
  if (!node) return '';
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  return ts.isComputedPropertyName(node) && ts.isStringLiteralLike(node.expression)
    ? node.expression.text
    : '';
}

function memberOf(node) {
  if (ts.isPropertyAccessExpression(node)) return nameOf(node.name);
  return ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
    ? node.argumentExpression.text
    : '';
}

function initializer(node, checker) {
  if (!checker) return undefined;
  const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
  if (declaration && ts.isVariableDeclaration(declaration) && declaration.getSourceFile() === node.getSourceFile()
      && declaration.parent.flags & ts.NodeFlags.Const) return declaration.initializer;
}

function localReturnValues(callee, checker) {
  if (!checker || !ts.isIdentifier(callee)) return [];
  const declaration = checker.getSymbolAtLocation(callee)?.valueDeclaration;
  if (!declaration || declaration.getSourceFile() !== callee.getSourceFile()) return [];
  const fn = ts.isFunctionDeclaration(declaration) ? declaration : initializer(callee, checker);
  const body = fn && (ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) && fn.body;
  if (!body) return [];
  if (!ts.isBlock(body)) return [body];
  const values = [];
  function visit(node) {
    if (ts.isReturnStatement(node)) values.push(node.expression);
    else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
  }
  visit(body);
  return values;
}

function literals(node, rule, checker, trail = new Set()) {
  if (!node || trail.has(node)) return [];
  const find = value => literals(value, rule, checker, new Set(trail).add(node));
  if (ts.isNumericLiteral(node) || ts.isStringLiteralLike(node)) return [node];
  if (ts.isIdentifier(node)) return find(initializer(node, checker));
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
      || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) return find(node.expression);
  if (ts.isPrefixUnaryExpression(node) && [K.PlusToken, K.MinusToken].includes(node.operator)) return find(node.operand);
  if (ts.isConditionalExpression(node)) return [...find(node.whenTrue), ...find(node.whenFalse)];
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (operator === K.AmpersandAmpersandToken) return find(node.right);
    // Concatenating a unit onto a resolved numeric token is only an API conversion.
    if (operator === K.PlusToken && (rule === 'font-size' || rule === 'line-height') &&
        ts.isStringLiteralLike(node.right) && /^(?:px|pt|em|rem|%)$/.test(node.right.text)) {
      return find(node.left);
    }
    if (literalOperators.has(operator)) return [...find(node.left), ...find(node.right)];
  }
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(find);
  if (ts.isCallExpression(node)) {
    if (lengthWrappers.has(nameOf(node.expression) || memberOf(node.expression)) && node.arguments.length) {
      return find(node.arguments[0]);
    }
    if (mathWrappers.has(memberOf(node.expression)) && nameOf(node.expression.expression) === 'Math') {
      return node.arguments.flatMap(find);
    }
    return localReturnValues(node.expression, checker).flatMap(find);
  }
  if (ts.isTemplateExpression(node)) {
    const staticText = node.head.text + node.templateSpans.map(span => span.literal.text).join('');
    if (rule === 'font-family' ? /[\p{L}\p{N}]/u.test(staticText) : /\d/.test(staticText)) return [node];
    return node.templateSpans.flatMap(span => find(span.expression));
  }
  return [];
}

const cssProperty = 'font-family|font-size|font-weight|line-height|font';
const cssDeclaration = new RegExp(`(?:^|[;{}"'])\\s*(${cssProperty})\\s*:\\s*([^;{}]+)`, 'gi');
const svgAttribute = new RegExp(`\\s(${cssProperty})\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'gi');
const interpolation = /\uE000(\d+)\uE001/g;
const cssWide = /^(?:inherit|initial|unset|revert|revert-layer)$/i;

// This checks authored typography declarations, not arbitrary strings or external page HTML.
// Keep offsets through comments and template substitutions so the diagnostic points at the property.
function scanCss(css, resolve, report) {
  function check(match, value) {
    const property = match[1].toLowerCase();
    const rule = property === 'font' ? 'font-size' : property;
    const clean = value.trim().replace(/\s*!important\s*$/i, '').trim();
    // A var() with a fallback is not token-only: the fallback still sets a local default.
    const token = rule === 'font-size' || rule === 'line-height'
      ? /\uE000\d+\uE001(?:px|pt|em|rem|%)?/gi : interpolation;
    const extra = clean.replace(/var\(\s*--[\w-]+\s*\)/gi, '')
      .replace(token, '').replace(/^[\s"'(),]*$|[\s"']+$/g, '').trim();
    const evidence = [...clean.matchAll(interpolation)].flatMap(([, index]) => resolve(Number(index), rule));
    if (extra && !cssWide.test(extra)) evidence.push(extra.replace(/^[\s,]+/, ''));
    if (!evidence.length) return;
    const site = `${property}: ${clean}`.replace(interpolation, (_, index) => resolve(Number(index)).join(''));
    const offset = match.index + match[0].indexOf(match[1]);
    report(rule, offset, site, evidence.join(', '));
  }
  const styles = css.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\r\n]/g, ' '));
  for (const match of styles.matchAll(cssDeclaration)) check(match, match[2].replace(/["']\s*>[\s\S]*$/, ''));
  for (const match of styles.matchAll(svgAttribute)) check(match, match[2] ?? match[3]);
}

function isSettingsMember(node, checker) {
  const left = ts.skipParentheses(node);
  if (!memberOf(left)) return false;
  const object = ts.isIdentifier(left.expression) ? initializer(left.expression, checker) : left.expression;
  return object && ts.isCallExpression(object) && nameOf(object.expression) === 'settings';
}

export function isModSource(file) {
  return /\.(?:[cm]?[jt]s|[jt]sx|css)$/.test(file) && !/\.d\.[cm]?ts$/.test(file)
    && !/(?:^|\/)(?:__tests__|tests?|fixtures?|__fixtures__|__snapshots__)(?:\/|$)/i.test(file)
    && !/\.(?:test|spec|snap)\.[^.]+$/i.test(file);
}

const themeFile = file => /(?:^|\/)(?:theme|themes)(?:[.-][^/]*)?\.(?:[cm]?[jt]s|[jt]sx|css)$/i.test(file);
const colorLiteral = /#[\da-f]{8}(?![\da-f\w-])|#[\da-f]{6}(?![\da-f\w-])|#[\da-f]{4}(?![\da-f\w-])|#[\da-f]{3}(?![\da-f\w-])|\b(?:rgba?|hsla?)\(\s*[^()]*\)/gi;

function scanColors(text, base, source, file, context, violations) {
  for (const match of text.matchAll(colorLiteral)) {
    const { line, character } = source.getLineAndCharacterOfPosition(base + match.index);
    violations.push({ file, line: line + 1, column: character + 1, rule: 'color-literal', context, site: match[0], evidence: match[0] });
  }
}

// Read only local source and bind identifiers for same-file const references; no type checking or module resolution.
export function scanTypography(files) {
  const options = { allowJs: true, noLib: true, noResolve: true, target: ts.ScriptTarget.Latest };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = file => files.has(file)
    ? ts.createSourceFile(file, files.get(file), options.target, true)
    : undefined;
  const program = ts.createProgram([...files.keys()].filter(file => !file.endsWith('.css')), options, host);
  const checker = program.getTypeChecker();
  const violations = [];

  for (const [file, contents] of files) {
    if (file.endsWith('.css')) {
      const positions = ts.createSourceFile(file + '.js', contents, options.target);
      if (!themeFile(file)) scanColors(contents.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\r\n]/g, ' ')), 0, positions, file, '', violations);
      scanCss(contents, () => [], (rule, offset, site, evidence) => {
        const { line, character } = positions.getLineAndCharacterOfPosition(offset);
        violations.push({ file, line: line + 1, column: character + 1, rule, context: '', site, evidence });
      });
      continue;
    }
    const source = program.getSourceFile(file);
    const [error] = program.getSyntacticDiagnostics(source);
    if (error) {
      const { line } = source.getLineAndCharacterOfPosition(error.start);
      throw new Error(`${file}:${line + 1}: ${ts.flattenDiagnosticMessageText(error.messageText, ' ')}`);
    }
    function contextOf(node) {
      // Ignore line numbers and neighboring style calls so fixes can remove entries one at a time.
      const scopes = [];
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (ts.isFunctionLike(parent)) {
          const owner = parent.name ?? (ts.isVariableDeclaration(parent.parent) || ts.isPropertyAssignment(parent.parent)
            ? parent.parent.name : undefined);
          if (owner) scopes.unshift(nameOf(owner));
        }
      }
      return scopes.join(' > ');
    }
    function report(rule, startNode, endNode, values) {
      const start = startNode.getStart(source);
      const { line, character } = source.getLineAndCharacterOfPosition(start);
      const site = source.text.slice(start, endNode.end).replace(/\r?\n\s*/g, ' ');
      // Include resolved values so changing a const behind a grandfathered use still fails.
      const evidence = values.map(value => value.getText(source)).join(', ');
      violations.push({ file, line: line + 1, column: character + 1, rule, context: contextOf(startNode), site, evidence });
    }
    function check(rule, startNode, endNode, value, resolve = true) {
      if (!rule) return;
      const values = literals(value, rule, resolve ? checker : undefined);
      if (values.length) report(rule, startNode, endNode, values);
    }
    function checkCss(node) {
      const expressions = ts.isTemplateExpression(node) ? node.templateSpans.map(span => span.expression) : [];
      let css = node.getText(source).slice(1, -1);
      const offsets = [];
      // Build from source offsets, not cooked strings: escaped quotes and newlines must not move locations.
      for (let i = expressions.length - 1; i >= 0; i--) {
        const from = (i ? node.templateSpans[i - 1].literal.end : node.head.end) - node.getStart(source) - 3;
        const to = node.templateSpans[i].literal.getStart(source) - node.getStart(source);
        const marker = `\uE000${i}\uE001`;
        offsets.unshift({ from, added: to - from - marker.length });
        css = css.slice(0, from) + marker + css.slice(to);
      }
      css = css.replace(/\\(["'])/g, ' $1');
      if (!cssDeclaration.test(css) && !svgAttribute.test(css)) return;
      cssDeclaration.lastIndex = svgAttribute.lastIndex = 0;
      scanCss(css, (index, rule) => rule
        ? literals(expressions[index], rule, checker).map(value => value.getText(source))
        : [`\${${expressions[index].getText(source)}}`], (rule, offset, site, evidence) => {
        let start = offset;
        for (const entry of offsets) if (start >= entry.from) start += entry.added;
        const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source) + 1 + start);
        violations.push({ file, line: line + 1, column: character + 1, rule, context: contextOf(node), site, evidence });
      });
    }
    const isDiagramRenderer = /(?:^|\/)reply-diagram-renderer\.mjs$/.test(file);
    function visit(node) {
      if (ts.isCallExpression(node)) {
        if (!themeFile(file) && /^(?:rgb|rgba|hsl|hsla)$/i.test(nameOf(node.expression)) && node.arguments.length >= 3) {
          const values = node.arguments.flatMap(arg => literals(arg, 'color-literal', checker));
          if (values.length) report('color-literal', node.expression, node, values);
        }
        const name = memberOf(node.expression);
        const first = node.expression.name ?? node.expression.argumentExpression ?? node.expression;
        if (name === 'setProperty' && ts.isStringLiteralLike(node.arguments[0] ?? node)) {
          check(fieldRule(node.arguments[0].text), first, node, node.arguments[1]);
        } else if (fixedMethods.has(name)) {
          report(fixedMethods.get(name), first, node, []);
        } else {
          const style = styleMethods.get(name);
          if (style) {
            const [rule, argIndex] = style;
            check(rule, first, node, node.arguments[argIndex]);
          }
        }
      } else if (ts.isJsxAttribute(node)) {
        const value = node.initializer;
        check(fieldRule(nameOf(node.name)), node.name, node, value && ts.isJsxExpression(value) ? value.expression : value);
      } else if (ts.isPropertyAssignment(node)) {
        const name = nameOf(node.name);
        check(fieldRule(name) ?? (isDiagramRenderer ? chartFields.get(spelling(name)) : undefined),
          node.name, node, node.initializer);
      } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        check(fieldRule(node.name.text), node.name, node, node.initializer, false);
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === K.EqualsToken) {
        check(fieldRule(memberOf(node.left)), node.left, node, node.right);
      } else if (ts.isBinaryExpression(node) && [K.QuestionQuestionToken, K.BarBarToken].includes(node.operatorToken.kind)
          && isSettingsMember(node.left, checker)) {
        const left = ts.skipParentheses(node.left);
        check(settingRule(memberOf(left)), node, node, node.right);
      }
      if (!themeFile(file)) {
        if (ts.isStringLiteralLike(node)) {
          const start = node.getStart(source) + 1;
          scanColors(source.text.slice(start, node.end - 1), start, source, file, contextOf(node), violations);
        } else if (ts.isTemplateExpression(node)) {
          for (const part of [node.head, ...node.templateSpans.map(span => span.literal)]) {
            const start = part.getStart(source) + 1;
            const end = part.end - (part.kind === K.TemplateTail ? 1 : 2);
            scanColors(source.text.slice(start, end), start, source, file, contextOf(node), violations);
          }
        }
      }
      if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) checkCss(node);
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
}
