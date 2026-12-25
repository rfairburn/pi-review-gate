import ts from "typescript";

/** Whether a case runs on Windows as far as its own file says. */
export type WindowsRun = "runs" | "skips" | "unknown";

export interface DeclaredCase {
  /** The literal title, or the text of the expression that computes it. */
  readonly title: string;
  readonly computed: boolean;
  /** What tells same-titled cases apart: their suites, and the rows a loop generates them from. */
  readonly data: string;
  readonly windows: WindowsRun;
  /** Environment variables an "unknown" may depend on; "*" is one whose name is not in the file. */
  readonly optIns: readonly string[];
  /** The case a subtest runs in, which is what selects it. */
  readonly parent?: DeclaredCase;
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

/** Whether an identifier refers to a value, rather than naming a property. */
const isReference = (node: ts.Node): node is ts.Identifier => ts.isIdentifier(node)
  && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
  && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node);

function unwrap(node: ts.Expression): ts.Expression {
  let inner = node;
  while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isSatisfiesExpression(inner)
    || ts.isNonNullExpression(inner)) inner = inner.expression;
  return inner;
}

/**
 * Every test case a file declares: through `node:test` directly, an alias of it,
 * a suite, a subtest, or a function that forwards a title to it. A condition that
 * cannot be read from the file is "unknown", never "runs". A skip taken deep
 * inside a body, or by an imported helper, is not seen.
 */
