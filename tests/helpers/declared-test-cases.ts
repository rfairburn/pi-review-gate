import ts from "typescript";

/** Whether a case runs on Windows as far as its own file says. */
export type WindowsRun = "runs" | "skips" | "unknown";

export interface DeclaredCase {
  /** The literal title, or the text of the expression that computes it. */
  readonly title: string;
  readonly computed: boolean;
  /** The data a computed case is generated from, so a new table row is a new case. */
  readonly data: string;
  readonly windows: WindowsRun;
}

const WINDOWS_ID = "win" + "32";
const TEST_NAMES = new Set(["test", "it", "nodeTest"]);
const SUITE_NAMES = new Set(["describe", "suite"]);

type Callback = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration;
interface Callee { readonly kind: "test" | "suite"; readonly windows: WindowsRun }
interface Wrapper { readonly titleAt: number; readonly windows: WindowsRun }

const isCallback = (node: ts.Node | undefined): node is Callback => node !== undefined
  && (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node));

/** A case runs only when everything that could skip it does not. */
const both = (left: WindowsRun, right: WindowsRun): WindowsRun =>
  [left, right].includes("skips") ? "skips" : [left, right].includes("unknown") ? "unknown" : "runs";
const skippedWhen = (value: boolean | undefined): WindowsRun =>
  value === undefined ? "unknown" : value ? "skips" : "runs";

function unwrap(node: ts.Expression): ts.Expression {
  let inner = node;
  while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isSatisfiesExpression(inner)
    || ts.isNonNullExpression(inner)) inner = inner.expression;
  return inner;
}

/**
 * Every test case a file declares: through `node:test` directly, an alias of it,
 * a suite, or a function that forwards a title to it. What cannot be read from
 * the file is "unknown", never "runs". A skip taken deep inside a body, or by an
 * imported helper, is not seen.
 */
