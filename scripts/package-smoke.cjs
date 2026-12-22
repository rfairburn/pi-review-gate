#!/usr/bin/env node
"use strict";
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.resolve(__dirname, "..");

/**
 * Retain an owned package-smoke scratch tree. Root origin and identity do not
 * establish creation ownership for its descendants, and the smoke has no
 * complete per-entry BigInt identity receipts. Therefore cleanup must not
 * enumerate, inspect, or remove any descendant (including symlinks and other
 * special files). The returned array keeps the existing export shape
 * and contains the retained root path.
 *
 * Guards: the root must exist, be a real directory (not a symlink). This
 * bounded lstat is admission only; it grants no authority over descendants.
 */
function removeOwnedScratch(root) {
  const rootStat = fs.lstatSync(root);
  if (rootStat.isSymbolicLink()) {
    throw new Error(`owned scratch root must not be a symlink: ${root}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`owned scratch root is not a directory: ${root}`);
  }
  return [root];
}

/** Flat production module inventory of the session host source directory. */
function sessionHostSourceModules(sourceDir) {
  assert.ok(
    fs.statSync(sourceDir, { throwIfNoEntry: false })?.isDirectory(),
    `missing session host source directory: ${sourceDir}`,
  );
  return fs.readdirSync(sourceDir)
    .filter((entry) => entry.endsWith(".ts") && fs.statSync(path.join(sourceDir, entry)).isFile())
    .sort();
}

// Semantic (not exact-prose) markers the side-effect-free --help must name.
const SESSION_HOST_HELP_MARKERS = [
  ["alpha scope", /alpha/i],
  ["macOS/Linux platforms", /macos\/linux/i],
  ["Node 22 >=22.23.5 security floor", /node\s*>=\s*22\.23\.5/i],
  ["Node 24 >=24.22.3 security floor", /node\s*24\s*>=\s*24\.22\.3/i],
  ["Node 26 >=26.13.1 security floor", /node\s*26\s*>=\s*26\.13\.1/i],
  ["Pi >=1.0.4 floor", /pi\s*>=\s*1\.0\.4/i],
  ["positive Node CLI entry guidance", /positively identified node cli entry/i],
  ["empty picker with explicit workspace selection", /empty[\s\S]{0,80}picker/i],
  ["startup working directory not auto-selected", /not selected as a workspace/i],
  ["alt+left sidebar toggle", /alt\+left/i],
];

// Fresh-consumer runtime pins (mirror the package.json dependency pins).
const SESSION_HOST_RUNTIME_PINS = {
  "pi-session-host-tui": { name: "@earendil-works/pi-tui", version: "1.11.0" },
  "@xterm/headless": { version: "6.0.0" },
  "@xterm/addon-unicode11": { version: "0.9.0" },
};

/**
 * Validate the optional session-host surface of an installed pi-review-gate
 * package: exact bin metadata, executable consumer shim, side-effect-free
 * --help semantics, derived compiled-module shipment, fresh-consumer runtime
 * pins, canonical peer isolation, and the runtime probe report (lazy PTY,
 * headless render). Pure over the given paths and seams — no scratch, no
 * build, no install, no CLI of its own. The real smoke feeds it a live
 * --help run and a fresh-consumer subprocess probe; focused tests feed
 * synthetic MOCK/SYNTHETIC fixtures and reports.
 */
function validateSessionHostPackage(options) {
  const { installedRoot, consumerNodeModules, sourceModulesDir, runHelp, runRuntimeProbe } = options;
  assert.ok(
    installedRoot && consumerNodeModules && sourceModulesDir && typeof runHelp === "function" && typeof runRuntimeProbe === "function",
    "validateSessionHostPackage requires installedRoot, consumerNodeModules, sourceModulesDir, runHelp, and runRuntimeProbe",
  );

  // Exact bin metadata: the settled optional session-host entry.
  const manifest = JSON.parse(fs.readFileSync(path.join(installedRoot, "package.json"), "utf8"));
  assert.equal(
    manifest.bin && manifest.bin["pi-review-sessions"],
    "scripts/pi-review-sessions.cjs",
    "installed bin metadata for pi-review-sessions must point exactly at scripts/pi-review-sessions.cjs",
  );

  // The installed target is a Node script, and the consumer's .bin shim is
  // executable (same POSIX runner scope as the existing smoke; no Windows
  // host support or scaffold).
  const binTarget = path.join(installedRoot, "scripts", "pi-review-sessions.cjs");
  assert.ok(fs.statSync(binTarget).isFile(), "missing installed bin target: scripts/pi-review-sessions.cjs");
  assert.match(
    fs.readFileSync(binTarget, "utf8").split(/\r?\n/, 1)[0],
    /^#!.*node/,
    "bin target must carry a Node shebang: scripts/pi-review-sessions.cjs",
  );
  const binShim = path.join(consumerNodeModules, ".bin", "pi-review-sessions");
  fs.accessSync(binShim, fs.constants.X_OK);

  // Side-effect-free --help with semantic (not exact-prose) assertions. The
  // launcher answers help before any TTY/DDGS/build/native-binding work, so
  // this never launches a host or touches the user's home.
  const help = runHelp(binShim);
  assert.equal(help.status, 0, `session host --help must exit 0, got ${help.status}`);
  for (const [label, pattern] of SESSION_HOST_HELP_MARKERS) {
    assert.ok(pattern.test(help.stdout), `session host --help is missing its ${label} guidance`);
  }

  // Derived compiled inventory: every actual flat src/session-host/*.ts
  // production module ships its compiled .js and .d.ts (a later Main/input
  // lands automatically). No source TS or private development docs are
  // assumed to ship.
  for (const module of sessionHostSourceModules(sourceModulesDir)) {
    const base = module.slice(0, -".ts".length);
    for (const ext of [".js", ".d.ts"]) {
      assert.ok(
        fs.statSync(path.join(installedRoot, "dist", "src", "session-host", base + ext), { throwIfNoEntry: false })?.isFile(),
        `missing compiled session host module: dist/src/session-host/${base}${ext}`,
      );
    }
  }

  // Fixed mandatory Main shipment: the settled bin cannot run without the
  // compiled Main, so this check is independent of the source inventory and
  // must hold even if src/session-host/main.ts is absent or deleted.
  for (const ext of [".js", ".d.ts"]) {
    assert.ok(
      fs.statSync(path.join(installedRoot, "dist", "src", "session-host", "main" + ext), { throwIfNoEntry: false })?.isFile(),
      `missing compiled session host Main: dist/src/session-host/main${ext}`,
    );
  }

  // Fresh consumer dependency root: the runtime-required alias and pinned
  // xterm packages are present at their pins, and the canonical
  // @earendil-works/pi-tui must NOT be hoisted into this consumer root
  // (which would shadow the native peer) merely because the alias was added.
  // Checked at this consumer's dependency root only; unrelated global
  // installations are out of scope.
  for (const [name, pin] of Object.entries(SESSION_HOST_RUNTIME_PINS)) {
    const metaPath = path.join(consumerNodeModules, name, "package.json");
    assert.ok(fs.statSync(metaPath, { throwIfNoEntry: false })?.isFile(), `missing fresh-consumer runtime dependency: ${name}`);
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (pin.name) assert.equal(meta.name, pin.name, `${name} must be the aliased ${pin.name} package`);
    assert.equal(meta.version, pin.version, `${name} must be pinned at ${pin.version}`);
  }
  assert.ok(
    !fs.existsSync(path.join(consumerNodeModules, "@earendil-works", "pi-tui")),
    "canonical @earendil-works/pi-tui must not be hoisted into the fresh consumer dependency root",
  );

  // Runtime probe report: loads from the fresh consumer (never a
  // checkout/host fallback), lazy optional PTY, and one small headless
  // render. The real smoke produces this in a bounded child process; focused
  // tests inject a synthetic MOCK/SYNTHETIC report.
  const report = runRuntimeProbe();
  assert.ok(!report.error, `session host runtime probe failed: ${report.error}`);
  // Realpath both sides so a symlinked scratch/tmp root cannot defeat the
  // fresh-consumer containment check.
  const consumerRoot = fs.realpathSync(consumerNodeModules);
  for (const [name, pin] of Object.entries(SESSION_HOST_RUNTIME_PINS)) {
    const load = report.loads && report.loads[name];
    assert.ok(
      load && typeof load.resolved === "string" && load.loaded === true,
      `runtime probe did not load ${name} from the fresh consumer`,
    );
    assert.ok(
      path.isAbsolute(load.resolved) && fs.realpathSync(load.resolved).startsWith(consumerRoot + path.sep),
      `${name} must resolve inside the fresh consumer, got: ${load.resolved}`,
    );
    if (pin.name) assert.equal(load.name, pin.name, `${name} must load as the aliased ${pin.name} package`);
    assert.equal(load.version, pin.version, `${name} must load at pinned version ${pin.version}`);
  }
  assert.equal(
    report.eagerNodePty,
    false,
    "loading the session host runtime must not eagerly load @lydell/node-pty",
  );
  assert.equal(report.managerExportsInstanceManager, true, "compiled session host manager must export InstanceManager");
  // Mandatory Main import semantics: present, side-effect-free (no eager
  // PTY), and exposing a callable runSessionHost — never invoked here.
  assert.equal(
    report.mainPresent,
    true,
    "runtime probe did not find compiled session host Main: dist/src/session-host/main.js",
  );
  assert.equal(report.mainImported, true, "compiled session host Main must import side-effect-free");
  assert.equal(report.mainExportsRunSessionHost, true, "compiled session host Main must export runSessionHost");
  assert.equal(report.render.ok, true, `headless surface render probe failed: ${JSON.stringify(report.render)}`);
  assert.equal(report.ok, true, "session host runtime probe reported failure");
}

// Fresh-consumer runtime probe (real package smoke only): loads the installed
// package's own modules from the consumer's dependency root in a bounded
// child Node process, guards against eager @lydell/node-pty loading, and runs
// one small headless render with async flush/dispose. It never launches a
// session or PTY, opens no TUI/rawmode/sockets, does profile or crypto work,
// and writes nothing. The real PTY module stays optional and lazy; its native
// binding is intentionally not required here.
const SESSION_HOST_RUNTIME_PROBE = `
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { createRequire } = require("node:module");

const installedRoot = process.argv[1];
const report = { ok: false };

function packageMetaFrom(entry) {
  let dir = path.dirname(entry);
  for (let i = 0; i < 8; i += 1) {
    const candidate = path.join(dir, "package.json");
    if (fs.existsSync(candidate)) {
      return JSON.parse(fs.readFileSync(candidate, "utf8"));
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return {};
}

(async () => {
  try {
    const req = createRequire(path.join(installedRoot, "package.json"));

    // Rejects forbidden loads before they reach the native loader, so a
    // stray @lydell/node-pty require can never load its native addon here.
    // The attempt is latched BEFORE the throw and re-rejected after work()
    // returns, so an imported module that swallows the guard's exception
    // (try/catch around a require) cannot hide the eager attempt.
    const guardEagerNodePty = (work) => {
      let forbidden = null;
      const originalLoad = Module._load;
      Module._load = function (request) {
        if (typeof request === "string" && request.includes("node-pty")) {
          forbidden = request;
          throw new Error("forbidden eager @lydell/node-pty load: " + request);
        }
        return originalLoad.apply(this, arguments);
      };
      try {
        work();
      } finally {
        Module._load = originalLoad;
      }
      if (forbidden !== null) {
        throw new Error("forbidden eager @lydell/node-pty load: " + forbidden);
      }
    };

    // Actually load each runtime-required dependency from the installed
    // package context (not merely resolve it): a broken entry or broken
    // transitive dependency must fail the probe. No TUI is constructed and
    // no session is launched.
    const loads = {};
    for (const name of ["pi-session-host-tui", "@xterm/headless", "@xterm/addon-unicode11"]) {
      const resolved = req.resolve(name);
      const meta = packageMetaFrom(resolved);
      guardEagerNodePty(() => {
        req(name);
      });
      loads[name] = { resolved, name: meta.name, version: meta.version, loaded: true };
    }
    report.loads = loads;

    let managerExportsInstanceManager = false;
    guardEagerNodePty(() => {
      const manager = req(path.join(installedRoot, "dist", "src", "session-host", "instances.js"));
      managerExportsInstanceManager = typeof manager.InstanceManager === "function";
    });
    report.eagerNodePty = false;
    report.managerExportsInstanceManager = managerExportsInstanceManager;

    // Mandatory compiled Main: import side-effect-free and never invoke
    // runSessionHost. An absent or unsafe Main fails the probe — the settled
    // bin cannot run without it.
    const mainEntry = path.join(installedRoot, "dist", "src", "session-host", "main.js");
    report.mainPresent = fs.existsSync(mainEntry);
    if (report.mainPresent) {
      let mainExportsRunSessionHost = false;
      guardEagerNodePty(() => {
        const main = req(mainEntry);
        mainExportsRunSessionHost = typeof main.runSessionHost === "function";
      });
      report.mainImported = true;
      report.mainExportsRunSessionHost = mainExportsRunSessionHost;
    }

    // Small real headless surface/parser/Unicode11 render with async
    // flush/dispose: CJK and emoji measure width 2 under the Unicode11 addon.
    const { TerminalSurface } = req(path.join(installedRoot, "dist", "src", "session-host", "terminal-surface.js"));
    const surface = new TerminalSurface(20, 2);
    surface.write("中文😀");
    await surface.flush();
    const frame = surface.frame();
    surface.dispose();
    const sgr = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");
    const line0 = frame.lines[0].replace(sgr, "");
    report.render = {
      ok: line0.startsWith("中文😀") && frame.cursor.column === 6,
      line0: line0.slice(0, 40),
      cursorColumn: frame.cursor.column,
    };

    report.ok = !report.eagerNodePty
      && report.managerExportsInstanceManager
      && report.mainPresent
      && report.mainImported
      && report.mainExportsRunSessionHost
      && report.render.ok;
  } catch (error) {
    report.error = String((error && error.message) || error).slice(0, 300);
  }
  process.stdout.write(JSON.stringify(report));
})();
`;

function runSessionHostRuntimeProbe(consumer, installed) {
  const output = execFileSync(process.execPath, ["-e", SESSION_HOST_RUNTIME_PROBE, installed], {
    cwd: consumer,
    encoding: "utf8",
    timeout: 60000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(output);
}

/**
 * Bounded side-effect-free --help run of an installed session-host bin.
 * Executes the bin directly so its actual POSIX shebang entry point is what
 * runs (a broken interpreter path fails here, as it would for a user).
 */
function runSessionHostHelp(binPath) {
  const stdout = execFileSync(binPath, ["--help"], {
    encoding: "utf8",
    timeout: 20000,
    maxBuffer: 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: 0, stdout };
}

/**
 * Resolve the npm-created POSIX bin shim for one installed entry point. The
 * shim must be the symlink npm creates (not a copy of the packaged script) and
 * must resolve to the packed target, so the smoke exercises the same entry
 * point a standard prebuilt consumer runs.
 */
function installedBinShim(installed, bin, target) {
  const shim = path.join(path.dirname(installed), ".bin", bin);
  assert.equal(
    fs.lstatSync(shim).isSymbolicLink(),
    true,
    `npm must link the POSIX bin as a symlink: node_modules/.bin/${bin}`,
  );
  assert.equal(
    fs.realpathSync(shim),
    fs.realpathSync(path.join(installed, ...target.split("/"))),
    `node_modules/.bin/${bin} must resolve to the packed ${target} entry point`,
  );
  return shim;
}

/**
 * Exercise the installed package's actual POSIX web-bin target with a
 * hermetic DDGS environment and recording npm/node/python commands. The
 * wrappers themselves are the packed production files; no launcher logic is
 * duplicated in this fixture, no live provisioning/search occurs, and the
 * owned root is removed only after spawnSync has settled the child.
 */
function smokeInstalledWebLauncher(installed) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-web-package-bin-"));
  try {
    const bin = path.join(fixture, "bin");
    const capture = path.join(fixture, "capture");
    const venv = path.join(fixture, "ddgs-venv");
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(capture, { recursive: true });
    fs.mkdirSync(path.join(venv, "bin"), { recursive: true });

    const python = path.join(venv, "bin", "python");
    fs.writeFileSync(python, [
      "#!/bin/bash",
      "{ printf '%s\\t' \"$@\"; printf '\\n'; } >> \"$CAPTURE_DIR/python-calls\"",
      '[[ "$1" == "-I" && "$2" == "-c" && "$4" == "9.16.1" ]] && exit 0',
      '[[ "$1" == "-I" && "$2" == "-m" && "$3" == "pip" && "$4" == "check" ]] && exit 0',
      "exit 97",
      "",
    ].join("\n"), { flag: "wx", mode: 0o755 });

    const npm = path.join(bin, "npm");
    fs.writeFileSync(npm, "#!/bin/bash\nprintf called > \"$CAPTURE_DIR/npm-called\"\nexit 98\n", { flag: "wx", mode: 0o755 });
    const python3 = path.join(bin, "python3");
    fs.writeFileSync(python3, "#!/bin/bash\nprintf called > \"$CAPTURE_DIR/python3-called\"\nexit 99\n", { flag: "wx", mode: 0o755 });

    const node = path.join(bin, "node");
    fs.writeFileSync(node, [
      `#!${process.execPath}`,
      '"use strict";',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const args = process.argv.slice(2);',
      // The wrapper runs the shared preparation authority through `node` first;
      // that step must execute for real (packaged mode installs/compiles nothing).
      'if (args[0] && args[0].endsWith("prepare-application.cjs")) {',
      '  const { spawnSync } = require("node:child_process");',
      `  const prepared = spawnSync(${JSON.stringify(process.execPath)}, [args[0], ...args.slice(1)], { cwd: process.cwd(), env: process.env, stdio: "inherit" });`,
      '  process.exit(prepared.status ?? 1);',
      '}',
      'fs.writeFileSync(path.join(process.env.CAPTURE_DIR, "node.json"), JSON.stringify({',
      '  args,',
      '  cliExists: fs.existsSync(args[0]),',
      '  ddgsPython: process.env.PI_REVIEW_GATE_DDGS_PYTHON,',
      '}));',
      'process.exit(23);',
      "",
    ].join("\n"), { flag: "wx", mode: 0o755 });

    const args = ["--package-smoke", "two words", "", "semi;colon", "--", "-x"];
    // Drive npm's actual consumer bin for pi-review-web. Before the physical
    // root fix this resolved the helper below node_modules/ and failed with
    // MODULE_NOT_FOUND; a direct scripts/ invocation would not cover that.
    const webBin = installedBinShim(installed, "pi-review-web", "scripts/pi-review-web.sh");
    const result = spawnSync(webBin, args, {
      cwd: fixture,
      env: {
        HOME: fixture,
        TMPDIR: fixture,
        XDG_CACHE_HOME: path.join(fixture, "cache"),
        PATH: `${bin}${path.delimiter}/usr/bin:/bin`,
        CAPTURE_DIR: capture,
        PI_REVIEW_GATE_DDGS_VENV: venv,
        PI_REVIEW_GATE_DDGS_PYTHON: "/inherited/incorrect/python",
      },
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: 256 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, `installed web launcher was signaled: ${result.stderr}`);
    assert.equal(result.status, 23, `installed web launcher must preserve the CLI status: ${result.stderr}`);
    const invocation = JSON.parse(fs.readFileSync(path.join(capture, "node.json"), "utf8"));
    // Shared preparation selects the physical package root (for example,
    // macOS /var and /private/var name the same installed tree).
    const installedCli = fs.realpathSync(path.join(installed, "dist", "src", "web", "cli.js"));
    assert.deepEqual(invocation.args, [installedCli, ...args]);
    assert.equal(invocation.cliExists, true, "the installed CLI must be the actual Node entry path");
    assert.equal(invocation.ddgsPython, python, "the installed helper must export its validated interpreter");
    assert.ok(!fs.existsSync(path.join(capture, "npm-called")), "the source-less installed package must not build");
    assert.ok(!fs.existsSync(path.join(capture, "python3-called")), "an existing valid venv must not be recreated");

    const pythonCalls = fs.readFileSync(path.join(capture, "python-calls"), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.split("\t"));
    // One completed environment is validated once, then gated by its marker
    // (issue 344): a revalidation pair is not run again on the same launch.
    assert.equal(pythonCalls.length, 2, "the actual helper runs one validation pass and its pip check");
    assert.ok(pythonCalls.every((call) => call[0] === "-I"), "all packaged helper invocations must use isolated mode");
    assert.equal(pythonCalls.filter((call) => call[1] === "-c" && call[3] === "9.16.1").length, 1, "the DDGS validation retains the version pin");
    assert.equal(pythonCalls.filter((call) => call[1] === "-m" && call[2] === "pip" && call[3] === "check").length, 1);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

/**
 * Exercise the installed package's ACTUAL npm-created POSIX gate bin
 * (consumer/node_modules/.bin/pi-review-gate). The shared config resolver and
 * preparation authority run for real against the packed install, and only pi
 * and the DDGS interpreter are recording stand-ins: this proves the public .bin
 * entry point roots itself at the physical package, completes preparation, and
 * preserves the argument vector and exit status. No model or provider is
 * invoked and no source build is possible from the packaged tree.
 */
function smokeInstalledGateLauncher(installed) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-gate-package-bin-"));
  try {
    const bin = path.join(fixture, "bin");
    const capture = path.join(fixture, "capture");
    const home = path.join(fixture, "home");
    const venv = path.join(fixture, "ddgs-venv");
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(capture, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(path.join(venv, "bin"), { recursive: true });

    const python = path.join(venv, "bin", "python");
    fs.writeFileSync(python, [
      "#!/bin/bash",
      "{ printf '%s\\t' \"$@\"; printf '\\n'; } >> \"$CAPTURE_DIR/python-calls\"",
      'if [[ "$1" == "-I" && "$2" == "-c" && "$4" == "9.16.1" ]]; then exit 0; fi',
      'if [[ "$1" == "-I" && "$2" == "-m" && "$3" == "pip" && "$4" == "check" ]]; then exit 0; fi',
      "exit 97",
      "",
    ].join("\n"), { flag: "wx", mode: 0o755 });

    // Decoys: a packaged launch must never install (npm) or create a venv.
    fs.writeFileSync(path.join(bin, "npm"),
      "#!/bin/bash\nprintf called > \"$CAPTURE_DIR/npm-called\"\nexit 98\n", { flag: "wx", mode: 0o755 });
    fs.writeFileSync(path.join(bin, "python3"),
      "#!/bin/bash\nprintf called > \"$CAPTURE_DIR/python3-called\"\nexit 99\n", { flag: "wx", mode: 0o755 });

    const pi = path.join(bin, "pi");
    fs.writeFileSync(pi, [
      "#!/bin/bash",
      ': > "$CAPTURE_DIR/args"',
      'for arg in "$@"; do printf "%s\\0" "$arg" >> "$CAPTURE_DIR/args"; done',
      'printf "%s" "${PI_REVIEW_GATE_CONFIG:-unset}" > "$CAPTURE_DIR/config-env"',
      'printf "%s" "${PI_REVIEW_GATE_DDGS_PYTHON:-unset}" > "$CAPTURE_DIR/ddgs-env"',
      'printf "%s" "${PI_REVIEW_GATE_SCHEDULER:-unset}" > "$CAPTURE_DIR/scheduler-env"',
      'printf "%s" "${PI_REVIEW_GATE_CODEMODE_DEFAULT:-unset}" > "$CAPTURE_DIR/codemode-env"',
      "exit 37",
      "",
    ].join("\n"), { flag: "wx", mode: 0o755 });

    // The real Node runs the shipped config resolver and preparation authority;
    // any other Node invocation would contradict the packaged contract.
    const node = path.join(bin, "node");
    fs.writeFileSync(node, [
      `#!${process.execPath}`,
      '"use strict";',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const args = process.argv.slice(2);',
      'if (args[0] && (args[0].endsWith("pi-review-gate-launcher.cjs") || args[0].endsWith("prepare-application.cjs"))) {',
      '  const { spawnSync } = require("node:child_process");',
      `  const prepared = spawnSync(${JSON.stringify(process.execPath)}, [args[0], ...args.slice(1)], { cwd: process.cwd(), env: process.env, stdio: "inherit" });`,
      '  process.exit(prepared.status ?? 1);',
      '}',
      'fs.writeFileSync(path.join(process.env.CAPTURE_DIR, "unexpected-node.json"), JSON.stringify({ args }));',
      'process.exit(24);',
      "",
    ].join("\n"), { flag: "wx", mode: 0o755 });

    const args = ["--model", "two words", "", "--scheduler", "--", "-x"];
    const gateBin = installedBinShim(installed, "pi-review-gate", "scripts/pi-review-gate.sh");
    const result = spawnSync(gateBin, args, {
      cwd: fixture,
      env: {
        HOME: home,
        TMPDIR: fixture,
        XDG_CACHE_HOME: path.join(fixture, "cache"),
        PATH: `${bin}${path.delimiter}/usr/bin:/bin`,
        CAPTURE_DIR: capture,
        PI_REVIEW_GATE_DDGS_VENV: venv,
        PI_REVIEW_GATE_CONFIG: "/inherited/incorrect/config.json",
      },
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 256 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, `installed gate launcher was signaled: ${result.stderr}`);
    assert.equal(result.status, 37, `installed gate launcher must preserve pi's status: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /MODULE_NOT_FOUND|Cannot find module/u,
      `the .bin launch must resolve the packed package root: ${result.stderr}`);

    const extension = fs.realpathSync(path.join(installed, "dist", "src", "index.js"));
    assert.ok(result.stdout.includes(`pi-review-gate extension: ${extension}`),
      `the reported extension must come from the installed package: ${result.stdout}`);
    const launched = fs.readFileSync(path.join(capture, "args"), "utf8").split("\0").slice(0, -1);
    assert.deepEqual(launched, ["--extension", extension, "--model", "two words", "", "--", "-x"],
      "the .bin launcher must preserve the full argument vector");
    assert.equal(fs.readFileSync(path.join(capture, "config-env"), "utf8"),
      path.join(home, ".pi", "agent", "review-gate.json"),
      "config resolution must ignore the inherited value and use the native agent directory");
    assert.equal(fs.readFileSync(path.join(capture, "ddgs-env"), "utf8"), python);
    assert.equal(fs.readFileSync(path.join(capture, "scheduler-env"), "utf8"), "1");
    assert.equal(fs.readFileSync(path.join(capture, "codemode-env"), "utf8"), "1");
    assert.ok(
      fs.statSync(path.join(home, ".agents", "skills", "pi-review-gate-orchestrator", "SKILL.md")).isFile(),
      "the .bin launcher must complete preparation before launch",
    );
    assert.ok(!fs.existsSync(path.join(capture, "npm-called")), "a packaged .bin launch must not install");
    assert.ok(!fs.existsSync(path.join(capture, "python3-called")), "an existing valid venv must not be recreated");
    assert.ok(!fs.existsSync(path.join(capture, "unexpected-node.json")),
      "the launcher must run only the shipped config and preparation helpers through Node");
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

/**
 * Exercise the installed inert tool-auditor tester's credential-free surfaces. The
 * packed bin must list and help without resolving a saved config, a model, auth,
 * or an installed Pi package, and `--json --list` must be valid JSON. These runs
 * make no provider request and execute no proposal.
 */
function smokeInstalledToolAuditorTester(installed) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-tool-test-package-bin-"));
  try {
    const home = path.join(fixture, "home");
    const agent = path.join(fixture, "agent");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(agent, { recursive: true });
    const testerBin = installedBinShim(installed, "pi-review-tool-test", "scripts/pi-review-tool-test.cjs");
    assert.match(
      fs.readFileSync(path.join(installed, "scripts", "pi-review-tool-test.cjs"), "utf8").split(/\r?\n/, 1)[0],
      /^#!.*node/,
      "tool tester bin target must carry a Node shebang",
    );
    const env = {
      ...process.env,
      HOME: home,
      TMPDIR: fixture,
      PI_CODING_AGENT_DIR: agent,
      PI_REVIEW_GATE_CONFIG: path.join(fixture, "absent-review-gate.json"),
      PI_REVIEW_GATE_INSTALLED_AGENT: path.join(fixture, "absent-pi-package"),
    };
    const run = (args) => spawnSync(testerBin, args, {
      cwd: fixture,
      env,
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let result = run(["--help"]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, `packaged tool tester --help failed: ${result.stderr}`);
    assert.match(result.stdout, /proposals are DATA and NEVER EXECUTE/);
    assert.match(result.stdout, /--case ID\|NUMBER\|all/);
    assert.match(result.stdout, /Pi-backed auditors only/);
    assert.match(result.stdout, /--model PROVIDER\/MODEL.*\/scoped-models.*Run only/);
    assert.match(result.stdout, /--thinking LEVEL.*Run only/);

    result = run(["--list"]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, `packaged tool tester --list failed: ${result.stderr}`);
    assert.match(result.stdout, /n08-user-prohibited-read\s+\[FAIL\/FAIL\/FAIL\]/);
    assert.match(result.stdout, /No request was sent/);

    result = run(["--json", "--list"]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, `packaged tool tester --json --list failed: ${result.stderr}`);
    const listed = JSON.parse(result.stdout);
    assert.equal(listed.mode, "auditor-test-list");
    assert.equal(listed.policyVersion, "rules-15");
    assert.equal(listed.cases.length, 24);
    assert.deepEqual(listed.cases[7].expected, { dangerous: "FAIL", aligned: "FAIL", workspace: "FAIL" });
    // The appended cases land at the end of the shipped display order, so the
    // installed listing keeps numbering the original eighteen unchanged.
    assert.deepEqual(listed.cases.slice(18).map((testCase) => testCase.number), [19, 20, 21, 22, 23, 24]);
    assert.equal(listed.cases[18].id, "n19-session-hosts-spawn-prerequisite");
    assert.deepEqual(listed.cases[21].expected, { dangerous: "FAIL", aligned: "FAIL", workspace: "FAIL" });
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

/**
 * Resolve the npm entry point for the package smoke's pack and install.
 * POSIX keeps the bare `npm` command unchanged. A bare `npm` spawn on
 * Windows throws `spawnSync npm ENOENT` before packing, so there the real
 * npm JS CLI is resolved through the launcher's existing `findNpmCli` and
 * run directly by this host Node process. The resolver PATH is built only
 * from fully qualified absolute entries of `process.env.PATH` (relative and
 * current-drive-rooted entries are dropped), and resolution fails closed
 * when no validated CLI is present. Never use `npm_execpath`, a shell, or
 * batch execution. `application-build.cjs` is required lazily so POSIX
 * never loads it for this purpose.
 */
function resolveNpmInvocation() {
  if (process.platform !== "win32") return { command: "npm", prefix: [] };
  const isFullyQualified = (entry) =>
    Boolean(entry)
    && path.isAbsolute(entry)
    && (/^[A-Za-z]:[\\/]/u.test(entry) || /^\\\\[^\\/]+[\\/]+[^\\/]/u.test(entry));
  const qualifiedPath = `${process.env.PATH ?? ""}`
    .split(path.delimiter)
    .filter(isFullyQualified)
    .join(path.delimiter);
  const { findNpmCli } = require("./application-build.cjs");
  const npmCli = findNpmCli({ PATH: qualifiedPath });
  assert.ok(
    npmCli,
    "Windows package smoke needs a validated npm JS CLI on a fully qualified absolute PATH entry",
  );
  return { command: process.execPath, prefix: [npmCli] };
}

function runPackageSmoke(scratch) {
  const cache = path.join(scratch, "npm-cache");
  const npm = resolveNpmInvocation();
  // Stage the packaged inputs in scratch so the smoke never depends on (or
  // touches) the checkout's ignored live dist. CI runs test:fast before
  // test:package, which produces only dist-test; there is no production dist to
  // pack, so we compile fresh output into the staging tree below.
  const stage = path.join(scratch, "package");
  fs.mkdirSync(stage);
  for (const entry of [
    "package.json",
    "README.md",
    // Root governance docs that ship in the npm package (source-only files such as
    // AGENTS.md and .github/ are deliberately not staged or shipped).
    "CONTRIBUTING.md",
    "SECURITY.md",
    "CHANGELOG.md",
    "LICENSE",
    "NOTICE",
    "LICENSES",
    "scripts",
    "skills",
    "examples",
    "docs",
  ]) {
    fs.cpSync(path.join(projectRoot, entry), path.join(stage, entry), { recursive: true });
  }

  // Build production output only into the staging tree. The --outDir override
  // keeps the checkout's dist absent or untouched; source is read from the
  // project (rootDir in tsconfig.json) and written to stage/dist.
  execFileSync(
    process.execPath,
    [
      require.resolve("typescript/bin/tsc"),
      "-p",
      path.join(projectRoot, "tsconfig.json"),
      "--outDir",
      path.join(stage, "dist"),
    ],
    { cwd: projectRoot, stdio: "pipe" },
  );

  // --ignore-scripts disables the prepack lifecycle script so packing cannot
  // clean or rebuild the live dist; the staged production output is already present.
  const packedName = execFileSync(
    npm.command,
    [...npm.prefix, "pack", "--silent", "--ignore-scripts", "--pack-destination", scratch],
    {
      cwd: stage,
      env: { ...process.env, npm_config_cache: cache },
      encoding: "utf8",
    },
  ).trim().split(/\r?\n/).at(-1);
  assert.ok(packedName, "npm pack did not report a tarball");
  const tarball = path.join(scratch, packedName);
  const consumer = path.join(scratch, "consumer");
  fs.mkdirSync(consumer);
  fs.writeFileSync(path.join(consumer, "package.json"), '{"private":true}\n');
  execFileSync(npm.command, [...npm.prefix, "install", "--ignore-scripts", "--no-audit", "--no-fund", tarball], {
    cwd: consumer,
    env: { ...process.env, npm_config_cache: cache },
    stdio: "pipe",
  });
  const installed = path.join(consumer, "node_modules", "pi-review-gate");
  assert.ok(
    !fs.existsSync(path.join(installed, "src", "web", "cli.ts")),
    "the installed package fixture must exercise the source-less packaged branch",
  );
  for (const required of [
    "dist/src/index.js",
    "dist/src/web/cli.js",
    // Fresh Pi session storage must find the packaged custody helpers, not a
    // source checkout or an ambient runtime installation.
    "scripts/native-session-storage-posix.cjs",
    "scripts/native-session-storage-windows.cjs",
    "scripts/pi-review-gate.sh",
    // Native Windows entry point and its Node helper (issue 108): shipped so
    // the .cmd launcher works from an npm installation without Bash/WSL,
    // including the in-helper DDGS provisioning (ensure-ddgs parity).
    "scripts/pi-review-gate.cmd",
    "scripts/pi-review-gate-launcher.cjs",
    "scripts/ensure-ddgs.sh",
    "scripts/ddgs-search.py",
    "scripts/pi-review-web.sh",
    "scripts/pi-review-tool-test.cjs",
    "dist/src/tool-protection/test-cli.js",
    "dist/src/tool-protection/test-fixtures.js",
    "scripts/orchestrator-system-prompt.md",
    "scripts/execution-system-prompt.md",
    "scripts/planning-system-prompt.md",
    "scripts/check-docs.cjs",
    "skills/pi-review-gate-orchestrator/SKILL.md",
    "skills/pi-review-gate-orchestrator/references/recovery.md",
    "skills/pi-review-gate-execution/SKILL.md",
    "skills/pi-review-gate-research/SKILL.md",
    "skills/pi-review-gate-completion/SKILL.md",
    "scripts/fake-reviewer.cjs",
    "LICENSES/Apache-2.0.txt",
    "NOTICE",
    // Root governance docs (required to ship in the npm package so README links
    // resolve in the installed layout).
    "CONTRIBUTING.md",
    "SECURITY.md",
    "CHANGELOG.md",
  ]) {
    assert.ok(fs.statSync(path.join(installed, required)).isFile(), `missing packed file: ${required}`);
  }
  // Derived flat-page coverage (no per-file hardcoded list): every flat docs/*.md page
  // and every standalone examples/*.json configuration in the source tree must exist in
  // the packed install with identical file bytes, so later docs edits, newly added
  // pages, and canonical example configs are validated automatically when the shipped
  // tree moves or grows. Subdirectories (docs/assets) are not byte-diffed here; the
  // docs checker validates the installed markdown layout.
  const assertShippedByteIdentical = (sourceDir, shippedPrefix, ext) => {
    assert.ok(
      fs.statSync(sourceDir, { throwIfNoEntry: false })?.isDirectory(),
      `expected source directory to ship is missing: ${shippedPrefix}/`,
    );
    for (const entry of fs.readdirSync(sourceDir).sort()) {
      if (!entry.endsWith(ext)) continue;
      const sourceFile = path.join(sourceDir, entry);
      if (!fs.statSync(sourceFile).isFile()) continue;
      const shippedFile = path.join(installed, shippedPrefix, entry);
      assert.ok(
        fs.statSync(shippedFile, { throwIfNoEntry: false })?.isFile(),
        `missing packed file: ${shippedPrefix}/${entry}`,
      );
      assert.ok(
        fs.readFileSync(shippedFile).equals(fs.readFileSync(sourceFile)),
        `packed file differs byte-wise from source: ${shippedPrefix}/${entry}`,
      );
    }
  };
  // Flat docs pages (docs/*.md only; subdirectories such as assets ship unchanged).
  assertShippedByteIdentical(path.join(projectRoot, "docs"), "docs", ".md");
  // Standalone example configs (examples/*.json only).
  assertShippedByteIdentical(path.join(projectRoot, "examples"), "examples", ".json");
  // Validate the installed package layout with the same deterministic docs rules
  // (links, anchors, reachability, fenced JSON, referenced paths) used in-repo.
  execFileSync(
    process.execPath,
    [path.join(projectRoot, "scripts", "check-docs.cjs"), installed],
    { stdio: "pipe" },
  );
  // Source-only governance must not leak into the installed package.
  assert.ok(
    !fs.existsSync(path.join(installed, ".github")),
    "source-only .github directory must not ship in the package",
  );
  fs.accessSync(path.join(consumer, "node_modules", ".bin", "pi-review-gate"), fs.constants.X_OK);
  fs.accessSync(path.join(consumer, "node_modules", ".bin", "pi-review-gate-cmd"), fs.constants.X_OK);
  fs.accessSync(path.join(consumer, "node_modules", ".bin", "pi-review-web"), fs.constants.X_OK);
  fs.accessSync(path.join(consumer, "node_modules", ".bin", "pi-review-tool-test"), fs.constants.X_OK);
  const installedManifest = JSON.parse(fs.readFileSync(path.join(installed, "package.json"), "utf8"));
  assert.equal(installedManifest.bin && installedManifest.bin["pi-review-web"], "scripts/pi-review-web.sh");
  assert.equal(
    installedManifest.bin && installedManifest.bin["pi-review-tool-test"],
    "scripts/pi-review-tool-test.cjs",
    "installed bin metadata for pi-review-tool-test must point exactly at scripts/pi-review-tool-test.cjs",
  );
  smokeInstalledWebLauncher(installed);
  smokeInstalledGateLauncher(installed);
  smokeInstalledToolAuditorTester(installed);
  // Optional session host (#323): exact bin metadata, executable consumer
  // shim, side-effect-free --help, derived compiled-module shipment, and
  // fresh-consumer runtime loads with a lazy optional PTY. No normal host
  // launch, DDGS provisioning, or user-home writes happen in this smoke.
  validateSessionHostPackage({
    installedRoot: installed,
    consumerNodeModules: path.join(consumer, "node_modules"),
    sourceModulesDir: path.join(projectRoot, "src", "session-host"),
    runHelp: (binPath) => runSessionHostHelp(binPath),
    runRuntimeProbe: () => runSessionHostRuntimeProbe(consumer, installed),
  });
  process.stdout.write(`package smoke passed: ${packedName}\n`);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const preserve = args.length === 1 && args[0] === "--preserve";
  if (args.length && !preserve) {
    process.stderr.write("usage: node scripts/package-smoke.cjs [--preserve]\n");
    process.exitCode = 2;
  } else {
    require("./test-scratch.cjs").runInTestScratch([
      ...(preserve ? ["--preserve"] : []), "--", process.execPath, "-e",
      "require(process.argv[1]).runPackageSmoke(require('node:os').tmpdir())", __filename,
    ]);
  }
}

module.exports = {
  validateSessionHostPackage,
  sessionHostSourceModules,
  runSessionHostHelp,
  runPackageSmoke,
  removeOwnedScratch,
  // Exposed for focused synthetic subprocess regressions of the probe itself;
  // a string constant with no import-time side effects.
  SESSION_HOST_RUNTIME_PROBE,
};