export function declaredTestCases(source: string): DeclaredCase[] {
  const file = ts.createSourceFile("case.test.ts", source.replace(/\r\n/g, "\n"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const constants = new Map<string, ts.Expression>();
  const functions = new Map<string, Callback>();
  const imported = new Map<string, "test" | "suite">();
  // Every constant of the file, at any depth; only used to notice changed data.
  const anywhere = new Map<string, ts.Expression>();
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && !anywhere.has(node.name.text)) {
      anywhere.set(node.name.text, unwrap(node.initializer));
    }
    ts.forEachChild(node, collect);
  };
  collect(file);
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
    const [yes, no] = [callee(node.whenTrue, depth + 1), callee(node.whenFalse, depth + 1)];
    const kind = (yes ?? no)?.kind;
    if (kind === undefined) return undefined;
    // A branch that is not `test` at all, such as a no-op, declares nothing.
    const [whenTrue, whenFalse] = [yes?.windows ?? "skips", no?.windows ?? "skips"];
    return { kind, windows: condition === undefined ? (whenTrue === whenFalse ? whenTrue : "unknown") : condition ? whenTrue : whenFalse };
  };

  /** A body whose own first level skips on Windows, or returns there without asserting anything. */
  const body = (callback: Callback | undefined): WindowsRun => {
    if (callback?.body === undefined || !ts.isBlock(callback.body)) return "runs";
    const context = callback.parameters[0]?.name.getText();
    const skips = (node: ts.Node): boolean => (context !== undefined && ts.isCallExpression(node)
      && node.expression.getText() === `${context}.skip`) || (!isCallback(node) && (ts.forEachChild(node, skips) ?? false));
    const leaves = (node: ts.Statement): boolean => ts.isReturnStatement(node)
      || (ts.isBlock(node) && node.statements.some(ts.isReturnStatement) && !/\bassert/.test(node.getText()));
    const branch = (node: ts.Statement | undefined, taken: boolean | undefined): WindowsRun => {
      if (node === undefined || taken === false) return "runs";
      if (skips(node)) return taken === undefined ? "unknown" : "skips";
      return taken === true && leaves(node) ? "skips" : "runs";
    };
    return callback.body.statements.reduce<WindowsRun>((sofar, statement) => {
      if (!ts.isIfStatement(statement)) {
        return both(sofar, (ts.isExpressionStatement(statement) || ts.isReturnStatement(statement)) && skips(statement) ? "skips" : "runs");
      }
      const condition = truthy(statement.expression);
      return both(sofar, both(branch(statement.thenStatement, condition),
        branch(statement.elseStatement, condition === undefined ? undefined : !condition)));
    }, "runs");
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

  /** Environment variables read by an expression, through the constants it names. */
  const environment = (root: ts.Node): string[] => {
    const names = new Set<string>();
    const seen = new Set<string>();
    const read = (node: ts.Node): void => {
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && node.expression.getText() === "process.env") {
        const key = ts.isPropertyAccessExpression(node) ? node.name : unwrap(node.argumentExpression);
        const value = ts.isIdentifier(key) && ts.isElementAccessExpression(node) ? constants.get(key.text) : key;
        names.add(value !== undefined && (ts.isStringLiteralLike(value) || ts.isIdentifier(value)) ? value.text : "*");
      }
      if (isReference(node) && !seen.has(node.text)) {
        seen.add(node.text);
        const constant = constants.get(node.text);
        if (constant !== undefined) read(constant);
      }
      ts.forEachChild(node, read);
    };
    read(root);
    return [...names];
  };

  /** The text of an expression and of every constant or function of this file it names. */
  const spelled = (root: ts.Node, seen = new Set<string>()): string => {
    const parts = [root.getText()];
    const read = (node: ts.Node): void => {
      if (isReference(node) && !seen.has(node.text)) {
        seen.add(node.text);
        const named = anywhere.get(node.text) ?? functions.get(node.text);
        if (named !== undefined) parts.push(spelled(named, seen));
      }
      ts.forEachChild(node, read);
    };
    read(root);
    return parts.join("\n");
  };
  /** What names one row: a title-like property, else its first text, else all of it. */
  const rowName = (expression: ts.Expression): string => {
    const node = unwrap(expression);
    if (ts.isObjectLiteralExpression(node)) {
      const values = node.properties.filter(ts.isPropertyAssignment);
      const named = values.find((property) => /^(?:name|title|label|description)$/.test(property.name.getText()))
        ?? values.find((property) => ts.isStringLiteralLike(property.initializer));
      return named?.initializer.getText() ?? spelled(node);
    }
    const parts = ts.isArrayLiteralExpression(node) ? node.elements : ts.isCallExpression(node) ? node.arguments : undefined;
    return parts?.find(ts.isStringLiteralLike)?.text ?? spelled(node);
  };
  /** The rows a loop runs over, by name, so correcting a row's data is not a new case. */
  const rows = (expression: ts.Expression, depth = 0): string => {
    const node = unwrap(expression);
    const named = ts.isIdentifier(node) ? anywhere.get(node.text) : undefined;
    if (named !== undefined && depth < 20) return rows(named, depth + 1);
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.map((element) => ts.isSpreadElement(element) ? rows(element.expression, depth + 1) : rowName(element)).join("\n");
    }
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.map((property) => ts.isSpreadAssignment(property) ? rows(property.expression, depth + 1)
        : property.name?.getText() ?? "").join("\n");
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression: owner, name } = node.expression;
      if (owner.getText() === "Object" && node.arguments[0] !== undefined) return rows(node.arguments[0], depth + 1);
      if (name.text === "entries" && node.arguments.length === 0) return rows(owner, depth + 1);
    }
    return spelled(node);
  };

  const cases: DeclaredCase[] = [];
  interface Scope { readonly windows: WindowsRun; readonly optIns: readonly string[]; readonly data: string; readonly parent?: DeclaredCase }
  const visit = (node: ts.Node, scope: Scope): void => {
    const each = (child: ts.Node | undefined, windows: WindowsRun, condition: ts.Node): void => {
      if (child !== undefined) visit(child, { ...scope, windows: both(scope.windows, windows), optIns: [...scope.optIns, ...environment(condition)] });
    };
    // Windows only declares what the branch it takes declares.
    if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
      const [condition, yes, no] = ts.isIfStatement(node) ? [node.expression, node.thenStatement, node.elseStatement]
        : [node.condition, node.whenTrue, node.whenFalse];
      const value = truthy(condition);
      visit(condition, scope);
      each(yes, skippedWhen(value === undefined ? undefined : !value), condition);
      each(no, skippedWhen(value), condition);
      return;
    }
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) {
      const value = truthy(node.left);
      visit(node.left, scope);
      each(node.right, skippedWhen(value === undefined ? undefined : node.operatorToken.kind === ts.SyntaxKind.BarBarToken ? value : !value), node.left);
      return;
    }

    let inner = scope;
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) inner = { ...scope, data: `${scope.data}\n${rows(node.expression)}` };
    if (ts.isForStatement(node)) {
      const bounds = [node.initializer, node.condition].flatMap((part) => part === undefined ? [] : [spelled(part)]);
      inner = { ...scope, data: [scope.data, ...bounds].join("\n") };
    }
    if (ts.isCallExpression(node)) {
      const target = callee(node.expression);
      const wrapper = ts.isIdentifier(node.expression) ? wrappers.get(node.expression.text) : undefined;
      const subtest = scope.parent !== undefined && target === undefined && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === "test" && ts.isIdentifier(node.expression.expression);
      const title = node.arguments[wrapper?.titleAt ?? 0];
      if (target?.kind === "suite") {
        inner = {
          windows: both(scope.windows, both(target.windows, run(node))),
          optIns: [...scope.optIns, ...environment(node.expression), ...(node.arguments[1] === undefined || isCallback(node.arguments[1]) ? [] : environment(node.arguments[1]))],
          data: `${scope.data}\n${title?.getText() ?? ""}`,
        };
      } else if (title !== undefined && !forwarded.has(node) && (wrapper !== undefined || target !== undefined || subtest)) {
        const spelling = ts.isIdentifier(title) ? constants.get(title.text) ?? title : title;
        const literal = ts.isStringLiteralLike(spelling);
        const own = wrapper === undefined ? both(target?.windows ?? "runs", run(node))
          : both(wrapper.windows, body(node.arguments.find((argument): argument is ts.ArrowFunction | ts.FunctionExpression => isCallback(argument))));
        const windows = both(scope.windows, own);
        const declared: DeclaredCase = {
          title: literal ? spelling.text : title.getText(),
          computed: !literal,
          data: scope.data,
          windows,
          optIns: windows === "unknown" ? [...scope.optIns, ...environment(wrapper === undefined ? node : functions.get((node.expression as ts.Identifier).text)!)] : [],
          ...(scope.parent === undefined ? {} : { parent: scope.parent }),
        };
        cases.push(declared);
        inner = { windows: "runs", optIns: [], data: "", parent: declared };
      } else if (ts.isPropertyAccessExpression(node.expression) && node.arguments.some(isCallback)) {
        inner = { ...scope, data: `${scope.data}\n${rows(node.expression.expression)}` };
      }
    }
    ts.forEachChild(node, (child) => visit(child, inner));
  };
  visit(file, { windows: "runs", optIns: [], data: "" });
  return cases;
}