export function declaredTestCases(source: string): DeclaredCase[] {
  const file = ts.createSourceFile("case.test.ts", source.replace(/\r\n/g, "\n"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const constants = new Map<string, ts.Expression>();
  const functions = new Map<string, Callback>();
  const imported = new Map<string, "test" | "suite">();
  for (const statement of file.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) functions.set(statement.name.text, statement);
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)
      && statement.moduleSpecifier.text === "node:test" && statement.importClause !== undefined) {
      const { name, namedBindings } = statement.importClause;
      if (name !== undefined) imported.set(name.text, "test");
      if (namedBindings !== undefined && ts.isNamedImports(namedBindings)) {
        for (const { name: local, propertyName } of namedBindings.elements) {
          const original = (propertyName ?? local).text;
          if (TEST_NAMES.has(original)) imported.set(local.text, "test");
          if (SUITE_NAMES.has(original)) imported.set(local.text, "suite");
        }
      }
    }
    if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || initializer === undefined) continue;
      const value = unwrap(initializer);
      constants.set(name.text, value);
      if (isCallback(value)) functions.set(name.text, value);
    }
  }

  /** The value's truth on Windows, or undefined when it depends on anything else. */
  const truthy = (expression: ts.Expression, depth = 0): boolean | undefined => {
    const node = unwrap(expression);
    const read = (inner: ts.Expression): boolean | undefined => depth > 20 ? undefined : truthy(inner, depth + 1);
    if (ts.isStringLiteralLike(node)) return node.text !== "";
    if (ts.isTemplateExpression(node) || node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (ts.isIdentifier(node)) {
      if (node.text === "undefined") return false;
      const constant = constants.get(node.text);
      return constant === undefined ? undefined : read(constant);
    }
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      const value = read(node.operand);
      return value === undefined ? undefined : !value;
    }
    if (ts.isConditionalExpression(node)) {
      const condition = read(node.condition);
      if (condition !== undefined) return read(condition ? node.whenTrue : node.whenFalse);
      const [yes, no] = [read(node.whenTrue), read(node.whenFalse)];
      return yes === no ? yes : undefined;
    }
    if (!ts.isBinaryExpression(node)) return undefined;
    const operator = node.operatorToken.kind;
    if (operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.AmpersandAmpersandToken) {
      const decisive = operator === ts.SyntaxKind.BarBarToken;
      const values = [read(node.left), read(node.right)];
      return values.includes(decisive) ? decisive : values.includes(undefined) ? undefined : !decisive;
    }
    const sides = [unwrap(node.left), unwrap(node.right)];
    const id = sides.find(ts.isStringLiteralLike);
    if (id === undefined || !sides.some((side) => side.getText() === "process.platform")) return undefined;
    if (operator === ts.SyntaxKind.EqualsEqualsEqualsToken || operator === ts.SyntaxKind.EqualsEqualsToken) return id.text === WINDOWS_ID;
    if (operator === ts.SyntaxKind.ExclamationEqualsEqualsToken || operator === ts.SyntaxKind.ExclamationEqualsToken) return id.text !== WINDOWS_ID;
    return undefined;
  };

  /** What an options value does on Windows; `todo` tolerates failure, so it proves nothing either. */
  const options = (expression: ts.Expression | undefined, depth = 0): WindowsRun => {
    if (expression === undefined) return "runs";
    const node = unwrap(expression);
    if (ts.isIdentifier(node)) {
      const constant = constants.get(node.text);
      return constant === undefined || depth > 20 ? "unknown" : options(constant, depth + 1);
    }
    if (!ts.isObjectLiteralExpression(node)) return "unknown";
    return node.properties.reduce<WindowsRun>((sofar, property) => {
      if (ts.isSpreadAssignment(property)) return both(sofar, options(property.expression, depth + 1));
      const name = property.name === undefined || ts.isComputedPropertyName(property.name) ? undefined : property.name.text;
      if (name === undefined) return both(sofar, "unknown");
      if (name !== "skip" && name !== "todo") return sofar;
      return both(sofar, ts.isPropertyAssignment(property) ? skippedWhen(truthy(property.initializer))
        : ts.isShorthandPropertyAssignment(property) ? skippedWhen(truthy(property.name)) : "unknown");
    }, "runs");
  };

  const callee = (expression: ts.Expression, depth = 0): Callee | undefined => {
    const node = unwrap(expression);
    if (depth > 20) return undefined;
    if (ts.isIdentifier(node)) {
      const constant = constants.get(node.text);
      if (constant !== undefined) return callee(constant, depth + 1);
      const kind = imported.get(node.text) ?? (TEST_NAMES.has(node.text) ? "test" : SUITE_NAMES.has(node.text) ? "suite" : undefined);
      return kind === undefined ? undefined : { kind, windows: "runs" };
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (!["skip", "todo", "only"].includes(node.name.text)) return undefined;
      const target = callee(node.expression, depth + 1);
      return target === undefined || node.name.text === "only" ? target : { ...target, windows: "skips" };
    }
    if (!ts.isConditionalExpression(node)) return undefined;
    const condition = truthy(node.condition);
    if (condition !== undefined) return callee(condition ? node.whenTrue : node.whenFalse, depth + 1);
    const [yes, no] = [callee(node.whenTrue, depth + 1), callee(node.whenFalse, depth + 1)];
    return yes === undefined || no === undefined ? undefined
      : { kind: yes.kind, windows: yes.windows === no.windows ? yes.windows : "unknown" };
  };

  /** A body whose own first level skips, or just returns, on Windows. */
  const body = (callback: Callback | undefined): WindowsRun => {
    if (callback?.body === undefined || !ts.isBlock(callback.body)) return "runs";
    const context = callback.parameters[0]?.name.getText();
    const skips = (node: ts.Node): boolean => (context !== undefined && ts.isCallExpression(node)
      && node.expression.getText() === `${context}.skip`) || (!isCallback(node) && (ts.forEachChild(node, skips) ?? false));
    const leaves = (node: ts.Statement | undefined): boolean => node !== undefined
      && (skips(node) || ts.isReturnStatement(node) || (ts.isBlock(node) && node.statements.length === 1 && ts.isReturnStatement(node.statements[0]!)));
    return callback.body.statements.some((statement) => {
      if (!ts.isIfStatement(statement)) return ts.isExpressionStatement(statement) && skips(statement);
      const condition = truthy(statement.expression);
      return condition !== undefined && leaves(condition ? statement.thenStatement : statement.elseStatement);
    }) ? "skips" : "runs";
  };

  const run = (call: ts.CallExpression): WindowsRun => {
    const [, second, third] = call.arguments;
    const callback = call.arguments.find((argument): argument is ts.ArrowFunction | ts.FunctionExpression => isCallback(argument));
    const isOptions = second !== undefined && !isCallback(second)
      && (third !== undefined || ts.isObjectLiteralExpression(unwrap(ts.isIdentifier(second) ? constants.get(second.text) ?? second : second)));
    return both(options(isOptions ? second : undefined), body(callback));
  };

  // Functions that forward one of their own parameters as a case's title.
  const wrappers = new Map<string, Wrapper>();
  const forwarded = new Set<ts.CallExpression>();
  for (const [name, wrapper] of functions) {
    const parameters = wrapper.parameters.map((parameter) => parameter.name.getText());
    const find = (node: ts.Node): void => {
      const target = ts.isCallExpression(node) ? callee(node.expression) : undefined;
      if (ts.isCallExpression(node) && target?.kind === "test") {
        const titleAt = parameters.indexOf(node.arguments[0]?.getText() ?? "");
        if (titleAt !== -1) {
          wrappers.set(name, { titleAt, windows: both(target.windows, run(node)) });
          forwarded.add(node);
        }
      }
      ts.forEachChild(node, find);
    };
    if (wrapper.body !== undefined) find(wrapper.body);
  }

  const cases: DeclaredCase[] = [];
  const dataOf = (expression: ts.Expression): string => {
    const node = unwrap(expression);
    return ts.isIdentifier(node) ? constants.get(node.text)?.getText() ?? node.text : node.getText();
  };
  const visit = (node: ts.Node, suite: WindowsRun, data: string): void => {
    let [windows, from] = [suite, data];
    if (ts.isForOfStatement(node)) from += `\n${dataOf(node.expression)}`;
    if (ts.isCallExpression(node)) {
      if (ts.isPropertyAccessExpression(node.expression) && node.arguments.some(isCallback)) from += `\n${dataOf(node.expression.expression)}`;
      const target = callee(node.expression);
      const wrapper = ts.isIdentifier(node.expression) ? wrappers.get(node.expression.text) : undefined;
      if (target?.kind === "suite") windows = both(suite, both(target.windows, run(node)));
      const title = node.arguments[wrapper?.titleAt ?? 0];
      if (title !== undefined && !forwarded.has(node) && (wrapper !== undefined || target?.kind === "test")) {
        const computed = !ts.isStringLiteralLike(title);
        cases.push({
          title: ts.isStringLiteralLike(title) ? title.text : title.getText(),
          computed,
          data: computed ? from : "",
          windows: both(suite, wrapper?.windows ?? both(target!.windows, run(node))),
        });
      }
    }
    ts.forEachChild(node, (child) => visit(child, windows, from));
  };
  visit(file, "runs", "");
  return cases;
}
