import ts from "typescript";

/** Whether a case runs on Windows as far as its own file says. */
export type WindowsRun = "runs" | "skips" | "unknown";

export interface DeclaredCase {
  /** The literal title, or the text of the expression that computes it. */
  readonly title: string;
  readonly computed: boolean;
  /** The titles of the suites it is in, which tell same-titled cases apart. */
  readonly suites: string;
  /** The rows the loops around it generate it from, by name. */
  readonly rows: readonly string[];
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
/** Which arguments of a function become a case's title and options. */
interface Wrapper { readonly titleAt: number; readonly optionsAt: ReadonlySet<number>; readonly windows: WindowsRun; readonly decides: readonly ts.Node[] }
/** What a name stands for; a parameter, or part of a pattern, has no value to read. */
interface Declaration { readonly value?: ts.Expression | Callback; readonly constant: boolean }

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
 * inside a body, or by a helper function, is not seen.
 */
export function declaredTestCases(source: string): DeclaredCase[] {
  const file = ts.createSourceFile("case.test.ts", source.replace(/\r\n/g, "\n"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imported = new Map<string, "test" | "suite">();
  const declarations = new Map<ts.Node, Map<string, Declaration>>();
  const functions: Callback[] = [];
  const isScope = (node: ts.Node): boolean => ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseBlock(node)
    || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isFunctionLike(node);
  const declare = (name: ts.BindingName, from: ts.Node, declaration: Declaration): void => {
    if (!ts.isIdentifier(name)) {
      for (const element of name.elements) if (ts.isBindingElement(element)) declare(element.name, from, { constant: false });
      return;
    }
    let scope = from;
    while (!isScope(scope)) scope = scope.parent;
    declarations.set(scope, (declarations.get(scope) ?? new Map<string, Declaration>()).set(name.text, declaration));
  };
  const collect = (node: ts.Node): void => {
    if (isCallback(node)) functions.push(node);
    if (ts.isParameter(node)) declare(node.name, node.parent, { constant: false });
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined) declare(node.name, node.parent, { value: node, constant: true });
    if (ts.isVariableDeclaration(node)) {
      declare(node.name, node.parent, {
        ...(node.initializer === undefined ? {} : { value: unwrap(node.initializer) }),
        constant: (node.parent.flags & ts.NodeFlags.Const) !== 0,
      });
    }
    ts.forEachChild(node, collect);
  };
  collect(file);
  /** The nearest declaration of a name, as the reference sees it. */
  const lookup = (name: ts.Identifier): Declaration | undefined => {
    for (let scope: ts.Node | undefined = name.parent; scope !== undefined; scope = scope.parent) {
      const found = declarations.get(scope)?.get(name.text);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const constantOf = (name: ts.Identifier): ts.Expression | undefined => {
    const found = lookup(name);
    return found?.constant === true && found.value !== undefined && !ts.isFunctionDeclaration(found.value) ? found.value : undefined;
  };
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || statement.moduleSpecifier.text !== "node:test" || statement.importClause === undefined) continue;
    const { name, namedBindings } = statement.importClause;
    if (name !== undefined) imported.set(name.text, "test");
    if (namedBindings === undefined || !ts.isNamedImports(namedBindings)) continue;
    for (const { name: local, propertyName } of namedBindings.elements) {
      const original = (propertyName ?? local).text;
      if (TEST_NAMES.has(original)) imported.set(local.text, "test");
      if (SUITE_NAMES.has(original)) imported.set(local.text, "suite");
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
      const constant = constantOf(node);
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

  /**
   * What an options value does on Windows; `todo` tolerates failure, so it proves
   * nothing either. A parameter that `forwards` accepts is left to the caller.
   */
  const options = (expression: ts.Expression | undefined, depth = 0, forwards?: (name: string) => boolean): WindowsRun => {
    if (expression === undefined) return "runs";
    if (depth > 20) return "unknown";
    const node = unwrap(expression);
    if (ts.isIdentifier(node)) {
      const constant = constantOf(node);
      if (constant !== undefined) return options(constant, depth + 1, forwards);
      return forwards !== undefined && lookup(node)?.value === undefined && forwards(node.text) ? "runs" : "unknown";
    }
    if (ts.isConditionalExpression(node)) {
      const condition = truthy(node.condition);
      if (condition !== undefined) return options(condition ? node.whenTrue : node.whenFalse, depth + 1, forwards);
      const [yes, no] = [options(node.whenTrue, depth + 1, forwards), options(node.whenFalse, depth + 1, forwards)];
      return yes === no ? yes : "unknown";
    }
    if (!ts.isObjectLiteralExpression(node)) return "unknown";
    return node.properties.reduce<WindowsRun>((sofar, property) => {
      if (ts.isSpreadAssignment(property)) return both(sofar, options(property.expression, depth + 1, forwards));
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
      const declared = lookup(node);
      if (declared?.value !== undefined) {
        return !declared.constant || isCallback(declared.value) ? undefined : callee(declared.value, depth + 1);
      }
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
    const leaves = (node: ts.Statement): boolean => (ts.isReturnStatement(node)
      || (ts.isBlock(node) && node.statements.some(ts.isReturnStatement))) && !/\bassert/.test(node.getText());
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

  const callbackOf = (call: ts.CallExpression): Callback | undefined =>
    call.arguments.find((argument): argument is ts.ArrowFunction | ts.FunctionExpression => isCallback(argument));
  /** The argument at a position, when it is options rather than the test's body. */
  const optionsOf = (call: ts.CallExpression, at: number): ts.Expression | undefined => {
    const argument = call.arguments[at];
    if (argument === undefined || isCallback(argument)) return undefined;
    const value = unwrap(argument);
    const known = ts.isIdentifier(value) ? constantOf(value) ?? value : value;
    return call.arguments[at + 1] !== undefined || ts.isObjectLiteralExpression(known) ? argument : undefined;
  };
  const run = (call: ts.CallExpression, forwards?: (name: string) => boolean): WindowsRun =>
    both(options(optionsOf(call, 1), 0, forwards), body(callbackOf(call)));
  /** The parts of a call that decide whether its case runs. */
  const decides = (call: ts.CallExpression, optionsAt: Iterable<number> = [1]): ts.Node[] => {
    const callback = callbackOf(call)?.body;
    return [call.expression, ...[...optionsAt].flatMap((at) => optionsOf(call, at) ?? []),
      ...(callback !== undefined && ts.isBlock(callback) ? callback.statements.flatMap((statement) => ts.isIfStatement(statement) ? [statement.expression] : []) : [])];
  };

  // Functions that forward one of their own parameters as a case's title.
  const wrappers = new Map<ts.Node, Wrapper>();
  const forwarded = new Set<ts.CallExpression>();
  for (const wrapper of functions) {
    const parameters = wrapper.parameters.map((parameter) => parameter.name.getText());
    const find = (node: ts.Node): void => {
      const target = ts.isCallExpression(node) ? callee(node.expression) : undefined;
      if (ts.isCallExpression(node) && target?.kind === "test") {
        const titleAt = parameters.indexOf(node.arguments[0]?.getText() ?? "");
        if (titleAt !== -1) {
          const before = wrappers.get(wrapper);
          const optionsAt = new Set(before?.optionsAt);
          const windows = both(target.windows, run(node, (name) => {
            const at = parameters.indexOf(name);
            if (at !== -1) optionsAt.add(at);
            return at !== -1;
          }));
          wrappers.set(wrapper, { titleAt, optionsAt, windows: both(before?.windows ?? "runs", windows), decides: [...before?.decides ?? [], ...decides(node)] });
          forwarded.add(node);
        }
      }
      ts.forEachChild(node, find);
    };
    if (wrapper.body !== undefined) find(wrapper.body);
  }

  /** Environment variables read by an expression, through the constants it names. */
  const environment = (...roots: readonly ts.Node[]): string[] => {
    const names = new Set<string>();
    const seen = new Set<ts.Node>();
    const read = (node: ts.Node): void => {
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && node.expression.getText() === "process.env") {
        const key = ts.isPropertyAccessExpression(node) ? node.name : unwrap(node.argumentExpression);
        const value = ts.isIdentifier(key) && ts.isElementAccessExpression(node) ? constantOf(key) : key;
        names.add(value !== undefined && (ts.isStringLiteralLike(value) || ts.isIdentifier(value)) ? value.text : "*");
      }
      const constant = isReference(node) ? constantOf(node) : undefined;
      if (constant !== undefined && !seen.has(constant)) {
        seen.add(constant);
        read(constant);
      }
      ts.forEachChild(node, read);
    };
    roots.forEach(read);
    return [...names];
  };

  /** The text of an expression and of every constant or function of this file it names. */
  const spelled = (root: ts.Node, seen = new Set<ts.Node>()): string => {
    const parts = [root.getText()];
    const read = (node: ts.Node): void => {
      const named = isReference(node) ? lookup(node)?.value : undefined;
      if (named !== undefined && !seen.has(named)) {
        seen.add(named);
        parts.push(spelled(named, seen));
      }
      ts.forEachChild(node, read);
    };
    read(root);
    return parts.join("\n");
  };
  /** What names one row: the fields its title uses, else a title-like field, else its first text, else all of it. */
  const rowName = (expression: ts.Expression, used: ReadonlySet<string>): string => {
    const node = unwrap(expression);
    if (ts.isObjectLiteralExpression(node)) {
      const values = node.properties.filter(ts.isPropertyAssignment);
      const titled = values.filter((property) => used.has(property.name.getText()));
      if (titled.length > 0) return titled.map((property) => property.initializer.getText()).join(", ");
      const named = values.find((property) => /^(?:name|title|label|description)$/.test(property.name.getText()))
        ?? values.find((property) => ts.isStringLiteralLike(property.initializer));
      return named?.initializer.getText() ?? spelled(node);
    }
    const parts = ts.isArrayLiteralExpression(node) ? node.elements : ts.isCallExpression(node) ? node.arguments : undefined;
    return parts?.find(ts.isStringLiteralLike)?.text ?? spelled(node);
  };
  /** The rows a loop runs over, by name, so correcting a row's data is not a new case. */
  const rowsOf = (expression: ts.Expression, used: ReadonlySet<string>, depth = 0): string[] => {
    const node = unwrap(expression);
    const inside = (inner: ts.Expression): string[] => rowsOf(inner, used, depth + 1);
    if (depth > 20) return [spelled(node)];
    const named = ts.isIdentifier(node) ? lookup(node)?.value : undefined;
    if (named !== undefined && !ts.isFunctionDeclaration(named)) return inside(named);
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.flatMap((element) => ts.isSpreadElement(element) ? inside(element.expression) : [rowName(element, used)]);
    }
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.flatMap((property) => ts.isSpreadAssignment(property) ? inside(property.expression) : [property.name?.getText() ?? ""]);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression: owner, name } = node.expression;
      if (owner.getText() === "Object" && node.arguments[0] !== undefined) return inside(node.arguments[0]);
      if (name.text === "entries" && node.arguments.length === 0) return inside(owner);
    }
    return [spelled(node)];
  };
  const namesIn = (roots: readonly ts.Node[]): Set<string> => {
    const names = new Set<string>();
    const read = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) names.add(node.text);
      ts.forEachChild(node, read);
    };
    roots.forEach(read);
    return names;
  };

  const cases: DeclaredCase[] = [];
  interface Scope {
    readonly windows: WindowsRun;
    readonly optIns: readonly string[];
    readonly suites: readonly ts.Node[];
    readonly loops: readonly ts.Expression[];
    readonly bounds: readonly string[];
    readonly parent?: DeclaredCase;
  }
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
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) inner = { ...scope, loops: [...scope.loops, node.expression] };
    if (ts.isForStatement(node)) {
      const bounds = [node.initializer, node.condition].flatMap((part) => part === undefined ? [] : [spelled(part)]);
      inner = { ...scope, bounds: [...scope.bounds, bounds.join("\n")] };
    }
    if (ts.isCallExpression(node)) {
      const target = callee(node.expression);
      const called = ts.isIdentifier(node.expression) ? lookup(node.expression)?.value : undefined;
      const wrapper = called === undefined ? undefined : wrappers.get(called);
      // Two arguments, because a regular expression's `test` takes one.
      const subtest = scope.parent !== undefined && target === undefined && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === "test" && ts.isIdentifier(node.expression.expression) && node.arguments.length > 1;
      const title = node.arguments[wrapper?.titleAt ?? 0];
      if (target?.kind === "suite") {
        inner = {
          ...scope,
          windows: both(scope.windows, both(target.windows, run(node))),
          optIns: [...scope.optIns, ...environment(...decides(node))],
          suites: title === undefined ? scope.suites : [...scope.suites, title],
        };
      } else if (title !== undefined && !forwarded.has(node) && (wrapper !== undefined || target !== undefined || subtest)) {
        const spelling = ts.isIdentifier(title) ? constantOf(title) ?? title : title;
        const literal = ts.isStringLiteralLike(spelling);
        const own = wrapper === undefined ? both(target?.windows ?? "runs", run(node))
          : [...wrapper.optionsAt].reduce((sofar, at) => both(sofar, options(optionsOf(node, at))), both(wrapper.windows, body(callbackOf(node))));
        const used = namesIn([...scope.suites, title]);
        const declared: DeclaredCase = {
          title: literal ? spelling.text : title.getText(),
          computed: !literal,
          suites: scope.suites.map((suite) => suite.getText()).join("\n"),
          rows: [...scope.bounds, ...scope.loops.flatMap((loop) => rowsOf(loop, used))],
          windows: both(scope.windows, own),
          optIns: [...scope.optIns, ...environment(...decides(node, wrapper?.optionsAt), ...wrapper?.decides ?? [])],
          ...(scope.parent === undefined ? {} : { parent: scope.parent }),
        };
        cases.push(declared);
        inner = { windows: "runs", optIns: [], suites: [], loops: [], bounds: [], parent: declared };
      } else if (ts.isPropertyAccessExpression(node.expression) && node.arguments.some(isCallback)) {
        inner = { ...scope, loops: [...scope.loops, node.expression.expression] };
      }
    }
    ts.forEachChild(node, (child) => visit(child, inner));
  };
  visit(file, { windows: "runs", optIns: [], suites: [], loops: [], bounds: [] });
  return cases;
}
