# Development

This page owns the build, test, static-check, and packaging workflows plus
launcher internals. CI lives in the repository's `.github/workflows/ci.yml`
(present only in the checkout, not shipped in the npm package). It runs the full
verification for pull requests and for every exact `main` SHA, the latter in its
own per-SHA concurrency group, and it never publishes. It calls the reusable
`.github/workflows/session-host-alpha.yml` (the native Windows session-host
acceptance matrix, `workflow_call` plus a targeted `workflow_dispatch` for one
commit, with no automatic `pull_request` or `push` trigger of its own), so its
nine verification legs run once per CI run. The numbered prerelease builder,
`.github/workflows/release.yml`, runs only on its daily schedule or a manual
`workflow_dispatch` from `main`. It folds pending `changes/<name>.md` fragments
onto a release branch and calls CI again on that exact folded commit, so all
nine verification legs gate each publication; see [Releases](releases.md).
Those reuse and dependency contracts are pinned by the source-level workflow
contract tests (`tests/ci-workflow.test.ts`,
`tests/session-host-windows-workflow.test.ts`); which required contexts a called
matrix contributes, and the repository ruleset that requires them, are confirmed
from a live run and the live ruleset rather than from these tests.

### Windows test coverage

Every test case a pull request adds or renames in the Node test suite
(`tests/*.test.ts`) runs in a Windows job (Windows launcher, Windows shell, or
the session-host alpha matrix). There are no exceptions; see [Windows tests](../CONTRIBUTING.md#windows-tests).

To add one, run its file in a step of a Windows job and record that run in the
checkout-only `.github/windows-test-coverage.json`. Prefer running the whole
file, so later cases in it are covered too. Otherwise list the exact
`--test-name-pattern` values. An entry records the job, the full-file run or its
patterns, any required opt-in such as
`PI_REVIEW_GATE_REQUIRE_WINDOWS_SESSION_HOST=1`, and required earlier steps.
Required native cases are bound to their exact titles.

`tests/ci-test-platform-manifest.test.ts` enforces this in the Verify jobs and
on Windows. On a pull request it compares the tested merge with its base and
fails when:

- an added or renamed case is not selected by a Windows run;
- a case starts to skip on Windows, or might;
- a case that ran on Windows no longer does;
- a new entry is marked as not running on Windows.

It reads cases and subtests from the source, through shared options, aliases of
`test`, suites, platform conditions around a declaration, and functions in the
same file that forward a title. A case with a computed title needs a full-file
run. A row added to the data a loop generates cases from is a new case. A row is
known by its key, or by the fields its title uses, or else by its first text;
rows without a name, and data built by a function, are compared as text. A skip
it cannot decide counts as a skip, unless it reads an opt-in variable that the
recorded Windows run sets. Options imported from a helper cannot be decided, so
write a platform condition in the test file itself. Cases with the same title in
one suite count as one, and one of them must run on Windows. To check a branch
locally, build the tests and set `WINDOWS_COVERAGE_BASE` to its merge base with
`main`.

The same file also fails when a Windows command adds a skip or only filter,
drops a declared filter or opt-in, changes a pinned prerequisite command, or
moves behind a job or step condition, and when a required native case is renamed
or commented out.

The comparison sees a skip at the first level of a test body, and an early
return there on Windows without an `assert`. It does not see one deeper inside,
an early return on a condition it cannot decide, a skip or subtest inside a
helper function, or cases and rows that come from an imported helper. Those
still need source review.

Entries have a class. **a** runs on Windows. **b** (Linux only) and **c** (skips
on Windows) record gaps from before this rule. They can only be removed or
become **a**, and neither class can be added.

## Repository layout

- `src/` — extension source. Notable areas: `src/execution/` (delegated execution and
  wave landing), `src/web/` (web tools), `src/adapters/` (reviewer/executor adapters),
  `src/apply-patch/` (V4A engine), `src/settings/`, `src/background-shell/`.
- `tests/` — Node test files compiled to `dist-test/`.
- `scripts/` — launcher, web CLI wrapper, DDGS provisioning, Playwright provisioning,
  package smoke, docs validation, fake reviewer, and the operating-mode prompt segments.
- `skills/pi-review-gate-orchestrator/`, `skills/pi-review-gate-execution/`,
  `skills/pi-review-gate-research/`, and `skills/pi-review-gate-completion/` —
  shipped skills refreshed by the launcher (orchestration with its recovery
  runbook, direct/delegated execution, read-only research, and completion
  handoff). The completion skill opts out of native automatic model invocation;
  the extension points to it only when completion guidance and notice
  availability are enabled and live authorized discovery exposes
  `YouShouldKnow`. Explicit `/skill:pi-review-gate-completion` use remains
  available.
- `examples/` — runnable JSON configs
  ([Getting started](getting-started.md#minimal-configuration)).
- `docs/` — this documentation tree.
- Root policy docs: `AGENTS.md` (agent orientation),
  [CONTRIBUTING](../CONTRIBUTING.md), [SECURITY](../SECURITY.md), and
  [CHANGELOG](../CHANGELOG.md). The last three ship in the npm package;
  `AGENTS.md` is source-only.
- `.github/` — issue/PR templates, CODEOWNERS, and external review guidance
  (source-only governance; not shipped in the npm package).

## Build and test commands

```bash
npm install              # install dependencies (downloads Chromium unless skipped)
npm run build:test       # compile tests to dist-test/ without touching the live dist/
npm run test:run         # full compiled test suite, several test files at once
npm run test:scratch     # alias for test:run
npm run test:scratch:preserve # same full suite, retaining that scratch root for evidence
npm run test:run:serial  # full serial fallback after npm run build:test, for resource- or ordering-sensitive diagnosis
npm test                 # build + full suite; rebuilds the live dist/, so reserve it for CI or an explicitly owned isolated build
npm run test:fast        # short pure/unit development loop
npm run test:integration # delegates to npm test; rebuilds the live dist/
npm run test:execution   # serial background-controller, recovery, pool, session, tool-contract tier
npm run test:serial      # build + serial suite; rebuilds the live dist/, so reserve it for CI or an explicitly owned isolated build
npm run check:static     # tsc --noEmit, shellcheck, and docs validation
npm run test:package     # stage+build in scratch, npm pack, install-into-consumer smoke
```

The complete suite (`npm run test:run`) runs several test files at once: three
quarters of the logical CPUs, at least 4 and at most 12. Set
`PI_TEST_CONCURRENCY` to another number for a smaller or larger load, such as 4
to compare with an earlier timing. CI sets its own fixed number.

### Disposable test scratch root

`npm run test:run` and the fast, execution, and serial npm test commands use
one fresh private root under the host temporary directory, exported to the
run as `TMPDIR`/`TEMP`/`TMP` (and `PI_TEST_SCRATCH_ROOT` for fixtures that
redirect their checkout-local allocations). When the run finishes — passing,
failing, or failing partway through setup — the runner removes that exact root,
whose device/inode identity and canonical path it recorded at creation.
Failures and diagnostics print before cleanup. A replaced root, a symlinked
ancestor, removal failure, or a fixture's unresolved cleanup refusal retains the
root and keeps the verification failing instead of erasing the original
failure. An interrupted child is not assumed settled and is retained. Symlinks
are never followed during removal. The root prefix is deliberately short, and
the POSIX native Main legs allocate their scratch beside the invocation root, so
the 103-byte macOS broker-socket budget is unaffected.

The runner also makes each Git launch cheaper. It sets `GIT_CONFIG_SYSTEM` to a
file in the scratch root that includes the installed system configuration and
turns off automatic maintenance, which disposable repositories never need. If
`GIT_CONFIG_SYSTEM` or `GIT_CONFIG_NOSYSTEM` is already set, it leaves both
alone. On Windows it also puts the real `git.exe` ahead of the `cmd\git.exe`
launcher on `PATH`, which saves one process per call.

On Windows, production starts a new PowerShell process for every permission check
on a private file or folder. A test file that makes many of them can call
`shareWindowsAclHelper()` from `tests/helpers/shared-windows-acl-helper.ts` to send
the same scripts and requests to one PowerShell process instead. The checks stay
real. The permission helper's own tests keep the production route, and
`useOneShotAclHelper(t)` returns a single case to it. Each protected area keeps at
least one case or file on that route.
`tests/shared-windows-acl-helper.test.ts` checks that both routes answer the same.

`npm run test:scratch:preserve` is the same run with the filesystem root retained
and its path reported. The runner also passes its preservation choice to fixtures
that dispose of their own scratch. Preservation skips deletion, not refusal
checks. The runner waits for the command and its output pipes to close;
fixtures still settle their own children and handles. A failed assertion is not a retention
reason: fixtures remove their disposable scratch after a pass or fail once owned
settlement and filesystem ownership are confirmed, and retain only for explicit
preservation or unconfirmed/unsafe cleanup (with the reason and original
failure visible). For a one-off command, invoke the
runner directly: `node scripts/test-scratch.cjs [--preserve] -- <command>`.
A nested invocation is refused before allocation when its inherited temp base
lies inside the enclosing invocation root, so an inner `--preserve` or refusal
cannot be deleted by the outer runner. A synchronous launch rejection runs the
same ownership-checked finalizer, so an allocated root is not stranded.

A strict fixture that cannot resolve ownership, or cannot confirm settlement of
its owned children/handles, records an independent entry under
`.pi-test-scratch-refusals/` at the top of the root. The runner then retains the
root and fails instead of overriding the refusal. Entries are independent, so a
test that deliberately triggers and resolves its own synthetic refusal cannot
clear another fixture's unresolved one.

Unwrapped runs still allocate the native-host launch, review checkpoint, and
settings-menu fixtures outside the checkout: they fall back to a validated OS
temporary base. Two repository-relative review baseline tests also use that
external base so their embedded repositories cannot appear in the development
checkout during capture. When wrapped, these tests allocate in the invocation
root. The settings-menu, native-host launch, and review checkpoint fixtures
clean up after direct and wrapped runs, including partial setup. Use
`PI_TEST_SCRATCH_PRESERVE=1` for direct runs of these fixtures or `--preserve`
when wrapped to retain their reported external paths without skipping ownership
or settlement checks. Other checkout-local fixtures (including ones that need
checkout `node_modules` resolution or checkout-relative Git behavior) are not
removed by the wrapper.

`npm run test:package` uses the same runner for its staging and consumer trees.
Use `npm run test:package -- --preserve` to retain that scratch. Run these npm
commands directly, not inside another scratch invocation. Direct `node --test`
commands, including the full CI command with its own diagnostics, do not use
the wrapper automatically. The POSIX native Main legs allocate their
strict-policy scratch beside the
invocation root, never inside it. The opt-in Windows Main, source-launcher,
Resume, reader, network, and console-probe witnesses use `createWindowsHarnessRoot()`
under checkout-local `node_modules/.winmain/`, which the wrapper does not clean.
The Windows alpha matrix runs all six, with separate Resume and console-probe
steps. Main, Resume, and both source-launcher legs retain their witness trees even on success.
The reader, network, and console-probe teardown hooks remove their trees on
success and report retained evidence on failure. Setup can fail before a hook
is registered. A retained Main, Resume, or launcher tree alone therefore does not
indicate a settlement failure.
The native external-editor witness keeps its
edit fixture in its own private temporary root so an interrupted edit cannot
leave its prompt in shared temp. Native Main's skipped shutdown cases allocate
no scratch; the
synthetic background-counts path-contract case disposes of its own entries.

The POSIX source-launcher and native Main row-lifecycle witnesses allocate
short sibling roots. They remove their own trees after positive settlement and
ownership checks, including on assertion failure. Explicit preservation names
each retained root, and an unresolved cleanup refusal fails the run. If writing
a setup file fails, teardown can remove the partial file only after its
descriptor closes and its identity still matches. If driver construction fails
after spawn, teardown waits for the exact outer PTY under a deadline. Its exit
alone cannot confirm descendant settlement, so the witness tree stays in place.

The native background-shell steering witness, process-backed Pi child-teardown
fixtures, POSIX and Windows native CLI PTY fixtures, and live evidence-settings
sandbox also allocate in the sibling base and keep their individual settlement and
retention policies. The #412 scenario fixtures and native
network copy/trust/Saved-Main fixtures also allocate there; each keeps its own
teardown and socket-budget behavior. The native human-actions fixture registers a
refusal before startup and clears it only after its settlement check and
disposal succeed.
Plain POSIX native Main runs use the validated external base and reject a
checkout-local temporary root before allocating. The Windows copier contract,
application preparation and cleanup-probe, managed generation, session-host
entrypoint, and error-row manager fixtures allocate private external roots and
perform their own cleanup in both direct and wrapped runs. Their preservation
mode reports the retained roots after settlement. Other fixtures still
allocate inside the checkout, especially package-resolution and cache fixtures
under `node_modules` and `__dirname` fixtures under `dist-test/tests`; the
invocation runner does not remove those or ordinary build outputs and caches.

### Development prerequisites

- **Node.js at or above its release line's security floor, and npm:** 22.23.5 or
  newer on Node 22, 24.22.3 or newer on Node 24, or 26.13.1 or newer on Node 26
  (see [Node.js security floors](getting-started.md#nodejs-security-floors)).
  The `verify` matrix runs each line's exact floor through the same stages, as
  the checks **Verify (Node 22)**, **Verify (Node 24)**, and **Verify
  (Node 26)**. The Linux full suite, the Windows shell job, and the release
  builder use Node 24.22.3. The Windows launcher job runs Node 22.23.5 as
  **Windows launcher (Node 22)**. The Windows session-host acceptance matrix
  (`session-host-alpha.yml`) runs Node 22.23.5 and 24.22.3 and emits the stable
  check names **Windows session host alpha (Node 22)** and **Windows session
  host alpha (Node 24)**, which CI's read-only caller contributes as the
  qualified contexts **Session host alpha matrix / Windows session host alpha
  (Node 22)** and **Session host alpha matrix / Windows session host alpha
  (Node 24)**. Do not run checks with a Node below its line's floor, and do not
  take earlier CI runs on Node 22.19.0 or 24.x as patched-runtime evidence.
  Each check name comes from a stable per-major label that the matrix pairs
  explicitly with that line's exact pinned runtime, so raising a line's patch or
  minor floor changes only the pin: the required-check names, and therefore the
  ruleset, stay unchanged, and `actions/setup-node` logs the exact version each
  leg installed. Adding or dropping a supported major stays a separate support
  decision that does rename checks and needs its own coordinated ruleset
  change.
  The native macOS job contributes one further stable context,
  **macOS native validation (Node 24)** (Node 24.22.3 — the same patched Node 24
  floor as the Linux full suite and the Windows shell job, so a floor bump inside
  the line never renames it). The nine stable names — **Verify (Node 22)**,
  **Verify (Node 24)**, **Verify (Node 26)**, **Full suite (Node 24)**,
  **Windows launcher (Node 22)**, **Windows shell (Node 24)**, **Session host
  alpha matrix / Windows session host alpha (Node 22)**, **Session host alpha
  matrix / Windows session host alpha (Node 24)**, and **macOS native validation
  (Node 24)** — are the existing check names, kept unchanged by the release
  branch protocol (#898). That rollout requires no ruleset change: neither the
  workflows nor this page change live branch settings, and the only optional
  later change is the strict up-to-date toggle described in
  [CONTRIBUTING.md](../CONTRIBUTING.md#review-and-approvals). (Historically, a
  one-time migration from version-named checks such as **Verify (Node 22.23.4)**
  to these per-major names needed a coordinated ruleset update; that migration
  is not part of this rollout.) Every job runs unconditionally on each enforced
  trigger path, and the release workflow gates publication on all nine passing
  again for the exact folded release commit.
- **TypeScript and type definitions** arrive as ordinary `devDependencies` via
  `npm install`; the runtime dependencies (including Playwright, undici, and the
  HTML/PDF parsing stack) are ordinary npm packages.
- **A Git executable on `PATH`.** The delegated-execution, capture/landing,
  conflict, and recovery test tiers drive the real `git` binary (worktrees,
  private bare repositories, plumbing commands, and `git merge-file`), matching
  what the production code invokes.
- **`shellcheck` on `PATH`** for `npm run check:static`, which runs
  `node scripts/check-shell.cjs`: that stage enumerates the flat, non-hidden
  `scripts/*.sh` set itself and invokes `shellcheck` with an explicit argv and
  no shell, so the same stage works on native Windows (where `cmd.exe` never
  expands a glob) as on Linux, and it fails closed when `shellcheck` is missing
  or nothing matches. On Windows it reports findings as ShellCheck's UTF-8
  `json1` output (including locations and suggested fixes) to avoid the native
  TTY formatter's encoding failures. POSIX output is unchanged.
  `.gitattributes` pins `*.sh` to `eol=lf` so a Windows checkout with
  `core.autocrlf=true` cannot turn those scripts into CRLF files ShellCheck rejects.
- **Bash and Unix utilities** for launcher and background-process tests; some
  paths require `/bin/bash` and POSIX process-group behavior. These suites are
  not evidence of native Windows compatibility. **`tar` on `PATH`** is used to
  extract release packages by `scripts/release/packaging.cjs` and its
  verification tests.
- **Playwright's Chromium build** for the browser test tier. Install-time
  provisioning covers it; after a skipped install, run
  `npx playwright install chromium` (`--with-deps` adds Linux OS libraries, as
  the CI full-suite job does). Static checks, packaging smoke, the pure/unit and
  execution tiers, and the DDGS-mocked web-tool unit tests do not need Chromium
  — CI's fast job runs them with provisioning skipped entirely.
- **Optional: `PI_BROWSER_AGENT_RUNTIME`** pointing at an installed Pi
  agent-core 1.0.0-or-newer `dist/index.js` enables
  `tests/browser-native-error.test.ts` (CI uses the exact
  `@earendil-works/pi-agent-core@1.12.0`; the model stream is mocked, with no
  live model calls). Without it the test skips itself. See
  [Browser guide](browser.md#interactive-browser).
- **Optional: an installed Pi** (`@earendil-works/pi-coding-agent` plus its
  pi-tui peer, resolved from the node binary's install tree or the common global
  locations) enables the real-host tier of `tests/native-editor-bridge.test.ts`
  and the scheduled-workspace flow test: they drive the installed Pi's actual
  `CustomEditor` headlessly (Tab path completion, the fd-backed `@` picker,
  Ctrl+C clear, Ctrl+G external editing, image paste, Shift+Enter newlines,
  draft survival). Without a resolvable install those tests skip themselves; in
  an environment that has Pi, set `PI_REVIEW_GATE_REQUIRE_PI_HOST=1` to turn
  those skips into hard failures. The `@` picker test additionally needs `fd` on
  `PATH` and fails (rather than skipping) when the required-host gate is set and
  no finder is resolvable.
- **Test-only explicit paths (never shipped, never user-specific in tracked
  files):** Linux's full suite and the native Windows launcher job freshly
  install a locked `@earendil-works/pi-coding-agent@1.12.0` full runtime
  (manifests: `scripts/ci/pi-ui-runtime/`) into runner temp. This sits above the
  session host's minimum stable Pi CLI version (1.0.4); the Windows tier still
  covers its existing standalone command/RPC and child-launch behavior, not that
  helper. They export `PI_REVIEW_GATE_INSTALLED_AGENT` (the package root),
  `PI_REVIEW_GATE_INSTALLED_PI_BIN` (the installed executable directory),
  `PI_REVIEW_GATE_EXPECT_PI_VERSION=1.12.0`, and
  `PI_REVIEW_GATE_REQUIRE_PI_HOST=1` for required host coverage. The
  command-path smoke runs the installed `pi`/`pi.cmd`, checks its exact version,
  and verifies RPC and candidate registration without a provider call. Missing
  prerequisites fail, rather than skip. A separate generated simple
  managed-style wrapper exercises the same real runtime; it is not an official
  installer run. The same job compiles the review-gate candidate into the runner
  temp (`npx tsc -p tsconfig.json --outDir ...`) and exports
  `PI_REVIEW_GATE_CANDIDATE_ENTRY` for the live PTY smoke, and provisions `fd`
  (Ubuntu's `fd-find`, exposed as `fdfind`) exporting the resolved binary as
  `PI_REVIEW_GATE_FD` so the `@` test never depends on ambient `PATH` variance.
  Locally, set `PI_REVIEW_GATE_INSTALLED_AGENT` to any installed pi-coding-agent
  package root and `PI_REVIEW_GATE_CANDIDATE_ENTRY` to a built
  `dist/src/index.js` to enable the TUI smoke. For
  `tests/pi-installed-launch.test.ts`, use the matching Pi 1.12.0 install, set
  `PI_REVIEW_GATE_INSTALLED_PI_BIN` to its executable directory and
  `PI_REVIEW_GATE_EXPECT_PI_VERSION=1.12.0`; set the required-host gate to make
  missing prerequisites fail locally too.
- **Live PTY smoke (`tests/pi-tui-live-settings-smoke.test.ts`):** drives the
  built candidate inside a real Pi TUI on a real PTY through the public
  `pi --no-extensions --extension <candidate>` seam, under a throwaway sandbox
  (synthetic `HOME` with a minimal `review-gate.json`, a synthetic workspace
  with a `docs/` folder and a workspace-root fixture, a stub `$EDITOR`,
  allowlisted environment with no `PI_REVIEW_GATE_*` variables and no provider
  API keys — no model/API call is possible). The disposable Pi settings also
  suppress the first-run Radius intro on older runtimes that still play it.
  It walks `/review-settings` →
  Scheduled tasks → a task's workspace field and asserts, as screen-scraped
  observations: the native editor bridge hint line, the real first-Tab `docs/`
  list, a leading-`/` Workspace filesystem list (directory and file, no
  slash-command items), the real fd-backed recursive `@` picker (asserted on a
  workspace-root fixture only that picker can surface, frame-scoped so stale
  buffer content cannot satisfy it), Esc list-first semantics (text retention
  via a printable probe key), Ctrl+G external editing landing its content in the
  field, Enter staging the value into the task catalog, the reopen prefill, no
  field text leaking into the chat draft, no accidental chat/command submission,
  and the documented Ctrl+C-twice host exit. Every wait is time-bounded; the
  shared TypeScript PTY helper waits for the child it started to exit.
  On timeout it stops the owned process group on POSIX or closes the console
  on Windows. Locally the smoke skips when a prerequisite is missing;
  under `PI_REVIEW_GATE_REQUIRE_PI_HOST=1` (CI) a missing prerequisite is a hard
  failure. CI additionally links the checkout's `node_modules` and `scripts`
  into the disposable candidate directory (the compiled entry resolves
  dependencies with plain Node resolution and loads its mode prompts from the
  adjacent scripts directory; both are required outside the checkout).

  **Reported gaps (not faked):** the live smoke does not seed or decode an OS
  image clipboard or prove a pasted image's bytes were read by Pi. The
  installed-host scheduled-image test instead simulates Pi's native clipboard
  callback while exercising the real `CustomEditor` paste key handler, settings
  Save/Cancel, and managed-asset persistence. The live smoke also asserts
  nothing about a single-press Ctrl+C clear: a cleared editor row is only
  observable as an absence in the newest redraw fragment, and the probes (raw
  `\x03` and the Kitty-protocol CSI-u form `\x1b[99;5u`, in the main chat editor
  and in a bridge-opened field) could not reproduce it through that heuristic.
  The double Ctrl+C host exit IS asserted and proves the same `app.clear`
  handler ran — its first press calls the host's `clearEditor()`, its second
  exits — so the clear code path is exercised even though the cleared row is not
  screen-scraped. The bridge tiers exercise the editor-level Ctrl+C handler
  directly. To close the gap deterministically, assert the clear behaviourally:
  type `docs/` in the workspace field, press Ctrl+C once, then Enter — the empty
  value is rejected with the unique "Workspace must be a non-empty string."
  notice, and reopening shows no prefill.
- **Python in tests:** use Python only to test Python code or when Node
  cannot provide the behavior under test. Explain why in the test. Use
  `tests/helpers/test-pty.ts` for Pi terminal interaction and screen checks.
  The Main exit watcher needs kernel events for a process it did not spawn.
  The POSIX raw editor recorder must run outside Node to prove the bytes
  reach a non-Node editor without a JavaScript shim.
- **`python3`** is required by the native macOS Main tests for their kernel
  process-exit observer (see [Native macOS legs](#native-macos-legs-685)). DDGS
  interactions are mocked in the suite. In the runtime, Python is used only by
  `WebSearch` — launch-time venv creation/validation via `scripts/ensure-ddgs.sh`
  plus one Python process per search (`src/web/network.ts`).

In a working checkout, compile with `npm run build:test` and then run `npm run
test:run`: that covers the process, Git, filesystem, and end-to-end tiers before
finalizing a phase without touching the live `dist/`. `npm test` (and
`npm run test:integration`, which delegates to it) also rebuilds the live
`dist/`, so reserve both for CI or an explicitly owned isolated build. Use
`npm run test:fast` for the short pure/unit development loop. Use
`npm run test:execution` for the serial background-controller, recovery, pool,
session, and tool-contract tier. For diagnosing resource-sensitive or
ordering-sensitive failures, use the full serial fallback: `npm run build:test`
followed by `npm run test:run:serial`. `npm run test:serial` rebuilds the live
`dist/`, so reserve it for CI or an explicitly owned isolated build.

`npm run test:package` runs `scripts/package-smoke.cjs`: it compiles production
output into a scratch staging tree without touching live `dist`, packs that tree
with lifecycle scripts disabled, installs the tarball into a scratch consumer,
asserts that required files (including the public `docs/` tree) are present,
checks that the `pi-review-gate` bin is executable, requires every actual flat
`docs/*.md` page and standalone `examples/*.json` configuration in the source
tree to install byte-identically into the packaged tarball (derived coverage
with no hardcoded file list, so newly added pages and example configs are
validated automatically when the shipped tree moves or grows), and runs the
deterministic docs validation against the installed package layout.

The focused shipped-config tests (`tests/example-configs.test.ts`) normalize the shipped
standalone example configs and the runnable JSON blocks in the documentation through the
production strict validator and check intended reviewer selections/resolution and worker
routes using hermetic fixtures, without invoking providers or reviewer/executor commands.

### Native macOS legs (#685)

Some existing legs are macOS-only by construction and therefore skip in the
existing Linux/Windows jobs: the real-native-Main / real-PTY / real-Pi legs (the shared
`tests/helpers/session-host-native-main-harness.ts` and its Saved-conversation
variant skip any non-darwin host before their other gates), the real
extended-ACL proofs in `tests/session-host-storage-protection.test.ts` and
`tests/session-host-peer-state-permissions.test.ts`, and the three
`chflags uchg`/`nouchg` transient-`EPERM` legs in
`tests/temp-file-cleanup.test.ts`. CI now runs exactly those existing compiled
cases on a native hosted macOS runner in one job, `macos-native`, reported as
**macOS native validation (Node 24)**. It preserves the existing runtime
assertions and changes no product behavior or live machine configuration.

The job reuses the existing commands, assertions, and prerequisites: the exact
locked `@earendil-works/pi-coding-agent@1.12.0` runtime from
`scripts/ci/pi-ui-runtime/` installed into runner temp (the same canonical
manifest and convention as the Linux full suite — never a second version
manifest), the exported `PI_REVIEW_GATE_INSTALLED_AGENT`,
`PI_REVIEW_GATE_INSTALLED_PI_BIN`, and `PI_REVIEW_GATE_EXPECT_PI_VERSION` pins,
and `npm run build:test`. It provisions no Chromium, no `fd`, no agent-core
fixture, and no candidate build (the harness compiles its own candidate into
per-case scratch), and it runs no full or broad tier. Before any case runs it
fails closed on a prerequisite check: an actual Darwin host, a `python3` whose
kqueue can register `EVFILT_PROC`/`NOTE_EXIT` (the owned-PID exit observer is
spawned as bare `python3` from `PATH`), `/usr/bin/vim`, and `chmod` plus
`chflags`. Each real-Main test step sets `PI_REVIEW_GATE_REQUIRE_PI_HOST=1` (the
Saved-conversation steps also set `PI_REVIEW_GATE_REQUIRE_SAVED_SESSION_HOST=1`,
which no other workflow sets), so a missing pin, Node floor, or PTY dependency is
a hard failure rather than the harnesses' ordinary local skip; the filesystem
steps need no Pi host and rely on that prerequisite gate instead. The non-darwin
platform skips themselves stay exactly as written, which is what keeps the Linux
and Windows legs skipping honestly. `PI_REVIEW_GATE_RUNTIME_ROLE` and
`PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG` stay unset, as in every other job.

After `npm ci` and `npm run build:test` on a macOS host at its floor, the same
commands run locally (each leg keeps its own unchanged 8-minute internal bound).
Locally a missing prerequisite skips that leg; export
`PI_REVIEW_GATE_REQUIRE_PI_HOST=1` (and
`PI_REVIEW_GATE_REQUIRE_SAVED_SESSION_HOST=1` for the Saved files) to make it
fail, which is what CI always does:

```sh
node --test --test-concurrency=1 \
  dist-test/tests/session-host-native-main.test.js \
  dist-test/tests/session-host-native-main-lifecycle.test.js \
  dist-test/tests/session-host-native-main-notice.test.js

PI_REVIEW_GATE_REQUIRE_PI_HOST=1 PI_REVIEW_GATE_REQUIRE_SAVED_SESSION_HOST=1 \
  node --test --test-concurrency=1 \
  dist-test/tests/session-host-native-saved-main.test.js \
  dist-test/tests/session-host-native-resume-tasks.test.js

node --test --test-concurrency=1 \
  dist-test/tests/session-host-native-cli-main-pty.test.js \
  dist-test/tests/session-host-native-images.test.js \
  dist-test/tests/session-host-native-external-editor.test.js \
  dist-test/tests/session-host-native-background-counts.test.js

node --test --test-concurrency=1 --test-name-pattern='\(macOS\):' \
  dist-test/tests/session-host-storage-protection.test.js \
  dist-test/tests/session-host-peer-state-permissions.test.js

node --test --test-concurrency=1 \
  --test-name-pattern='^(?:retries transient EPERM until the handle is released, then deletes|fails with the original error when the contention persists past the budget|does not fail a passing body over transient contention)$' \
  dist-test/tests/temp-file-cleanup.test.js
```

With the installed-Pi pins exported, those five commands execute the
macOS-only real-Main/PTY legs and the 17 native filesystem legs (10 real
extended-ACL proofs in storage protection, 4 in peer-state permissions, and 3
`chflags` contention legs). The ACL selector is deliberately narrower than a bare
`macOS`: it selects the `(macOS):`-marked real-ACL cases only, and leaves the
pure `macOS ACL fixture comparison: …` cases — which already run on every host in
the Linux full suite — out of it. The `chflags` selector is anchored to the three
exact case names for the same reason.

**Evidence limits, stated honestly:** this runs on a GitHub-hosted virtual macOS
runner under a hosted PTY, so it provides evidence of the hosted PTY/headless behavior of
those existing legs on native macOS only. It is not a physical-terminal,
live-provider-CLI, live-model, or cross-machine certification, and it changes no
existing manual check. A Linux or Windows run of these files is a skip, never
native evidence; the workflow contract tests (`tests/ci-workflow.test.ts`) pin the
job's shape, gates, and selection, not any case's pass status.

### Human subtask action notices (#215)

After `npm run build:test`, `tests/human-action-notices.test.ts` covers the registered
human add/steer command paths with real controller persistence and worker completion,
recording the host send boundary (not a native model observation). The separate
`tests/pi-native-human-actions.test.ts`, with the installed-Pi and scratch candidate
environment above, drives actual slash commands over native RPC. Its local scripted
provider observes immediate-add idle wake and busy-parent add, explicit steer, and
picker/input steer in model contexts before natural stop, with an in-flight command
finishing normally. It uses no provider credentials or external model; this POSIX
headless evidence is not a physical-terminal, live-provider, or Windows result.

### SessionSpawn long-prompt acceptance (#447)

The focused cases in `tests/session-host-spawn-tool.test.ts` and
`tests/session-host-spawn-protocol.test.ts`, together with the reporter, broker,
manager, and startup-request tests, cover the registered schema, authenticated
payload transfer, exact text preservation, rejection, and no-retry behavior.
Controlled IPC or mocked PTYs are not native launch evidence.

With the installed-Pi and scratch candidate environment described above, run:

```sh
npm run build:test
node --test --test-name-pattern='real registered SessionSpawn delivers' dist-test/tests/session-host-native-backend.test.js
```

That POSIX-only case uses real installed Pi processes and the production
manager's native launch path, with a scripted local faux provider (no
credentials or external provider requests). Its parent calls the candidate's
actual registered `SessionSpawn` tool with a synthetic structured handoff larger
than both 8,192 characters and 128 KiB, a short prompt, an invalid empty
prompt and an explicit clone into an occupied fixture. The last request must
reach Git on the owner through the routed tool and return a clone failure.
The test checks exact JSON-string digests and lengths in the native children's
first model contexts, separate native conversation identities, exactly one child
per valid request, no child for the invalid request, and small startup
environments. Fixtures use owned synthetic homes, workspaces, agent state and
IPC, and teardown requires positive owned-process exits before removal. This is
headless native process/TUI evidence, not physical-terminal focus observation,
native Windows certification, or a live-provider context-limit test.

### Workspace cloning (#857)

After `npm run build:test`, run the following focused integration checks.

```sh
node scripts/test-scratch.cjs -- node --test --test-concurrency=1 \
  dist-test/tests/session-host-create-workspace.test.js \
  dist-test/tests/session-host-workspace-clone.test.js \
  dist-test/tests/session-host-new-form-clone-workspace.test.js \
  dist-test/tests/session-host-network-roster-clone-workspace.test.js \
  dist-test/tests/session-host-spawn-clone-contract.test.js \
  dist-test/tests/session-host-spawn-routing-main.test.js \
  dist-test/tests/session-host-native-cli-instances.test.js \
  dist-test/tests/session-host-native-mcp-lane-instances.test.js
```

The manager suite uses real Git and a disposable loopback HTTPS repository
with its own certificate and Git configuration. The Windows shell and macOS
native jobs select that case too. It checks the destination, checkout, working
directory and `PWD` with synthetic provider children. The managed lane tests
exercise the owner-side Claude and Codex delegates with simulated calls.
For the registered Pi path use the native handoff command above. Run
`./gradlew :client-core:test` in `android/` for the Android protocol and state
tests. On a disposable Android device or emulator, run the
`CloneWorkspaceDialogComponentTest` and `CloneWorkspaceControllerComponentTest`
instrumentation classes for form input, remote routing and failure handling.

### Routed SessionSpawn, SessionHosts, and native session choices (#493)

After `npm run build:test`, the focused checks for the three-kind `SessionSpawn`
selectors, the `SessionHosts` snapshot, the paired-host spawn exchange, the
native-availability description, the default-target-only session choices and
legacy-target restoration, and the native file-backed initial request are:

```sh
node --test dist-test/tests/session-host-spawn-tool.test.js \
  dist-test/tests/session-host-spawn-protocol.test.js \
  dist-test/tests/session-host-hosts-discovery.test.js \
  dist-test/tests/session-host-spawn-routing-main.test.js \
  dist-test/tests/session-host-network-roster-bridge-spawn.test.js \
  dist-test/tests/session-host-network-roster-bridge-native.test.js \
  dist-test/tests/session-host-network-peer-coordinator-native-create.test.js \
  dist-test/tests/session-host-native-initial-prompt.test.js \
  dist-test/tests/session-host-native-spawn-instances.test.js \
  dist-test/tests/session-host-native-cli-launch.test.js \
  dist-test/tests/session-host-roster-main.test.js \
  dist-test/tests/session-host-broker.test.js \
  dist-test/tests/session-host-reporter.test.js
```

The Android client's NEW-session provider projection is covered by the
client-core `CreateProviderSelectionTest` and the related create-controller
component tests.

These are component and protocol controls: in-memory or loopback channels,
scripted coordinators, synthetic managers, and synthetic or mocked provider
children. They do not show a real provider reading the staged prompt file or
completing a request. To observe a native `SessionSpawn` by hand, use an owned
inactive stage as described in
[Trying one in an owned inactive stage](native-sidebar-agents.md#trying-one-in-an-owned-inactive-stage),
ask a hosted Pi child to call `SessionHosts` and then `SessionSpawn` with
`kind` `claude` or `codex` and an existing workspace, and watch the new row: the
provider's first message is the generated read-this-file instruction, not the
verbatim prompt, and the provider's own file-read and approval prompts are yours
to answer. Isolated Linux probes with genuine Claude Code 2.1.327 and Codex CLI
0.169.0 TUIs in a real PTY, against a loopback mock model endpoint, observed the
exact generated startup instruction; they did not show the full original prompt
in the first model context, a real model reading or completing the request,
cross-machine operation, a physical terminal, or macOS or Windows behavior, and
some probes could load a repository instruction file from an ancestor directory,
so they are not an isolation certification. Test presence alone does not establish
a passing run, full-suite/CI success, Android device acceptance, or release
approval.

### Fullscreen popup pointer-input verification (#431, #436)

`tests/user-question-mouse-host.test.ts` drives the production shared-popup
registration and factory through the installed Pi's real `TuiAltScreen` mouse
dispatch: synthetic SGR (1006) cell-coordinate packets enter the terminal input
callback, so Pi's own parser, overlay hit test, press capture, drag tracking,
click synthesis, native selection, and clipboard seam decide what happens — the
extension's own handler is never called directly. It asserts the text the host's
public `copyActiveSelectionToClipboard()` actually resolves from its own visible
screen, with `copyOnSelect` off and a recording `copySelection` seam, so no OS
clipboard is touched. The same file sends the configured explicit-copy bytes
through that same production path — `registerUserQuestions` → shortcut handler →
real `TuiAltScreen` overlay dispatch — and asserts Pi's own `app.message.copy`
binding (Ctrl+X by default, live-remappable through `keybindings.json`) copies
the visible selection once and only while a fullscreen selection is live, that
the release itself copies nothing with copy-on-select off, that no hidden
transcript text is copied, that a transcript selection inherited from before the
popup opened is dropped at popup entry and never copied (a fresh popup selection
then still copies), that no selection leaves the key with the existing
editor/navigation behavior, and that a rejected clipboard seam is swallowed
without closing the popup. The boundary is headless: this proves the dispatch
the installed runtime performs for given bytes, not which bytes a particular
physical terminal emits, and it does not exercise `InteractiveMode`, the
session-host pane-forwarding path, or an OS-level selection/paste.

Manual check on a real terminal: open the popup with Ctrl+Alt+Up, drag with the
left button across the question/notice body or context, and release. With Pi's
`fullscreenCopyOnSelect` setting enabled (the default) Pi's own clipboard path
copies the selection on release, and it can be pasted outside Pi; the selection
is Pi-managed rather than terminal-owned, so the terminal's own copy gesture
copies nothing on its own. With copy-on-select off nothing is copied on release;
press Pi's configured copy shortcut (**Ctrl+X** by default, or your
`keybindings.json` remap) to copy the visible selection through Pi's own
fullscreen-selection path, without closing the popup or changing the setting.
Opening the popup clears a selection made before it opened, so the shortcut only
ever copies a selection made over the visible popup. Confirm that a press on a
drawn menu entry highlights it and a completed click runs its action, while a
body-originated drag that crosses or releases over an action never runs it.
`tests/session-host-main.test.ts` separately covers the session-host authority
this relies on: only an initial left press above a pane can activate a row, so
stray drag or release packets outside the popup cannot switch sessions or
trigger a deliberate action.

Wheel scrolling of the shared popup (#413) is covered in
`tests/user-question-mouse-host.test.ts` and
`tests/user-question-native-popup.test.ts`, through the installed runtime's own
wheel parser: synthetic SGR wheel reports (including the Alt-modifier report)
enter the terminal input callback and the assertions read the composited screen.
They pin the pointer contract: a report whose cell is inside the popup's own
drawn rectangle — body text, a menu item, a rule, a padding row, or the fixed
hint row — scrolls the popup's single viewport and is consumed there, so the
live transcript rows around the popup do not move at all, including at the start
and end bounds, on content that fits without scrolling, and while the native
free-text editor is active (the draft stays intact and editable). A report the
popup consumes also retires a menu press it captured earlier, so the release and
synthesized click that follow activate nothing on rows that moved under the held
pointer or that a clamped bound left in place, while a fresh deliberate click
still acts. A report outside that rectangle keeps Pi's ordinary routing: the
conversation viewport moves and the popup keeps its own scroll position; after
the popup closes the same cell's wheel belongs to Pi again, and a reopened popup
owns the wheel with its own fresh geometry. The Alt report shows the popup
following the step the host supplied instead of a step of its own, and a wheel
report undone by one shipped Shift+Alt+Up press reproduces the earlier frame
exactly, which is the witness that keyboard paging and the wheel share one
viewport rather than two scroll positions.

Manual wheel check on a real terminal: with the popup open, put the pointer over
the popup and turn the wheel — the popup's content scrolls while the
conversation around it stays put — then move the pointer outside the popup and
scroll: the conversation scrolls instead and the popup holds its position.
Closing and reopening the popup restores the same behavior. The keyboard path
(**Shift+Option+Up/Down** on macOS, or Ctrl+Alt+PageUp/PageDown) is unchanged
and is the only popup scroll path in regular mode, where the terminal keeps the
wheel and its scrollback. No physical-terminal wheel acceptance has been
recorded for this behavior: the automated coverage is headless synthetic SGR
reports, which prove the dispatch the installed runtime performs for given
bytes, not which bytes a particular terminal emits.

### Native SSH clipboard routing (#466)

After `npm run build:test`, the focused controls are:

```sh
node --test dist-test/tests/session-host-native-cli-copy.test.js \
  dist-test/tests/session-host-terminal.test.js \
  dist-test/tests/session-host-input.test.js \
  dist-test/tests/session-host-main.test.js \
  dist-test/tests/session-host-terminal-diagnostics.test.js \
  dist-test/tests/session-host-terminal-diagnostics-log.test.js \
  dist-test/tests/session-host-reporter.test.js \
  dist-test/tests/user-question-mouse-host.test.js
```

These controls cover the capture itself: exactly one standard
clipboard-selection field and one payload on the row's own surface, a clipboard
query refused outright, and canonical-base64 UTF-8 text inside the
100,000-character bound accepted whole while binary, empty, malformed, or
over-bound payloads are refused with nothing truncated and no control sequence
re-emitted. They cover last-input attribution — owner-local input routes to the
owner's own terminal under the live-row and actually-displayed-Main guards, one
viewer's admitted input routes only to that viewer's own copy sink, and a row
with no prior input delivers nothing — and they challenge raw OSC 52 decoys on
surfaces that did not opt into a capture, whose requests are never relayed to the
outer terminal. Main controls also assert that
neither a successful copy nor an ordinary refusal adds a host clipboard status,
and that an actual eligible-owner terminal-write failure persists through the
existing Terminal diagnostics log with the fixed `host-clipboard` code and no
payload, stack, exception text, or path.

These are process/protocol controls, not proof of physical clipboard delivery or
the reported SSH host's exact environment. Use the
[isolated manual comparison](session-host-alpha.md#isolated-manual-ssh-clipboard-comparison)
for same-terminal standalone/hosted copying and an actual paste **on the
client**.

### Native external-editor input (#499)

Pi's own Ctrl+G action opens the configured editor inside the row's PTY, exactly
as it does in standalone Pi, so the coverage is the real-editor leg rather than
a host relay suite. The Windows launcher CI step runs the installed-Pi
RPC/registration smoke; that smoke allows 90
seconds per RPC request on Windows for cold startup, while retaining 30 seconds
elsewhere. Its bounded diagnostic fixtures and the product's process-stop
deadlines are unchanged.

With the explicit installed-Pi pins described above, after `npm run build:test`:

```sh
node --test dist-test/tests/session-host-native-external-editor.test.js
```

This case drives public Main, creates an owned
native Pi session, and sends the real Ctrl+G action through the outer PTY.
The configured editor is a non-Node shell wrapper around real Vim. It checks the
exact original prefill,
ordinary editor commands, Unicode bracketed paste, exact saved file bytes, draft
return, quit without saving, nonzero editor failure, and ordinary Pi input after
each return. A subsequent editor prefill independently checks Pi's actual
returned draft rather than accepting a stale rendered match. No model, provider,
physical clipboard, or live user draft is used. Vim is a test consumer only: the
action follows Pi's generic configured external-editor action, not
an editor executable name.

`session-host-native-raw-editor.test.ts` is the raw-input proof (#933). It runs
on every platform, native Windows included. It launches a real Pi child through
the production native launch path, sends Ctrl+G through the same host write path
a local keystroke uses, and checks that the configured editor (a Node recorder,
plus a non-Node program) receives exactly the bytes the host wrote, with no
framing text. It also checks that the edited draft comes back into Pi. It needs
the same installed-Pi pin as the case above
(`PI_REVIEW_GATE_INSTALLED_AGENT`). With `PI_REVIEW_GATE_REQUIRE_PI_HOST=1` a
missing pinned runtime or PTY support fails the run instead of skipping it:

```sh
node --test dist-test/tests/session-host-native-raw-editor.test.js
```

Editor paths containing spaces are a pinned Pi limitation. Pi 1.6.0's POSIX
Ctrl+G handler splits `EDITOR` on spaces and does not honor quotes or
backslashes, so an editor executable whose path contains a space is
unsupported; this is not a review-gate parser bug (evidence:
[earendil-works/pi#7875](https://github.com/earendil-works/pi/issues/7875)).
The real Vim leg passes its fixture wrapper path as configured, so this leg
needs a short, private, space-free temporary root.

The shared real-Main harness is macOS-only and uses exact owned-process exit
observation; this case skips on other platforms. It is same-host PTY evidence,
not a physical terminal, Linux-over-SSH, or remote-viewer certification. Keep
those limits separate from bridge-level authorization and input-ownership tests.
The manual
[external editing comparison](session-host-alpha.md#native-input-and-copy)
covers the operator checks for each applicable route.

### Network native input and copy (#389)

After `npm run build:test`, the focused files are:

```sh
node --test dist-test/tests/session-host-native-input-startup.test.js
node --test dist-test/tests/session-host-network-session-content-integration.test.js
node --test dist-test/tests/session-host-network-native-input-copy.test.js
```

`session-host-native-input-startup.test.ts` is a pure codec tier. It covers the
optional `native-input-startup-v1` capability and its dependency on
`native-input-copy-v1`, the tuple-less startup source, and the separate startup
scope token domain. It runs no PTY, transport, or native Pi.

#### Hosted native CLI input (#277)

Rows the owner hosts as a native CLI child (`claude` or `codex`) have no Pi
registration and no Pi conversation.
The
optional `native-input-cli-v1` capability, which also depends on
`native-input-copy-v1`, gives those rows their own phase `native-cli` input
source whose token commitment key is private to the current process incarnation.
After `npm run build:test`, the focused files are:

```sh
node --test dist-test/tests/session-host-native-cli-remote-input.test.js
node --test dist-test/tests/session-host-native-cli-input.test.js
node --test dist-test/tests/session-host-native-cli-content-lane.test.js
```

`session-host-native-cli-remote-input.test.ts` is the pure codec tier: the third
scope token domain and its mutual unparseability with both Pi families, the
incarnation key, the capability's implementable-but-never-known default and its
dependency, the wire source and publish coherence, variant-aware source equality,
and the viewer's actually-written receipt key. It runs no PTY, transport, or
provider binary.

`session-host-native-cli-input.test.ts` is the manager tier on synthetic in-memory
PTYs: separate sources per hosted row, exact raw keyboard/paste/mouse bytes to the
addressed child only, refusal of every
cross-source, ABA, mode, forged, closed-viewer, exited-child, and stopped-row case
with zero bytes, and no clipboard receipt from a hosted row. It needs no status
registration.

`session-host-native-cli-content-lane.test.ts` is the endpoint tier on a synthetic
loopback content channel and a thin fake of the owning-host service: what a
tuple-less publish of a hosted row states and what it must never state, the one
raw handoff behind a re-proved current source, and a protocol violation with zero
bytes on a channel that never negotiated the variant. The real-child tier for
hosted rows remains `session-host-native-cli-pty.test.ts`, which drives owned
POSIX PTY children of the recorded CLI targets.

The other two are different proof levels. Both exercise the native I/O bridge
wiring directly (manager options and coordinator callbacks) rather than a
physical production Main; production Main enables that bridge by default, with a
per-viewer Remote input/copy setting that the coordinator and Main source tests
cover separately.

`session-host-network-session-content-integration.test.ts` runs the real `/app`
TLS listener and WebSocket upgrade, both signed in-memory identities, pairing
and its directional grant, one real local owning-host service and one instance
manager in native setup with the
real per-viewer input scopes and scope tokens, and both content endpoints. Its
child is a synthetic in-memory PTY, and its native tuples, captured copy events,
and the viewer's actual-written receipt seam are generated by the
case. It covers real transport and endpoint semantics, not a real native child
or a physical Main.

`session-host-network-native-input-copy.test.ts` is the real-child tier. It uses
the installed pinned public Pi 1.12.0 bundled CLI on an owned POSIX PTY, a saved
conversation admitted through the real public catalog, the real native copy
producer, the same real TLS/pin/grant/service/manager stack, and the full-copy
path. Its input legs cover Unicode and a whole paste of exactly 1 MiB checked by
an exact native digest, and its copy leg retains the full 100,000-character
producer bound across the wire pages. Its startup leg launches a fresh owned
child that shows Pi's
normal `Trust project folder?` selector before any conversation exists. The
selector protects task-owned project resources inside an owned workspace, with
no automatic trust option and no Pi patch. The leg answers it over the
negotiated startup capability and checks that the phase closes after the first
session update. The viewer's actual-written receipt seam is still simulated by
the case, not a physical Main, terminal, or UI certificate.

Before any copy gesture, that real-child file requires a per-child, pid- and
nonce-scoped attestation. The child's own `session_start` handler imports the
exact resolved public `@earendil-works/pi-tui` 1.12.0 entry and calls only the
public load-only `getNativeClipboard()` probe; it never calls `getText`,
`getImage`, `getFilePaths`, or `setText`. That probe uses the repository's
pinned public TUI alias; the producer still runs in its separately pinned
bundled CLI. The proof is the same child's process-wide addon block, not shared
module identity. The record must report `backendUnavailable: true`, and the
fixture's `process.dlopen` hook must have actually blocked the native OS
clipboard module. Every clipboard command must also resolve to an owned PATH
recorder. A real backend object, a missing module/export/witness, or an
unrecorded block fails closed before any copy gesture. The case never uses a
physical clipboard read or write as its probe. The existing local native
clipboard controls remain separate and are not replaced by
these two files.

The real-child network case also sends the production Ctrl+G action through the
viewer to a generic configured non-Node editor (`sh` with a fixed-length byte reader).
It checks ordinary characters and Unicode paste against an exact byte receipt,
Pi's returned draft, native input-mode restoration, and the digest of that draft
submitted through Pi's normal command path. It reuses the existing authenticated
transport and simulated viewer write receipt; it is not a physical remote Main test.

The two network files are same-host POSIX evidence. They do not establish
cross-machine behavior, Windows ConPTY, a mobile client, a physical OS clipboard
write, a physical Main focus or write receipt, operator certification,
full-suite or CI success, or release approval.

### Sidebar suspend control (#566)

After `npm run build:test`, the focused suspend checks are:

```sh
node --test dist-test/tests/session-host-input.test.js \
  dist-test/tests/session-host-sidebar-suspend-input.test.js
node --test --test-name-pattern='foreground (application|job)' \
  dist-test/tests/session-host-instances.test.js
```

`session-host-input.test.ts` is the packet tier for the shared forwarded-input
translator. Every Ctrl+Z spelling — the legacy control byte, Kitty CSI-u
presses, held repeats and releases, the shifted and alternate-key spellings, the
`modifyOtherKeys` forms, and the Alt/Meta-prefixed legacy forms whose legacy
re-encoding carries the raw byte — is refused for each child keyboard-mode
combination, while ordinary `z`, `Z`, `Alt+Z`, unrelated control keys, joined
text bursts, and bracketed-paste bodies keep their existing behavior. A second
case follows the pinned matcher's *binding* rule rather than its naming rule:
the keystroke identity comes from a reported `z` base-layout key whenever the
primary codepoint is not an authoritative Latin letter or symbol, so non-Latin
primaries and digit primaries over that position — press, held repeat, and
release — are refused, and each refusal is checked against the pinned
`matchesKey` result for `ctrl+z`. A Latin or symbol primary over that same
physical position, a base-layout field naming `k` or uppercase `Z`, and an
ordinary digit without the `z` base-layout identity all stay ordinary input. No
process or PTY runs in this tier.

`session-host-sidebar-suspend-input.test.ts` drives production Main's Main-focus
route inside the host harness — terminal packet, sidebar forward action, Main
owner routing, the shared translator, then the manager write — with the shared
harness fakes. It proves the refused keystroke produces no child write, no
speculative frame, no layout reconciliation, and no row stop, and that drafts,
ordinary editing, focus and owner routing, a configured Ctrl+Z host chord, and
normal shutdown stay intact. Its packet list includes the base-layout spellings,
non-Latin and digit, and the same route confirms a remapped Ctrl+K over the `z`
position still reaches the child.

`session-host-instances.test.ts` adds the real-process tier on the pinned
`@lydell/node-pty` addon (POSIX only, skipped when the addon or a POSIX
job-control shell is unavailable). Its owned child is a Node-entry program that
starts a synthetic interactive shell running a synthetic foreground application
which records its own pid. The guarded case forwards each suspend spelling
through the same production translator and checks that the owned foreground
process never enters the stopped state, the shell reports no job-control stop,
the suspend character never appears in the child's terminal echo, and the
untouched draft plus later ordinary input still reach the running application.
The control case writes the raw suspend byte straight into that fixture's own
PTY — what an unguarded forward does — and observes the reported escape happen
for real: the foreground application stops, the shell reports it, and the
session stays alive but stuck at the prompt. Both cases signal only processes
they created.

This is same-host POSIX job-control evidence with synthetic shells and
applications, not a real Pi child, a physical terminal, Linux, SSH, Windows, or
operator certification, and it does not imply full-suite or CI success. One
recorded line-discipline limit: the fixture never changes the terminal's special
characters, so it exercises job control with whatever suspend character the
spawned PTY already reports. On the current host the pinned addon's spawned
terminal reports the standard `susp = ^Z` (its BSD delayed-suspend character is
`dsusp = ^Y`), and the fixture's `bash --norc --noprofile -i` leaves `VSUSP`
untouched, so both cases run against that inherited setting; a spawned PTY with
a remapped `VSUSP` would not be exercised by these cases. The host-side refusal
is encoding-based and does not depend on that setting.

The stop these cases observe comes from the child terminal's line discipline. A
hosted Pi child instead reaches the endpoint through Pi's own `app.suspend`
binding: the running child puts its tty in raw mode, which clears `ISIG`, so the
control byte would arrive as a keystroke rather than a line-discipline signal.
The shared refusal sits upstream of both routes; the synthetic fixture is not
evidence about that binding, which is established from the pinned public Pi 1.6.0
sources.

### Network owner Saved conversations (#389)

After `npm run build:test`, the focused Saved files are:

```sh
node --test dist-test/tests/session-host-network-peer-saved.test.js
node --test dist-test/tests/session-host-network-roster-bridge.test.js
node --test dist-test/tests/session-host-network-peer-coordinator-saved.test.js
node --test dist-test/tests/session-host-network-native-saved-provider.test.js
node --test dist-test/tests/peer-saved-sidebar.test.js
node --test dist-test/tests/session-host-main-network-saved.test.js
```

They are separate proof levels:

- `session-host-network-peer-saved.test.ts` is pure: the closed Saved request and
  fact contracts, exact queries and entry text, window facts, and the window packer,
  including whole-entry fragments. It opens no socket and touches no filesystem.
- `session-host-network-roster-bridge.test.ts` covers the Saved RPC paths of the
  roster bridge over an in-memory loopback channel pair, not a real transport.
- `session-host-network-peer-coordinator-saved.test.ts` runs the real TLS
  loopback, real pairing and directional grant, real protected stores, the real
  roster bridge on both sides, and the real coordinator. The owner deliberately
  starts with an empty roster. Its session manager and Saved catalog view are
  scripted in-memory stand-ins, so it touches no saved conversation or native
  Pi.

- `session-host-network-native-saved-provider.test.ts` uses branded native
  catalogs and owned synthetic Saved files, an injected public-SDK listing, and
  a guarded host double. It covers scoped freshness, exact native search, stable
  opaque handles, and mutation authorization without running a native Pi child.
- `peer-saved-sidebar.test.ts` covers the pure picker: selected-host display,
  bounded windows, written-frame authority, confirmations, and request
  lifetimes.
- `session-host-main-network-saved.test.ts` covers Main's own remote Saved
  wiring on the shared Main harness fakes and controlled owner DTOs: the owner
  Saved view Main hands its coordinator, actually-written-frame admission, owner
  delete-exposure decisions at the queued write, and one-request-per-owner
  reads. Main's local Saved cases and their shared local Saved fixtures stay in
  `session-host-main.test.ts`. This file is synthetic Main wiring proof, not a
  real peer, native Pi child, saved conversation file, two-machine owner
  operation, or operator acceptance.

The Saved policy cases distinguish current client exposure preflight from the
owner's once-per-request admission decision. They cover current Off blocking
send, Off then On before queued send preserving the still-owned intent, stale
client On with owner Off refusing before provider work, and preference changes
after owner admission not revoking the request. Independent grant, binding, run,
and native file guards remain live; native input/copy preference generations are
separate and unchanged.

The owner's guarded native resume and delete are also covered by
`session-host-instances.test.ts` and `session-host-owning-host-service.test.ts`,
using mock PTYs and owned synthetic Saved-file and filesystem fixtures, not a
native Pi child. These fixtures cover their named contracts when executed; their
presence alone is not a passing test result. They are not a whole production
Main run with a real owner Saved provider, two-machine operation, Windows, or
operator acceptance, and they do not imply full-suite or CI success.

### Remote session name editing (#512)

After `npm run build:test`, the focused rename checks are:

```sh
node --test dist-test/tests/session-host-network-peer-rename.test.js \
  dist-test/tests/session-host-network-roster-bridge.test.js \
  dist-test/tests/session-host-network-peer-coordinator-rename.test.js \
  dist-test/tests/session-host-owner-rename-contract.test.js \
  dist-test/tests/session-host-remote-rename-ui.test.js \
  dist-test/tests/session-host-remote-rename-integration.test.js
node --test --test-name-pattern='rename|native names' \
  dist-test/tests/session-host-instances.test.js \
  dist-test/tests/session-host-broker.test.js \
  dist-test/tests/session-host-reporter.test.js \
  dist-test/tests/session-host-main.test.js
```

The codec cases are pure; the roster-bridge controls use in-memory channels. The
Main UI controls use a scripted coordinator and actual writer-receipt callbacks.
The integrated case drives production Main/sidebar keys through real loopback
TLS, pairing, directional grants, coordinators, and both roster bridges into the
owner's Main rename provider, then asserts owner names and authoritative
rendered metadata on the initiator and another observer. Its session managers
and PTYs are synthetic; the POSIX storage policy checks owned fixture UID/modes,
not native platform ACLs. The existing manager/broker/reporter regressions
separately cover the normal native rename seam and its identity and verification
checks. These are synthetic protocol/UI and IPC controls, not a real
native-child end-to-end rename, cross-machine operation, Windows UI,
physical-terminal, or operator certification. Test presence alone does not
establish a passing run, full-suite/CI success, or release approval.

### Provider-owned sidebar names and startup titles (#903)

**Local Edit:** the owner calls `openOwnedCodexNameEdit(rowId)` when the editor
opens. The opaque, in-process, single-use admission pins the live run, ready
owned lease, exact TUI connection and selection, and the read-only observer's
live workspace proof. Without current proof there is no admission. Keep it
with the form and consume it on submit; do not resolve a fresh admission then.

**Paired Edit:** the viewer pins the opaque owner-minted `nativeNameSelection`
from the written row when the editor opens and submits that same selection.
The owner rechecks the run, row, selection, and live authorization on receipt,
then calls `openOwnedCodexNameEdit(rowId, nativeNameSelection)` for that exact
selection, never just the row's current thread. It passes the live authorization
guard to `submitOwnedCodexNameEdit(admission, name, authorized)` so the write
rechecks it at dispatch. Neither the in-process admission nor the provider
thread ID crosses the network.

The owner also publishes `nativeNameSelection` on that row's view: an opaque
token of the owner's own minting for the exact live Codex selection its read
proof established. It is not a provider thread id, is never persisted, and is
absent for a Pi row, a Claude row, an unproved Codex row, and an exited row. One
live scope keeps one token across repeated lists and later title updates; a
renewed proof, a selection or run change, or a visit away and back mints a new
one and retires the old value outright. A peer passes that token back as the
optional second argument — `openOwnedCodexNameEdit(rowId, expectedSelection)` —
and a token that no longer names the current scope is refused there, never mapped
onto whatever thread runs now. Passing nothing keeps the local seam byte-for-byte
unchanged.
The token is a fresh UUID per exact proved selection, rotated on any move or renewed
proof, never derived from or equal to a provider UUID, never persisted or replayed,
and recomputed at the existing status boundaries and on the owner's own publish and
Edit reads. A row with no proved live selection publishes no token, and a stale token
is refused rather than mapped onto whatever thread is running. Lifecycle bookkeeping
never delays a withdrawal: retiring the row's status run or settling its owned
backend drops the cached token and proof immediately, with the row's notice deferred
out of synchronous stop handling and carried by the settlement notice the row already
gets.
Because a proof can move while every status axis and the title stay identical —
and the observer's own snapshot deduplication then owes the row no notice at all —
the hosted Codex source reports its live-name-scope edges to the owner through a
separate owner-private channel. The owner re-reads its exact live scope and gives
the row its ordinary change notice only when the published token actually moved,
so a subscriber is never left holding a retired token.

`submitOwnedCodexNameEdit(admission, name)` sends at most one exact-thread
`thread/name/set` on the dedicated write transport. `refused` means no write
was sent. `unconfirmed` means a write may have happened; do not replay it.
`renamed` requires both an ACK and a matching title from one ordinary exact-root
read started after that ACK, within the same live scope and deadline. This also
works if a name notification arrived first or the provider already had that
name. It confirms the observed title, not disk durability. An unrelated or
later read cannot complete a retired attempt. The usual verified title lane
continues to update the label independently of the edit result; the write and
its ACK never set it.
The optional third argument, `{ stillAuthorized }`, is the peer-side
reauthorization edge: the guard is consulted inside the same synchronous
current-scope fence the write already requires — at admission, immediately before
the single frame is handed to the socket, on the ACK, and before the read-back is
reported — so a revocation or a throwing guard answers `refused` with nothing
sent when it lands before the frame leaves, and `unconfirmed` when it lands after.
A local caller that passes no guard is unaffected.
The row is reserved before that guard is ever called, and the reservation is
released even when the first fence refuses: a synchronous guard that tries to use
another admission for the same row is refused instead of starting a second
overlapping provider write.

Local and peer Codex `E` use this owner seam. Only a peer that negotiated
`roster-codex-rename-v1` receives the opaque selection token, never the provider
thread ID. Claude `E` is read-only; managed Claude reads `statusLine.session_name`
for the proved current conversation, not transcript titles. Host rosters do not
persist native names or reuse them across conversation visits, except one private
local Claude fallback: the last verified `session_name` of one exact saved slot and
conversation UUID, shown only after that conversation is proved again and until a
fresh verified name replaces it. Pi naming is unchanged.

For Codex `SessionSpawn`, the private startup connector must complete `thread/start`
with paginated history and `ephemeral: false`, `thread/name/set`, and exact
`thread/read` before it closes and the TUI resumes that thread with one staged
prompt operand. This connector is not the status reader or the TUI relay; it must
not send a turn. Claude startup passes the attached `--name=<title>` option.

Focused synthetic controls include `session-host-native-row-naming.test.ts`,
`session-host-remote-native-name-ui.test.ts`, and
`session-host-network-roster-bridge-native.test.ts` for the UI and peer fences;
`session-host-native-hook-launch-prep.test.ts` and
`session-host-native-status-integration.test.ts` for Claude observation;
`session-host-native-codex-owned-manager.test.ts`,
`session-host-native-codex-name-transport.test.ts`,
`session-host-native-codex-owned-status.test.ts`, and
`session-host-native-codex-rpc-status.test.ts` for the owned edit and read-back;
and `session-host-native-codex-named-start.test.ts`,
`session-host-native-codex-owned-composite.test.ts`, and
`session-host-native-cli-launch.test.ts` for named startup. These fixtures are not
live provider qualification. See the native guide's
[version-specific observations](native-sidebar-agents.md#sources) for the separate
compatibility probes.

### Network storage permission repair (#494)

After `npm run build:test`, the focused files are:

```sh
node --test dist-test/tests/session-host-network-storage-repair.test.js
node --test dist-test/tests/peer-sidebar.test.js
node --test --test-name-pattern="storage repair" dist-test/tests/session-host-main.test.js
```

`session-host-network-storage-repair.test.ts` runs the real coordinator with the
real platform policy and storage backend on owned synthetic agent directories
(POSIX only; it skips on Windows). It covers unchanged defaults for a fresh
profile and a valid pre-network roster/keybindings base, an older preferences
document without the optional flags, explicit Off values, trust and pins across
restarts, specific sanitized refusal reasons that are never offered a repair, a
blocked repair, a busy refusal while hosting, and a confirmed repair of all five
fixed items that preserves bytes and object identity, leaves the agent directory
and unrelated files untouched, creates nothing, latches the restart status, and
reopens normally after a restart with explicit loopback Hosting and Connect
admission. Its fixture-seam cases cover a changed recheck, a partial report, and
a throwing backend. `peer-sidebar.test.ts` covers the pure pane text and the
written confirmation fence; the Main cases cover Main's own writer-receipt
fence, resize, and a superseded assessment.

`session-host-storage-protection-windows-native.test.ts` (backend, Windows only)
runs in the existing native Windows storage CI step. The same-harness ConPTY
companion `session-host-native-windows-network.test.ts` runs in the opted-in
**Real public Windows ConPTY Main acceptance** step under
`PI_REVIEW_GATE_REQUIRE_WINDOWS_SESSION_HOST=1`, where a missing prerequisite
fails instead of skipping. It drives the real public Main against a synthetic
profile with an inherited ordinary-account Modify grant: the drawn refusal, the
written repair confirmation, the private result on the fixed items only, a
restart with the same key and explicit Off values, and explicit loopback Hosting
and Connect admission. Outside an opted-in Windows run these files skip and
prove nothing about NTFS or ConPTY. None of these files establishes
cross-machine behavior, full-suite or CI success, or release approval.

### Shared Subtasks MCP smoke with native Claude and Codex (#682)

This harness is for tests and development only. It is not product wiring. It lets
you check, with your own installed `claude` or `codex` CLI, that the shared
`SubtasksStart` and `SubtasksInspect` handlers work over MCP. These are the
definitions from `ExecutionToolManager.sharedManagedTool`, backed by the real
`BackgroundExecutionController`. Nothing is installed, no configuration is saved,
`dist/` is not touched, and no provider account or live prompt is used.

Prerequisites: a POSIX development host (Linux or macOS) with the chosen CLI on
`PATH`, and no machine-managed policy for that CLI. A CLI reads managed policy
regardless of HOME or command-line flags, and that policy can run helpers, hooks,
or provider settings before the mock sees anything. A synthetic HOME is therefore
not isolation from it. The runner refuses to start when it finds a known
managed-policy location for the chosen CLI (`/etc/claude-code` or `/etc/codex`,
plus the macOS application-support and managed-preferences entries), but that
check cannot rule out every host policy. Use a disposable host or account with no
production credentials or policy. After installing dependencies and building,
run the smoke in a disposable environment where the CLI cannot reach
non-loopback network destinations. The runner binds the mock to loopback but does
not enforce outbound isolation.

Pick one CLI or both. `--ignore-scripts` skips the repository's optional Chromium
download, which this smoke does not need:

```sh
npm ci --ignore-scripts
npm run build:test
node dist-test/tests/managed-tool-mcp-smoke.js --cli claude
node dist-test/tests/managed-tool-mcp-smoke.js --cli codex
```

Each run makes two separate CLI launches, each with one prompt, against a scripted
loopback mock model (Anthropic Messages for Claude, OpenAI Responses for Codex).
The MCP server is `tests/managed-tool-mcp-smoke-owner.ts`, started by the CLI as
its own stdio child. Every launch gets a new owner. The owner assigns its own call
ids, keeps its own snapshot and raw fingerprint of each request, and holds
research-only test authority. Admitted tasks stay `queued` and are never
dispatched. Expected output, per launch:

- Launch A: Start with kind `execute` fails closed in smoke mode. Start with kind
  `research` returns `exec-…`/`task-…` handles immediately. Inspect of those
  handles returns the same handles. Inspect without `taskId` gets the canonical
  `Invalid SubtasksInspect request` error.
- Launch B: Inspect of launch A's handles is denied (`Unknown execution group`,
  because they belong to another owner). The A sequence then repeats with new,
  different handles.
- Last line: `managed-tool MCP smoke (<cli>): PASS`. The exit code is 0 on
  success, 1 when a check fails (the failed checks are listed), and 2 for a usage
  or prerequisite error, such as the CLI missing from `PATH` or managed policy
  being present. Codes 130 and 143 mean SIGINT or SIGTERM interrupted the run;
  the runner first terminates the CLI process group and removes the scratch,
  even with `--keep`.

Options: `--cli-bin <path>`, `--timeout-ms <n>` (deadline per launch, default
120000), `--scratch-parent <dir>`, `--keep`, and `--json` (full report).

The report, the owner evidence, and the mock journal are sanitized: they hold only
allowlisted fields such as outcome flags, result classes, refusal codes, and
validated handle shapes, never raw result text or caller-supplied values. Raw CLI
output is never part of the report; on failure the report states only how many
stderr lines were withheld. With `--keep`, the scratch stays for inspection, and
the raw CLI streams are written separately under `local-diagnostics/` as
unsanitized, local-only files that should not be shared. The owner writes its
evidence to a new file created exclusively, directly under the scratch, without
following symlinks.

Everything runs in one fresh scratch directory: a synthetic HOME, XDG and temp
directories, `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, a workspace, and evidence. The
child environment passes through only `PATH` and locale. The only key is a
synthetic one, accepted only by the 127.0.0.1 mock. No broad permission bypass is
used:

- Claude runs with `--setting-sources ""` (no user, project, or local settings)
  and `--strict-mcp-config`. It gets an exact `--allowedTools` entry for the two
  smoke tools, keeps its default permission mode, and keeps its native ToolSearch
  deferral, so the scripted model loads the MCP tools with a ToolSearch `select:`
  call first.
- Codex keeps `approval_policy = "never"` and a read-only sandbox. Its throwaway
  MCP entry enables only the two smoke tools and sets `approval_mode =
  "approve"` for exactly those tools. Without that, Codex 0.171 rejects every
  MCP call with "requires approval, but approval policy is never".

The scratch, the mock, and every launch share one cleanup scope. Every launch has
a hard deadline. On timeout, or when the runner receives SIGINT or SIGTERM, the
CLI's process group gets SIGTERM and then SIGKILL after a short grace, and the
scratch is removed. Once the CLI itself has closed, any remaining member of its
process group is killed immediately. Codex kills its MCP child almost immediately after SIGTERM, so
the owner removes its directory before logging, and the runner cleanup is
authoritative.

`tests/managed-tool-mcp-smoke.test.ts` covers the MCP boundary without any real
CLI. It checks the tool list against Pi's registration, Claude- and
Codex-identified sessions reaching the same private handler, and refusals before
admission for other kinds, workspace overrides, unexposed tools, and other MCP
methods. It also checks that caller metadata cannot pick call ids, that each
admission is used once, that owners are isolated from each other, and that scratch
and authority flags are validated. Further cases cover evidence refusal for
existing files and symlinks, evidence sanitization against path and secret
markers and malformed handles, the managed-policy preflight, SIGINT interruption
of the runner with a fake CLI that ignores SIGTERM, and withheld fake-CLI stderr.
The real CLI cases in that file run only when `PI_REVIEW_GATE_MCP_SMOKE_CLI` lists
them (`claude`, `codex`, or `claude,codex`); a listed CLI that is missing fails.
This evidence covers MCP transport and the shared handlers with a mock model. It
is not live-provider behavior, normal native exposure, a production owner, or
completion callbacks.

## Static checks and docs validation

`npm run check:static` runs `tsc --noEmit`, `node scripts/check-shell.cjs`
(the ShellCheck stage over the flat, non-hidden `scripts/*.sh` set, invoked with
an explicit argv and no shell so no platform's shell has to expand a glob), and
`node scripts/check-docs.cjs`. The docs check is deterministic and covers:

- Every relative link in `README.md`, the root governance docs
  (`CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, and `AGENTS.md` when
  present), and `docs/*.md` resolves to an existing file.
- Every local anchor (`#fragment`, including `page.md#fragment`) matches a
  heading in the target page (GitHub-style slug matching).
- The required public docs set exists, every discovered flat `docs/*.md` page is
  reachable from the root `README.md` through relative links (required
  reachability derives from the discovered docs inventory, not merely the fixed
  core list, so a newly added page must gain a README-reachable inbound link),
  and the shipped root docs (`CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`)
  are linked directly from `README.md` (core reachability).
- Every fenced `json` code block parses as JSON.
- Referenced repository paths (examples, scripts, license files) exist.
- The public governance/docs surface (validated markdown plus `.github/**` when
  present) is free of private artifact references: absolute home-directory
  paths, numbered project-board references, hidden agent-skill locations under
  the home directory, and prose mentions of markdown files outside the validated
  public inventory (derived from the markdown actually validated plus known
  source-only `.github` pages, so new public docs validate without a hardcoded
  list; code spans and fenced blocks may name product files). The patterns are
  identifier-free by design, so the check itself discloses nothing private.

The script accepts an optional root directory argument so the package smoke can
validate the installed package layout with the same rules. Source-only files
(`.github/`, `AGENTS.md`) are validated when present and simply absent in the
installed layout; the checker never requires them there.

## Governance and contribution tests

`tests/governance-docs.test.ts` (run by the full suite, `npm run test:run`)
validates the contribution surface itself: required governance files exist, the
issue forms parse as YAML and carry the required
user-problem/repro/acceptance/security-privacy fields plus the private
security-reporting redirect, the PR template carries the linked-issue policy and
documentation/changelog/compatibility declarations, CODEOWNERS is ordinary
public default ownership, `SECURITY.md` routes to the private advisory without
time promises, and `CHANGELOG.md` stays truthful pre-1.0 (per-build candidate
sections, preserved aggregate history, no fake dated releases). It also re-scans
the source-only `.github/**` surface for private artifact references.

## Launcher behavior

`scripts/pi-review-gate.sh`:

- Delegates Pi package management verbs
  (`update|install|remove|uninstall|list|config|auth|mcp`) directly to `pi`.
- Unsets any inherited `PI_REVIEW_GATE_CONFIG` and re-resolves the persistent config so
  a parent pi session cannot silently redirect the gate; it deliberately does **not**
  unset `PI_REVIEW_GATE_DISABLED`, the documented kill switch, and warns when it is set.
- Selects the first existing config from the Pi agent directory's
  `review-gate.json` (`~/.pi/agent/review-gate.json`, following
  `PI_CODING_AGENT_DIR`) or the compatibility fallback
  `~/.config/pi-review-gate/config.json`. When neither exists, it initializes a
  private (directory `0700`, file `0600`) zero-model default config at the
  default location — explicitly empty reviewer and worker selections, written to
  a temporary name and published atomically so concurrent first launches can
  never clobber each other or expose partial JSON — and continues normal
  startup. Existing or malformed configs are never overwritten; creation
  failures (permission errors, non-regular paths at the config location) fail
  closed with distinct actionable diagnostics.
- Builds the extension when `src/index.ts` is present, otherwise requires the packaged
  `dist/src/index.js`.
- Runs `scripts/ensure-ddgs.sh` to create, validate, and repair the pinned
  web-search venv (creating or repairing it requires a `python3` interpreter on
  `PATH`; fails closed when the environment cannot be established).
- Refreshes the shipped skills under `~/.agents/skills/` —
  pi-review-gate-orchestrator (including its recovery runbook),
  pi-review-gate-execution, pi-review-gate-research, and
  pi-review-gate-completion — from packaged sources, then executes the installed
  `pi` with the extension, forwarding all remaining arguments unchanged. The
  completion skill remains explicitly invocable but is excluded from native
  automatic model routing; the extension supplies its prompt only when both
  guidance settings are On and live authorized discovery exposes
  `YouShouldKnow`.

`scripts/pi-review-web.sh` uses the same shared preparation authority: it runs
the prepared root's `dist/src/web/cli.js` with the ready DDGS interpreter, and
performs no build, staging, Python probe, or cleanup when the prepared state is
current.

The session-host entry points share that same preparation authority and carry no
separate build, DDGS, or skill algorithm. `scripts/pi-review-sessions.sh` keeps
a supported Node on `PATH` or bootstraps the source-pinned official Node.js 22.23.5
archive (macOS x64/arm64, Linux x64/arm64) into an isolated per-agent cache
before invoking the shared launcher `scripts/pi-review-sessions.cjs`;
`scripts\pi-review-sessions.cmd` delegates the same pinned-Node bootstrap
(Windows x64/arm64/x86) to `scripts/pi-review-sessions-node.ps1`, which then
invokes that launcher unchanged. The installed `pi-review-sessions` package
command runs the launcher directly, so it requires a supported Node already on
`PATH` and refuses a Node below its line's floor.
`scripts/session-host-startup-options.cjs` owns the parent startup-option
rejection shared by that launcher. The documented sidebar recommendation changes
no package mapping or default routing: the package bins stay `pi-review-gate` →
`scripts/pi-review-gate.sh`, `pi-review-gate-cmd` →
`scripts/pi-review-gate.cmd`, `pi-review-web` → `scripts/pi-review-web.sh`, and
`pi-review-sessions` → `scripts/pi-review-sessions.cjs`. Host behavior,
requirements, and platform limitations remain owned by
[Session host](session-host-alpha.md).

`scripts/pi-review-gate.cmd` + `scripts/pi-review-gate-launcher.cjs` (issue 108)
are the native Windows counterparts of the persistent launcher: the thin `.cmd`
passes its raw arguments to the helper, which forwards Pi management verbs
directly to `pi` (with the inherited environment and no setup) and runs
everything else natively — deleting an inherited `PI_REVIEW_GATE_CONFIG`,
resolving `PI_CODING_AGENT_DIR` with Pi's native semantics (a deliberate mirror
of `src/config-path.ts`; keep the two in sync), initializing the zero-model
default config with exact-destination link publication, and then asking the
shared preparation authority (`scripts/prepare-application.cjs`) for a
current-or-prepared root plus the ready DDGS interpreter and shipped-skill
paths. Neither wrapper family carries its own freshness, build, DDGS, or skill
algorithm any more. A current start reads bounded markers and stats the recorded
application inputs only; a genuine miss installs and compiles automatically in
an isolated inactive generation, publishes readiness with a marker plus a
completion receipt only after everything succeeded, and holds a consumer lease
while the launched code runs. `PI_REVIEW_GATE_DDGS_PYTHON` is exported and `pi`
is executed with the forwarded arguments and exit status. On Windows the helper
resolves `pi.cmd` on `PATH` and invokes that full path through the parent's
validated absolute `SystemRoot\System32\cmd.exe`, without reading the shim or
resolving Pi's underlying installation; an installed `pi.exe` continues to run
directly. The interpreter must exist as a regular file at the parent's fully
qualified `SystemRoot\System32\cmd.exe`; child `SystemRoot`, `ComSpec`, `PATH`,
and the working directory cannot override it, and an invalid or missing
interpreter fails closed. Normal Windows batch parsing, including `%VAR%`
expansion, applies. Publication runs in-process (`fs.linkSync`/`fs.renameSync`),
Python is spawned with argument arrays, and the lockfile install plus staged
TypeScript compiler are invoked through the public npm JavaScript entry and
public Node (never a batch shim or a shell). POSIX uses plain `execvp`. Invoking
a `.cmd` file from PowerShell still crosses cmd.exe parsing: PowerShell string
delimiters alone do not protect batch metacharacters. For example, pass
`--label '\"a&b|c^d\"'` from PowerShell so literal double quotes protect the
value through batch forwarding. Command-shell expansion (including `%VAR%`) can
happen before the helper receives an argument, and Pi's batch invocation also
follows command-shell expansion rules. POSIX permission modes (0700/0600/0644)
are requested for parity and are no-ops under Windows ACLs. CI covers the native
paths on `windows-latest` (`.github/workflows/ci.yml`, focused `launcher-cmd`
tests); macOS/Linux behavior of the POSIX launcher is unchanged. The
`review-checkpoint-windows` tests exercise raw parent checkpoint directory-sync
and file-identity error boundaries with mocks on every host, plus native Windows
capture/reload/frozen-comparison/advancement. Raw checkpoint tests point
`PI_CODING_AGENT_DIR` (or an explicit test scope) at a disposable directory,
because non-Git records live in the session namespace under the Pi agent-data
directory; the `review-checkpoint-session-storage` and
`entrypoint-session-checkpoint-storage` tests cover that layout, isolation, and
lifecycle. Both Windows CI Node versions run that file; the full suite also runs
its non-skipped mocked cases. The launcher and the extension's Pi child launches
(reviewer prompts, the delegated Pi RPC executor, and compaction recovery) share
one authoritative resolver and spawn-spec generator. On Windows it resolves the
installed `pi.exe` directly or invokes the full `pi.cmd` path through the
parent's validated absolute `SystemRoot\System32\cmd.exe` with `/d /s /c`,
`cmdQuote`, and `windowsVerbatimArguments`; it does not inspect or parse Pi's
shim, so both simple managed shims and npm-generated shims use the same path.
The interpreter is checked as an existing regular file and never selected from
the child environment, `ComSpec`, `PATH`, or working directory; invalid or
missing parent `SystemRoot` fails closed. The launcher no longer invokes a
package build at all; preparation uses the shared lockfile-install and
staged-compiler engine described above. POSIX default launches and configured
custom commands retain their existing spawn semantics, and a missing default CLI
fails closed.

For a Windows `.cmd` launch, `cmd.exe` remains the owned lifecycle and cleanup
root (including tree termination with `taskkill /T`), while the signed RPC
settlement receipt identifies the actual Pi process. Before accepting its first
receipt, the parent authenticates the existing child/session/generation
signature and then verifies through bounded native process ancestry evidence
that the reported live PID descends from the still-owned command root. The query
rechecks process creation times and parent links and requires each parent to
predate its child, rejecting recycled PIDs. Its data source is native and in
memory: the query script defines a small kernel32 table with Reflection.Emit
(`CreateToolhelp32Snapshot`, `Process32FirstW`/`Process32NextW`, `OpenProcess`
with `PROCESS_QUERY_LIMITED_INFORMATION`, `GetProcessTimes`, `CloseHandle`) — no
`Add-Type`, compiler, file, CIM, or WMI — and resolves no module command at all,
so its budget no longer includes CIM command discovery, module autoload, or a
first WMI round trip. Before defining anything it exits nonzero (reported as
`query-nonzero-exit`) unless the host is Windows PowerShell 5 in FullLanguage
mode with a pointer size whose `PROCESSENTRY32W` layout it has validated
(64-bit, or the 32-bit host x86 Node reaches through System32 redirection); an
enumeration that stops for any reason other than `ERROR_NO_MORE_FILES` also
exits nonzero. Each lookup takes its own
fresh toolhelp snapshot and returns records only for the PIDs it asked about;
each requested PID is opened before the snapshot and its handle held while the
creation time is read, so a PID cannot be recycled between the snapshot row and
its creation time. The initial and fresh full-chain lookups are independent
snapshots at two time points; a process that cannot be opened has no creation
time and is refused on the existing creation-mismatch stage, and a process
absent from a snapshot on the existing missing-record stages. The one query
child is the fixed System32 Windows PowerShell 5.1 host, launched with its own
copy of the parent environment that omits every case-insensitive
`PSModulePath` key, so the host rebuilds its native module path instead of
inheriting one composed for another PowerShell edition (Microsoft recommends
removing `PSModulePath` when an intermediate process launches Windows
PowerShell). The parent environment and every other variable are unchanged; as
a bounded compatibility choice, the internal query does not honour an ambient
custom `PSModulePath`. That copy predates the native data source: on a native
runner it corrected a measured binding of `Get-CimInstance` to a `CimCmdlets`
module outside the native system modules, and it is kept as defence in depth now
that the script resolves no module command. That verified PID is bound for exact
equality on later receipts; the receipt wire schema and HMAC identity remain
unchanged. When that verification refuses, the existing settlement refusal is
kept verbatim and one fixed sanitized stage code is appended
(`[lineage stage: <code>]`), naming the bounded stage that refused: preflight
(non-Windows host, invalid identity, already-exited owned root, unvalidated host
root), the one query child (spawn failure, nonzero exit, output-cap, or a
timeout positively witnessed by the verifier's own deadline callback — never
inferred from a kill flag, signal, or elapsed time), the native ancestry
script's own sentinel (missing candidate/ancestor/root record, absent parent,
cycle, 64-step limit, live-snapshot count/creation/parent incoherence), the
local evidence validator, or the final owned-root liveness check. Stage codes
are a closed fixed list; a thrown verifier reports `verifier-error` and a
missing, unknown, or malformed stage reports `unknown`. No query output, raw
stdout/stderr, error text, command line, host path, PID, or process inventory is
ever appended; plain-boolean verification callers keep the original wording
unchanged, and only strict `verified === true` accepts — a truthy result object
never does. The 5-second/4KiB/64-step bounds, single query child, no-retry
behavior, owned-root ownership, and PID binding are unchanged; the stage is
diagnostic only. Focused tests cover command generation, PID binding, owned-tree
teardown, and every refusal stage; native `.cmd` cleanup verifies the actual Pi
PID exits and waits for process close before removing its sandbox.

Terminal teardown bounds inherited-pipe waits separately from root exit.
Reviewer cleanup drains for its escalation interval plus a five-second grace
period; RPC and recovery cleanup use a seven-second terminal drain after
signaling. RPC keeps its existing fifteen-second graceful shutdown window where
applicable. Root exit, cancellation, and interruption stop background-readiness
waits and deadline renewal. An observed root exit retains its actual status, but
missing close/cleanup evidence is an explicit infrastructure failure, not an
accepted executor result. Destroying local stdio cannot confirm descendant
cleanup, including for concurrent close waiters. POSIX owned groups remain
signalable after leader exit; Windows refuses `taskkill /T` against an
already-exited root and reports uncertainty instead. Lifecycle callback
persistence also has a five-second terminal completion bound; a pending callback
reports unconfirmed persistence instead of keeping completion open indefinitely.
Startup still persists process identity before prompt delivery, with
cancellation and the configured deadline active during that wait. Late callback
completion remains ordered and cannot deliver a prompt after teardown. Child
ownership records carry an optional lifecycle identity so a late exit from an
earlier attempt cannot clear a newer child's ownership, even if its PID is
reused. The required native Windows child suite includes
`tests/pi-child-teardown.test.ts` for reviewer, RPC executor, recovery, and
root-exit-during-background-readiness paths. The native launcher job runs
`tests/pi-settlement-lineage-diagnostics.test.ts` in that same child-process
step, so its native evidence is still collected when an earlier case in the step
fails. Its win32-only cases drive the real production lineage query against real
processes (a genuine descendant must verify, an unrelated PID must be refused by
a native chain/evidence stage), while its cross-platform cases drive the same
orchestration through a mocked bounded query child to cover every refusal stage
on every host. Native fixture cleanup adopts a descendant identity only from a
complete validated ownership frame or ownership record, terminates the
still-owned tree rather than only the root, guards each step separately, waits
for each fixture's actual `close` event (an error event is not closure
evidence), and keeps the ownership records on disk whenever settlement stays
unconfirmed instead of deleting its only evidence.

The native launcher job also carries one manual-dispatch-only sampling step for
the same unresolved question.
`Compaction lineage sampling (manual dispatch only)` is gated on
`workflow_dispatch`, so pull-request and push runs of the required Windows
launcher check never execute or report it. It runs exactly five predetermined
fresh invocations of the existing
`executor compaction recovery launches the default pi child through the same resolver`
case — selected by a `--test-name-pattern` anchored to that exact title, each in
its own `node --test` process, against the same pinned installed Pi 1.12.0
environment as the required child-launch step — so each sample starts its own
owned `cmd.exe`-rooted children and the unmodified production lineage query
verifies each fresh child once. The case, its assertions, and its disposable
fake `pi` fixture are unchanged and no provider or model call is made. All five
samples always run: an earlier failure never stops a later sample, no sample is
ever rerun, and every sample's exit code is collected, so any nonzero exit fails
the step; a sample whose anchored case is absent from its recorded TAP evidence
also counts as failed, so a renamed or filtered case cannot report green. The
step carries its own finite timeout inside the job's existing 20-minute cap and
extends no process, lineage, or job deadline. Fixed sampling is evidence only:
five passing samples establish no cause and apply no correction, and a failing
sample identifies only that one sample of a still-unproven refusal. The
`ci-workflow` contract tests pin the event gate, the fixed count, the reused
installed-Pi environment, and the accumulate-then-fail behavior.

The extension selects the configured
[operating-mode prompt](configuration.md#operating-modes) for each new run; each
prompt opens with a startup cue to read the matching shipped skill, which
provides deeper guidance — decomposition, beneficial parallelism and bounded
task construction, supervision, reviewer interpretation, integration, and
synthesis for orchestration; direct and delegated execution capabilities and the
worker workspace contract for execution; the enforced read-only boundary for
plan/research. The launcher does not impose a separate orchestrator policy; to
limit the orchestrator, pass Pi's native allowlist through the wrapper, for
example `./scripts/pi-review-gate.sh --tools read,bash,edit,write`.

### Producer-owned disposable cache cleanup

`scripts/managed-generations.cjs` provides the CJS producer seam used by the
shared application preparation (source generations) and the isolated Pi
installer. Each type's direct child entries are its complete inventory (target
five); there is no parallel lifetime index and no receipt written into a
generation. These trees exist only under the designated
`.pi-review-gate/{build,pi-runtime,node}` caches, so their contents are
disposable by location: a descendant is reclaimable regardless of who created it
and regardless of whether any legacy lifetime/metadata record still exists.
Freshness is decided by the shared preparation marker plus each generation's
completion receipt, not by cache capacity. Live consumers (application
generations and managed Pi runtimes) hold pid+birth leases in the application
state directory; reclamation preserves leased roots, and an incomplete or
unreadable lease inventory skips reclamation instead of ignoring consumers it
could not see. Application preparation opts out of admission-time reclamation
and runs one coordinated, lease-aware pass after publishing its completed
generation, so no destructive pass can run before consumers are visible.

`admit(cacheRoot, create, options)` first takes the canonical per-agent
coordination entry (`<agentDir>/session-host/host-coordination.lock`) that the
session host's ownership acquisition also takes, then one exclusive
`.admission.lock`, reclaims excess generations down to four (so creation lands
at or below five), creates the requested generation, and holds the admission
lock until the producer settles its own setup. The admission entry's own
identity is captured as part of that acquisition, and that exact entry is
released even when a host-ownership recheck skips reclamation, so a producer
never strands its own fresh metadata; release compares that identity, so a
replacement entry at the path is never removed. The coordination entry is
released as soon as the fresh generation exists, so a starting host is never
held behind a long build or install. It is a lock, not a registry: a stale or
malformed entry is reclaimed like a stale admission lock, and a busy live holder
only makes cleanup skip (with a bounded warning). Destructive reclamation
rechecks the ownership record after any admission-lock wait or stale/malformed
recovery, and again at every destructive boundary, so a host that becomes the
owner mid-pass keeps the remaining generations; when the coordination entry is
unavailable, cleanup is skipped instead of racing an ownership acquisition it
cannot exclude. Host ownership acquisition likewise claims the record inside a
coordinated selection/preparation handoff: the launcher takes that same entry
before its final build/Pi revalidation, the host-entry load, and the ownership
claim, and hands it back once the ownership record exists. Inside the hold the
launcher revalidates the prepared build artifact (`validateSourceBuildArtifact`
freshness authority) and the selected Pi runtime (ordinary positive Node entry
plus managed generation confinement/identity through `pin`), and re-prepares or
reselects them through the existing selection path when a concurrent preparation
reclaimed them — so a cache this launcher pruned itself never becomes a new
startup refusal. The native fallback-Node producers run the same cleanup-only
pass once at preparation settlement (joined, under the same canonical entry and
admission lock, targeting five while preserving the generation they launched),
so reclamation deferred by contention is retried instead of waiting for another
fresh generation. The canonical entry is published already complete (`pid` plus
a targeted single-pid process-start identity) through a private candidate and an
atomic no-overwrite hard link, so no half-written canonical record is ever
observable and a paused publisher only loses the link race; readers accept the
publisher's transient hard-link pairing. The identity is one exact per-platform
token: `linux:<boot identity>:<starttime>` read from that single pid's
`/proc/<pid>/stat` (no procps `ps` required, so minimal/BusyBox images work),
`darwin:<ps lstart>` from one targeted `ps` query, or `win32:<StartTime>` from
one targeted native PowerShell query for that one numeric pid (fixed argv,
bounded, no shell string). A record is honored only while its pid is alive *and*
still reports the recorded token, so a reused pid is reclaimed rather than
becoming a permanent gate on any supported platform; when the identity genuinely
cannot be established no record is published (the mutex is unavailable and the
launch continues), never a weak pid-only record. A birth query that
*temporarily* fails is not a proven mismatch: a live pid with a non-empty
recorded identity is honored, so producer cleanup skips and an ownership claim
keeps waiting instead of stealing a live destructive holder's mutex
mid-deletion, while a real, different identity still proves reuse. This
process's own identity is re-queried until it succeeds and only a positive token
is cached, so a transient failure at load can never prevent publishing or
recognizing its own hold. Stale recovery captures the exact entry identity
*before* it reads or judges the owner in every wrapper, so a contender that
publishes its own live record in that window is never reclaimed: reclamation
stays bound to the entry that was actually judged stale. Coordination helpers
are resolved from the standard OS locations when `PATH` is limited and are never
a cache-cleanup or launch prerequisite. A managed explicit Pi selection is
validated through the same package authority used for installed packages
(`validatePiPackage` with the directory-chain check), so a partially reclaimed
generation that still has a runnable CLI is rejected; an unconfirmed
validation-probe cleanup fails the launch closed instead of re-preparing over a
possibly live runtime. A live coordination holder is waited for with no
elapsed-time release, since it may be inside the destructive pass that would
delete this host's prepared generation; a genuine unremovable-entry failure is
retried and then treated as an unavailable (not refusing) boundary, with the
ownership record still stopping producer removals. Capacity never refuses
creation. A stale lock — one whose recorded pid is gone, or whose record stays
empty/malformed across several observations — is reclaimed instead of becoming a
permanent stop condition; a live owner is left alone and the producer skips
cleanup with a bounded warning, then still creates its generation. An existing
session-host ownership record makes cleanup skip the cache entirely. A real
filesystem failure or an unsafe entry leaves that generation in place and
reports a warning; startup continues and never claims a cleanup it did not
perform. Generations are removed in deterministic directory-name order; there is
no age, size, or retention policy. `options.replacement` lets the isolated Pi
producer retry its own settled incomplete version root after confirming that
nothing was published; it applies the same live-owner marker check, so a
concurrently filling generation is never replaced. When that root still cannot
be reclaimed (busy/unreadable lock, a real removal failure, or a foreign entry),
the isolated Pi producer continues through confined `pi-<version>.<n>`
generations with no fixed candidate limit instead of stopping startup, and a
read-only reuse pass selects any existing valid generation for that exact
version on later launches. `pin()` only confirms that a reuse selection is a
direct child of its managed cache; it writes no record, and
`generation.release()` settles only the setup admission because the next
producer cleanup reclaims excess generations.

Cleanup is progressive and bounded by the pass. One bounded pass inventories the
type and then removes generations one entry at a time, with deletion as
progress: entries are unlinked (or removed as empty directories) as they are
visited, so a pass that reaches its runtime budget keeps everything it removed
and the next preparation continues from what remains. One pass shares a single
runtime budget (120 seconds by default) and a single progress allowance instead
of resetting either per generation: the budget is checked per entry, and once
the pass has deleted something it also stops before starting another candidate,
so a long run of empty directories or direct-child links cannot be processed
past the budget while the canonical mutex is held. There is no whole-tree
preflight, entry-count quota, or depth quota that could make a large or deep
generation permanently undeletable, and a budget stop is never a no-op: a pass
that stops has already deleted something. A budget stop is reported truthfully
(`cache cleanup stopped at its runtime budget … the next preparation reclaims
more`) and startup continues. Reuse is not idle either: a compatible
source-build or Pi runtime reuse, and a settled preparation, run the same
bounded pass with a per-type target of five and never treat the generation this
launch selected, created, or is returning as a candidate (`keep`). A warm
startup therefore converges older generations without installing, compiling, or
recreating anything.

Removal is a bounded, no-follow walk of one designated generation: links are
unlinked themselves and never traversed, a hardlinked file only loses this name,
and a special leaf (FIFO, socket, or device name) is unlinked without being
opened, so it cannot pin a disposable generation. Leaf names and completed
directories are removed in native batches (`rm`/`unlink`, then an
identity-checked `rmdir` per batch) and directory identities are captured in
argv-bounded native `stat` batches, so a file-heavy, directory-heavy, or
long-path generation keeps pace with the budget instead of paying one process
per descendant or exceeding the platform argument limit; any identity-query
failure aborts that pass with a truthful warning instead of walking on with
missing data, and when the bulk tool is unavailable the same walk falls back to
one no-follow `unlink` per name. Ordinary direct-child entries and nested
content in a selected disposable generation remain subject to those confinement
rules. Partial removal leaves the entry counted for a later retry. These are
public path-API fences, not an atomic sandbox against a malicious same-user
writer. No real user cache is used by the focused tests.

Every in-flight generation carries one `.producer-active` marker, and the
per-cache `.admission.lock` names its owner the same way: `<pid>` plus the
owner's targeted birth identity, written already complete. A marker or lock that
names an identity is honored only while that exact identity still holds, so an
abandoned record whose pid was reused by an unrelated process is reclaimed
instead of pinning a generation. A record written by an older producer is
pid-only and remains readable: it is honored while the live pid's OS birth is
*not* clearly after the record's own mtime (an earlier birth is legitimate
in-flight work, a later birth means the number was reused). Missing or malformed
metadata is never protection, and no real in-flight producer is deleted by
cleanup.

Active sessions are protected by the session host's existing exclusive
agent-directory ownership record ([Recovery](recovery.md) and
[Session host](session-host-alpha.md)), not by cache receipts: cleanup never
implements a second lifetime gate and never stops a launch for capacity reasons.
The source-build/Pi producer keeps its package/version validation, supported
installed-Pi preference, and checksum-pinned fresh Node extraction semantics
unchanged.

The fallback Node wrappers reclaim excess direct-child artifacts under
`.pi-review-gate/node/` before creating another one, using the same best-effort
rules and the same per-agent coordination entry, ownership rechecks, and
destructive-boundary stop. The supported PATH-Node fast route is unchanged, and
no mutable extracted Node is reused. POSIX uses `scripts/node-generations.sh`;
native PowerShell uses an in-memory Reflection.Emit handle identity plus the
same bounded no-follow deletion, live `.producer-active` skips, and stale-lock
recovery; every lock/inventory/removal failure is caught as a bounded warning
before the fresh generation is created. Both natives share the CJS semantics:
one runtime budget for the whole pass, deletion as progress, owner records
carrying a pid plus birth identity, and the same birth/mtime rule for a legacy
pid-only marker or lock. Windows cleanup is native path deletion with reparse
points unlinked rather than entered; it does not claim descendant-settlement
proof beyond that. `tests/session-host-entrypoints.test.ts` includes native
Windows tests selected by the Windows launcher CI job; POSIX mocks/source
assertions are not Windows runtime evidence. For a manual native proof, use a
new disposable `PI_CODING_AGENT_DIR` and a PATH without supported Node, launch
the PowerShell wrapper more than five times with `--help`, and verify every
launch proceeds while older bootstrap directories are actually reclaimed.

## Protocol and compatibility notes

- Pi is independently installed and upgradeable; this project consumes its
  public extension and CLI/RPC surfaces rather than patching or bundling Pi.
- Pi 1.6.0 types extension `render()` output as `readonly string[]`, and a
  `Container` can hand back its cached array while its children are unchanged.
  Where this extension strips its own markers out of native render output — the
  sidebar text-field adapter's body-boundary and caret markers — it does that on
  a copy of the returned rows, so nothing writes into a component-owned cached
  array and the drawn frame, caret, and completion rows stay exactly as before.
- `package.json` overrides linkedom's `htmlparser2` 10 with 11, because the
  `domutils` 3 that 10 needs has known vulnerabilities and no fixed release. npm
  applies overrides only to this checkout's own installs. An install of the
  packed release still gets `htmlparser2` 10 and `npm audit` reports it there;
  linkedom uses only the parser and never calls the affected `domutils` code.
  Do not move the override to 12 as is: it reads everything after a self-closed
  `<script/>` or `<style/>` as raw text, which empties valid XHTML pages.
  Remove the override once linkedom accepts a newer `htmlparser2`.
- The `run-as-binary` executor protocol (`pi-review-executor-jsonl-v1`) is documented in
  [Delegated execution](delegated-execution.md#external-harness-protocol).
- Pre-cutover configuration fields (`decider`, `reviewers`,
  `enabledReviewerIds`, `execution.activeExecutor`, `execution.executorPool`,
  `execution.externalExecutors`) are no longer accepted: strict validation
  (explicit configuration writes and `/review-settings` Save) rejects an
  old-only record with an actionable diagnostic, while startup recovery warns
  about and omits the unsupported fields — never converting them into reviewer
  or worker selections — and doubled records consume the canonical shape alone
  without rewriting the stored record
  ([Configuration](configuration.md#pre-cutover-configuration-fields)).
- The legacy array forms of `externalAgents` and `execution.workerResources` are no
  longer imported: strict validation rejects them, while startup recovery reports the
  unsupported catalog and continues without converting it or rewriting the stored
  file. Migration goes through a published conversion-capable release and an explicit
  Save there ([Configuration](configuration.md#removed-legacy-array-catalogs)).

## Shared native presentation expansion

Expansion is presentation-only and Pi-native: the host toggles each row's
expanded state through its configured expansion binding (`app.tools.expand`,
ctrl+o by default) and passes that state to the registered renderer —
`{ expanded, isPartial }` for tool rows, `{ expanded, outputPad }` for the
extension's own notification messages. The extension registers no competing key
handler; tool rows retain that host-owned state without mirroring it, while
notification rows keep only the local per-click state that is reconciled to the
host's global expansion flag. Expansion never reruns a tool, performs a network
request, polls, or reads logs, artifacts, or history — it renders only data that
was already returned.

One shared core backs every expandable extension row, tool-result and automatic
notification alike (issue #92):

- `src/presentation-expansion.ts` owns the cross-cutting expansion logic for all
  presentation rows: renderer selection (collapsed unless `options.expanded === true`; a
  contributed detail renderer is used only when one exists), the visible failure notice
  when a detail view fails to render, forwarding of host-owned `options` fields unchanged,
  handler forwarding, and a wiring-audit marker. It is never tool-specific — it receives
  an opaque result value, the host's options, the theme, and render context, and a
  consumer whose host contract guarantees extra fields supplies its own fallback options
  (tool rows keep `{ expanded: false, isPartial: false }`, message rows their own shape).
- `src/presentation-hints.ts` owns the native configured hints and width safety
  for every renderer with a contributed expanded view (see below).
- Tool rows consume the core through the thin backwards-compatible adapter
  `src/tool-result-expansion.ts`; `src/tool-result-hints.ts` re-exports the
  shared hint functions unchanged, so existing tool registrations, tests, and
  imports keep their names while the logic lives in one non-tool-specific
  module. Tool content, host-owned state, global keyboard behavior, fullscreen
  per-card click behavior, provenance, and native image presentation are
  unchanged by the extraction.
- Automatic notification messages consume the same core through their own registered
  message renderers, so tool-result and notification presentation stay in lockstep:
  [Automatic notification compaction](#automatic-notification-compaction-92).

Every extension-owned registration with a custom result renderer is covered by
this mechanism, consumed via `src/tool-result-expansion.ts` — 40 of the 42 tools
registered in the top-level runtime (24 web/browser, `ApplyPatch`, `GitRead`, 5
background-shell, `tool_search`, `AskUserQuestion`, and 9 subtask tools).
`GitRead` and `AskUserQuestion` deliberately register no custom renderer; their
results are self-describing text rendered through Pi's default text display:

- `expandableResult(collapsedRenderer, expandedRenderer?)` returns a
  Pi-compatible `renderResult` callback. Collapsed state (or any state before an
  expanded callback is contributed) renders the existing renderer unchanged;
  expanded state renders the contributed detail callback. A detail callback that
  throws or returns a non-component falls back to the collapsed renderer with a
  visible failure notice line so pending, partial, completed, error, and
  cancelled states stay stable and the failure never silently looks like a
  complete summary.
- Collapsed cards are actionable operation/outcome summaries; expanded views
  render the complete original model-visible inputs and results — no additional
  human-view masking, omission, summarization, or truncation is layered on top
  of what the model saw. Renderers reuse the native `renderResult`
  `context.args` (the actual recorded tool-call request) instead of duplicating
  inputs into truncated result-detail copies. Extra execution provenance is
  captured at the actual transport boundary only where the original call cannot
  establish it — for example the worker prompt, captured at dispatch after
  transformations, is retained rather than reconstructed later and labeled
  exact. Data genuinely omitted upstream (retention bounds, dropped log lines,
  uncaptured bodies, genuinely unavailable fields) stays truthfully disclosed;
  nothing is presented as complete when it cannot be shown.
- Centralized native hints (`src/presentation-hints.ts`, re-exported unchanged
  by the `src/tool-result-hints.ts` adapter): the shared wrapper appends
  exactly one native-style `(ctrl+o to expand)` / `(ctrl+o to collapse)` hint to
  the header of every tool with a contributed expanded renderer; family
  renderers emit no expansion hints of their own. The key is never hard-coded:
  it is resolved at render time from the host's configured `app.tools.expand`
  binding, lowercase to match the native tool-row hint casing. The hint is
  width-safe — it rides on the header when the line still fits and otherwise
  moves to its own wrapped row(s) below the card (oversized tokens hard-wrap)
  without truncating or dropping any family line, so the affordance stays
  visible at every width.
- Peer loading happens entirely at session setup, never at render time
  (`src/host-peer-loader.ts`, the established shared loader): soft `require`
  first (the loader's package alias path), then resolution inside the running Pi
  install for a compiled extension entry, which pi ≥ 0.86 loads by native import
  and whose `require()` calls cannot resolve host packages by bare name
  (`src/index.ts` starts it at activation and completes it during interactive
  `session_start`, before pi renders the initial transcript). When the
  separately evaluated pi-tui record has no configured app-level keybindings
  yet, the shared hints core installs the host package's own manager through its
  `KeybindingsManager.create()` static factory (built-in defaults plus the
  user's `keybindings.json` overrides, the same file the running mode reads) on
  that record so a remapped binding resolves exactly as the host renders it; a
  configured initialization that fails installs nothing (no misleading
  defaults), the running session's own manager is never touched, and a genuinely
  unavailable peer degrades to the documented native full presentation instead
  of guessing.
- Interaction stays the host's own: keyboard expansion is the global
  `app.tools.expand` binding, which flips every row's expansion state together,
  and in fullscreen mode the host's per-card click region toggles one card
  without changing its neighbors. Regular mode remains keyboard-only. The
  mechanism registers no toggle state or handler and forwards any handlers the
  inner component defines, otherwise leaving events unhandled for the host's
  region.
- Start/Add lifecycle: `SubtasksStart` and `SubtasksAdd` return before dispatch.
  Their queued view truthfully says the prompt is not yet sent and that no
  captured base commit or worker worktree is available yet — nothing is inferred
  or fabricated. When an actual dispatch event arrives, the original tool card
  invalidates automatically through Pi's native renderer context
  (`context.invalidate()`) and re-renders with the controller's authoritative
  dispatch view: the prompt captured at the transport boundary (after
  transformations), the worker worktree, the captured base commit, and the
  current task state. Rendering and expansion trigger no polling, no fetching,
  and no dispatch.
- Control-character display encoding (`src/tool-result-text.ts`): recorded text
  that contains terminal control bytes renders through `visibleTerminalText` — a
  reversible visible display encoding (ESC as `\u001b`, CR as `\r`, literal
  backslashes escaped first, LF and TAB preserved) applied once at the raw-text
  display boundary. The encoding is not a redaction: nothing is filtered,
  masked, or truncated, and the upstream retention, redaction, and privacy rules
  that run before data reaches the model remain unchanged.
- Native image presentation: screenshot image blocks stay native Pi image
  content in both states; encoded image data is never printed, and the
  `[native image]` line denotes the actual native image component, never
  replacement text.
- The nine `Subtasks*` tools (`src/execution/tool.ts`) contribute their expanded
  detail callback: expanding a result renders a cohesive, provenance-separated
  view of already-returned data — submitted instructions and acceptance
  criteria, the actual steer instruction and continuation text (with any
  adapter-delivered variant shown separately when retained), actual dispatch
  records, and mode-specific evidence reads that are complete (the find query
  and every returned match, the requested range and every returned entry, the
  full returned chunk with its whitespace, and the actual call with its paired
  result or its not-yet-observed state); re-collapse restores the unchanged
  collapsed card. When a captured sent prompt contains the submitted
  instructions verbatim, the expanded Start/Add view shows that overlapping
  block once: the repeated span inside the rendered prompt is replaced by a
  rendering-only marker that names the already-shown submitted text and states
  it is an abbreviation, not prompt content, while worker-specific framing
  around the span still renders exactly; a prompt that differs from the
  submitted instructions (path-rewritten or transformed) renders in full, and
  unavailable captures keep their truthful not-recorded state.
- The five `Shell*` tools (`src/background-shell/index.ts`, `result-view.ts`)
  are wired with per-tool collapsed and expanded detail callbacks. The collapsed
  card shows the actionable job/outcome summary — for `ShellLog` the tail of the
  returned range with a truthful earlier-lines omission count; expansion renders
  the complete actual inputs and meaningful retained results: the full recorded
  command from the original call arguments (never a preview-capped copy), the
  complete returned log range with its range and drop markers, the actual stdin
  input, and the retained stop-all target snapshot. Expansion never re-reads,
  re-fetches, or reconstructs from live job state; restored results without
  structured details degrade to the retained text preview (bounded collapsed,
  complete expanded).
- The twenty-one interactive `Browser*` tools from `BrowserOpen` through
  `BrowserClose` (`src/web/browser-renderer.ts`) share one wrapper
  (`browserRenderResult`): the collapsed view presents concise, tool-specific
  operation/outcome summaries rather than previews of returned diagnostic text
  (opened/navigated titles and URLs, snapshot ref counts and truncation state,
  console/network event and failure counts with cursor and drop accounting), and
  the expanded view renders the family detail callback from `details.response` —
  semantic snapshots, console/error and network diagnostics with cursor and
  retention bounds, allowlisted semantic inspection, history/tabs, interaction
  effect accounting, wait/scroll observations, screenshot capture bounds, and
  close teardown results. Submitted form values (`BrowserFill`, `BrowserType`,
  `BrowserSelect`) come from the recorded call arguments and are shown in human
  expansion without a second masking or truncation layer; the result payload
  itself intentionally does not echo them back to the model.
- The acquisition and search tools (`src/web/tools.ts`,
  `src/web/result-renderer.ts`): `WebFetch`, `BrowserExtract`, and `WebSearch`
  contribute collapsed cards naming the actual request and outcome plus expanded
  views with the effective request settings and the complete retained content —
  every returned block or search result once, with source, index/range,
  continuation and truncation details. Expansion never fetches unreturned blocks
  or re-runs a search.
- `ApplyPatch` (`src/apply-patch/tool.ts`, `result-renderer.ts`) contributes a
  genuine expanded arm: the complete requested patch envelope and the complete
  retained final diff; on partial failure the view distinguishes applied,
  failed, and not-attempted operations and shows the complete retained failure
  detail.
- `tool_search` (`src/deferred-tools.ts`, `src/deferred-tools-result-renderer.ts`)
  contributes collapsed and expanded views showing the actual query, matched and
  newly activated tools, and the real activation outcome, preserving the no-match,
  unavailable, invalid-query, and already-active distinctions from the operation
  record.

`isExpandableResult()` (tool rows) and `isExpandablePresentation()` (the shared
core, set on every callback it produces) provide wiring-audit markers used by
`tests/tool-result-expansion.test.ts` and
`tests/browser-render-registration.test.ts` to prove that every expandable
registration routes through the shared helper, that expand and re-collapse
render through it, that the interactive browser family shares one wrapper
instance, and that expanded views carry the actual recorded inputs (including
content beyond the legacy preview caps and synthetic secret-shaped model-visible
input shown unfiltered). The registered browser tests render through the real
registrations — including image handling, errors, partial and empty results,
long output bounds, and the redaction boundaries — rather than only the module
callbacks. The shared inventory also exercises registered web, discovery, shell,
subtask, and patch tools through expansion and re-collapse with their real
renderers.

#### Tool-row background continuity across a row's resets (#677)

The host frames a tool card in its own `Box`: it pads a rendered row to the
full width and then paints that whole padded row with ONE background span
(pi-tui `Box.applyBg` → `theme.bg(token, padded)`), where the token follows the
host's row state — `toolPendingBg` while the call is partial, `toolErrorBg` for
a failed result, `toolSuccessBg` otherwise. A full reset (`\x1b[0m`) or
background reset (`\x1b[49m`) that survives inside a row therefore cancels that
span for the rest of the row, and the card's own right padding falls back to the
terminal's background. An extension row can carry such a reset in two ways: its
own width wrap closing a continued styled row (for example `wrapToWidth` in
`src/background-shell/result-view.ts`), and retained output that already
contains resets — a diff, a discovery outcome, a subtask record, or shell
output.

The repair lives at the single shared tool-result boundary,
`src/tool-result-expansion.ts`, so every custom tool-result registration gets
it: after the shared presentation core selects the component, each row it emits
has the live theme's bare background OPEN sequence (`theme.getBgAnsi(token)`
for that row's own state) inserted directly after each background-clearing
reset, including a reset at the very end of a row so the host's following
padding stays painted. Which sequences clear the background is decided by
walking the sequence's own parameters, so a reset combined with other
attributes is judged by what the sequence ends up doing: `\x1b[0;31m` clears
the background and keeps a red foreground (the background is re-opened, the red
survives), while `\x1b[0;41m` or `\x1b[0;48;2;0;0;0m` set their own background
after the reset and are left completely alone, and the zero components of an
extended-colour payload (`\x1b[38;5;0m`, `\x1b[38;2;0;0;0m`, `\x1b[58;5;0m`) are
never mistaken for a reset. Parameters are read the way a terminal reads them:
a zero-padded mode (`\x1b[48;05;0m`) is the same mode as `48;5;0`, and
colon-form sub-parameters are recognised, so `\x1b[0;38:2::255:0:0m` re-opens
the background under its retained truecolour red while
`\x1b[0;48:2::0:0:0m` keeps its own background. Inverse video is tracked
separately from the background, as state carried across the sequences of one
rendered row: a row still under inverse video (`\x1b[0;7;49m`, or `\x1b[7m` in an
earlier sequence and `\x1b[49m` in the next) is left alone there, because what a
cell paints is the foreground colour, and the background is re-opened only where
the row turns inverse back off (`\x1b[0;7;27m`, or `\x1b[0;7m` … `\x1b[27m` in a
later sequence). Nothing is removed, reordered, or normalized; no
background close is added (the host's `Box` still ends the completed padded
row, so nothing is painted outside the card); attribute-setting sequences are
left alone so a row's own colours are never overridden; a row without a reset
is returned byte-for-byte unchanged; and a theme without the accessor — or one
whose lookup throws or returns a non-string — renders exactly as before. This
is tool-row presentation only: the generic presentation core, the extension's
own custom-message rows, and the host's renderer-less fallback are untouched.

The gate's renderer decoration owns the same seam in four more places. They
reuse the rule rather than restating it — `reopenRowBackground`,
`toolRowBackgroundAnsi`, `toolRowBackgroundToken`, `toolCallRowBackgroundToken`,
and `withReopenedRowBackground` are exported from `src/tool-result-expansion.ts`
for exactly this — and all four live in `src/tool-protection/coordinator.ts`:

- **The native builtin call rows on the host's default shell**, repaired at the
  gate's existing `pi.registerToolRenderer` seam. Every host builtin call
  renderer reprints a submitted argument, and none of them sanitizes it: the
  shell family reprints `command` (`formatShellCall`), `renderToolPath` reprints
  the path of `read`, `ls`, and `write`, `formatGrepCall` reprints `pattern`,
  `path`, and `glob`, `formatFindCall` reprints `pattern` and `path`, and
  `formatWriteCall` additionally reprints the submitted `content` after
  carriage-return normalization only. A full or background reset surviving
  inside one of those arguments therefore cancels the host `Box`'s single
  background span for the rest of the call row. The decoration wraps the
  component the native renderer returned and re-opens that row's own background
  on its physical rows, before the host's `Box` pads and paints them — the
  native renderer is not replaced, and no second padding or background layer is
  added. The repair is scoped to those builtin families on the host's default
  shell: extension-owned custom renderers already get the rule at the shared
  adapter, and a self-shell row is painted either by the renderer's own
  background callback or by the decoration itself (the next two bullets).
  Because these native call renderers reuse `context.lastComponent` — `write`
  also writes its incremental highlighting cache onto that component — the
  decoration keeps the native component in its own per-row slot and hands that
  back on every pass, never its wrapper. The call region and the result region
  share one `state` object per tool row, so they own separate slots; without a
  usable per-row slot the row keeps the native presentation unchanged.
- **The native `write` failed-result body**, the one builtin result region that
  emits text verbatim: `formatWriteResult` prints the tool's own error text as
  returned, so the same rule is applied to the component the native result
  renderer returned. The other builtins are not wrapped there — `read`, `grep`,
  `find`, `ls`, and the shell family take retained output through the host's own
  `getTextOutput`, which runs `stripAnsi` before painting, so their result rows
  never carry a live reset (witnessed below, not assumed).
- **A self-shell row the native renderer paints itself** — the native `edit`
  header. A tool with `renderShell: "self"` draws its own framing, and `edit`
  paints its header rows through the theme's semantic tool-background callback
  (`getEditHeaderBg` → `theme.bg(token, paddedRow)`) rather than through the
  host's `Box`. Wrapping that component from outside would insert the re-open
  after the renderer's own background close and paint past the card, so the same
  rule is applied one level in: the decoration hands the renderer a view of the
  live theme whose `bg` re-opens, inside the text it is passed, the background
  that same callback is about to paint, using the token the renderer chose — the
  header's own pending or error state, not the host row's state — and then
  delegates to the original theme's `bg` with the original theme as receiver.
  Every other accessor is the original theme's own method bound to the original
  theme, so the native component, the returned header `Box`, `outputPad`, the
  preview cache and renderer state, and every foreground, glyph, and layout
  decision are untouched, and the re-open never lands after the row's own
  background close. A token the theme cannot answer leaves the text alone.
  On both native paths, a theme whose bare-background lookup is missing or
  throws renders the rows exactly as the native renderer draws them — no guessed
  colour, and nothing thrown into the host's render path, which would push the
  row onto the host's own fallback renderer.
- **A gate-painted self-shell row** (`paintAnnotationRow`). A tool that draws
  its own shell (`renderShell: "self"` — the native `edit` tool) gets no host
  framing, so the gate paints every row it emits with the row's own background;
  a reset surviving inside a body row cancelled that span to the card edge. The
  intended background is now re-opened inside the row, before that row's own
  background close, so nothing is re-opened after the card's final close and
  nothing paints outside the card. Only rows this decoration paints change: an
  unannotated native self-shell card keeps the host's own intentionally
  unpainted presentation, and self-shell layout, padding, and execution are
  unchanged.

Presentation audit, run through the real installed Pi host and the pinned
`@xterm/headless` terminal with the built-in `dark` theme, reading every cell
of every card row at widths 40 and 80, collapsed and expanded
(`tests/tool-protection-renderer-host.test.ts`, plus the registered-renderer
checks in `tests/tool-result-expansion.test.ts` and
`tests/background-shell-result-view.test.ts`). The three row states — success,
error, and pending — are walked for the five `Shell*` tools, and all four host
row states a native card reaches (a streaming call with no result yet, a
partial result, a settled success, a settled error) are walked for every native
builtin card and for the native `edit` self-shell header; the other audited
families are witnessed in the single state their fixture produces
(`ApplyPatch` error, `tool_search` and `SubtasksInspect` success, an annotated
`edit` error):

- **Affected before the change, repaired:** the five `Shell*` tools across all
  three row states (both reset triggers, and reset sequences combined with a
  foreground — `\x1b[0;38;5;196m` and the colon-form `\x1b[0;38:2::255:0:0m`
  in the host rows — and a reset combined with the row's own background in the
  indexed, zero-padded, and colon forms); `ApplyPatch` in the error state (the
  retained diff and the partial-failure diagnostic); `tool_search` in the
  success state (the expanded outcome and raw query); and `SubtasksInspect`,
  the witnessed member of the `Subtasks*` family, in the success state with
  expanded detail rows. The pending `Shell*` case renders the family's short
  status line, which carries no reset, so it is witnessed as a row that keeps
  the pending band unchanged rather than as a repair. The other families'
  fixtures carry a plain `\x1b[0m` and `\x1b[49m`; the combined-attribute and
  own-background shapes (including the simpler `\x1b[0;31m`) are asserted on
  the `Shell*` rows and at the adapter level. Each affected case showed cells
  from the reset to the card edge falling back to the terminal background; each
  now keeps the themed band to the edge, with the retained foreground — and a
  retained sequence that sets its own background — unchanged. Also affected
  before the change, repaired, and witnessed on the real host row through the
  production resolver:
  - native `write`, in both regions of its card and all four row states, for
    both branches of its call rendering — the plain-text branch (`.txt`) and the
    syntax-highlighted branch (`.js`) — at widths 40 and 80, collapsed and
    expanded, with a `\x1b[0m` and a `\x1b[49m` in the submitted `content`
    argument and a `\x1b[0m` in the failed result's text, and with each region's
    trigger witnessed on its own (a reset only in `content`, a reset only in the
    failed result's text, and neither). The decorated card
    agrees with the undecorated native card row for row apart from the theme's
    own bare background open (so no glyph, foreground, wrap, or renderer-cache
    change slipped in); a reset-free write card is byte-identical with and
    without the decoration; and the native renderer is handed its own component,
    with the same incremental highlighting cache object, and never the call
    region's component for the result region — across a streamed argument delta,
    unchanged redraws, both expansion toggles, and a settled result. A host
    context with no per-row `state` keeps both regions unwrapped, and that is
    witnessed too: the native renderer is handed its own component again on the
    next pass and can still call `setText` (a failed result) or `clear` (no
    output) on it.
  - the gate-painted rows of an annotated native `edit` error card (a self-shell
    row) at widths 40 and 80, collapsed and expanded, with a reset in the tool's
    own error text; the reset-free annotated card keeps exactly one background
    open and one close per gate-painted row, showing the re-open is inert there.
    The unannotated native `edit` card's unpainted body is the host's own
    presentation and is deliberately not changed.
  - the CALL region of the other host builtins on the default shell — `bash`,
    `powershell`, `read`, `grep`, `find`, and `ls` — at widths 40 and 80,
    collapsed and expanded, in all four row states, with a `\x1b[0m` and a
    `\x1b[49m` carried in the arguments the host reprints (`command`; the path;
    `pattern`, `path`, and `glob`) rather than in the tool's output. Each
    reprinted argument is witnessed on its own: with every other argument
    reset-free, a reset in that one argument adds the holes, and the reset-free
    baseline card has none. As for `write`, the decorated card agrees with the
    undecorated native card row for row apart from the theme's own bare
    background open, so no glyph, foreground, wrap, or renderer reuse changed;
    a reset-free builtin card is byte-identical with and without the decoration;
    and each family's native renderer keeps receiving its own component — across
    a streamed argument delta, unchanged redraws, both expansion toggles, and a
    settled result — with the result region's slot kept separate from the call
    region's. A host context with no per-row `state` keeps those rows unwrapped
    and hands the native component back on the next pass.
  - the native `edit` self-shell header, with path-only arguments (no `edits`
    and no old/new text, which is what keeps the host out of `computeEditsDiff`
    and off the file system), at widths 40 and 80, collapsed and expanded, in
    all four row states. The expected background is read out of the undecorated
    header row — the token that row's own background callback opened with —
    rather than assumed from the host row's state, and the decorated header is
    then painted with that token to the card edge. Every card row keeps its own
    background close, the guard column past the card carries no background at
    all, only rows that already carried a reset inside that span differ at all,
    and every row outside it — including the deliberately unpainted unannotated
    failure body — is byte-identical. A reset-free path is byte-identical with
    and without the decoration, and a theme whose background lookup is missing
    or throws leaves both native paths byte-identical to the undecorated host
    rows.
- **Unaffected, witnessed on the real host row:** the RESULT rows of `read`,
  `grep`, `find`, `ls`, `bash`, and `powershell`. Feeding the same reset-bearing
  text through the tool's output instead of its arguments leaves these cards
  continuous with no repair at all — the host's own `getTextOutput`
  (`core/tools/render-utils.js`) runs `stripAnsi` before painting — and the
  decorated card is byte-identical to the undecorated one, so no repair was
  applied where none is needed. That is the CALL/RESULT boundary this section
  keeps, witnessed rather than inferred; `write` is the builtin on the other
  side of it, and its failed-result body is repaired above.
- **Unaffected, evidenced by the families' own control-notation tests rather
  than by this audit:** the 21 interactive `Browser*` tools and the three
  acquisition/search tools (`WebFetch`, `BrowserExtract`, `WebSearch`) display
  retained control characters through `visibleTerminalText`
  (`src/tool-result-text.ts`), so no live reset is ever emitted into one of
  their rows. Those tests feed real escape bytes in and assert they come back
  as visible `\u001b`-shaped notation, never as an executed sequence
  (`tests/tool-result-text.test.ts`, `tests/web-result-renderer.test.ts`,
  `tests/web-acquisition-renderer.test.ts`, `tests/web-search-renderer.test.ts`,
  `tests/browser-render-registration.test.ts`).
- **Unaffected, reasoned from the pinned host source rather than executed:**
  the renderer-less registrations (`GitRead`, `SessionSpawn`, `AskUserQuestion`,
  `YouShouldKnow`) register no `renderResult` and render through the host's
  `createResultFallback`, which uses that same stripping `getTextOutput`. Their
  presentation with an audit row is witnessed above; a reset-bearing retained
  output through that fallback is not.
- **A separate defect, found and deliberately not changed here:** the Subtasks
  expanded detail view wraps its own retained lines with a plain-text wrap
  (`wrapByDisplayCells` in `src/execution/subtask-result-expanded.ts`) that
  counts code points, so a retained escape sequence landing on a wrap boundary
  is split across two rows. That is escape-splitting inside a wrap, not the
  reset seam, and fixing it would change that family's wrapping behaviour.

Evidence limits: headless VT with the built-in `dark` 256-colour theme only —
no PTY, physical-terminal, truecolour, light-theme, or Windows-terminal
certification, and the originally reported screenshot environment was never
replayed. `powershell` is exercised headlessly through the host's own shared
shell factory (`createShellRenderers` with the powershell prompt, the same call
the shipped tool spreads), not by running PowerShell; no shell, file read, file
write, or search is executed anywhere in this audit.

### Automatic notification compaction (#92)

The same shared core delivers a compact, expandable presentation for the
extension's own automatic notification messages, registered through Pi's public
custom message-renderer API. Exactly five notification families render
compactly:

- `pi-review-subtask-event` — the task title, the actual outcome (reported,
  landed, failed, conflicted, or recovery-required), available aggregate
  progress, and a separate full, usable report-reference line whenever a report
  exists; immediate actionable failure, conflict, and recovery details also stay
  visible collapsed. An in-place execution's settlement is shown through its own
  event state and is never presented as a Git landing.
- `pi-review-bg-shell` — job identity or label, the wake reason, the exit status
  where reported, and immediate actionable failure or match information.
- `pi-review-subtask-watch` — active-work summaries for the watched execution, or
  the one watched task when the watch names a `taskId`, explicitly framed as a
  checkpoint rather than a completion or failure claim.
- `pi-review-scheduled-task-event` — the schedule identity and due occurrence,
  the truthful skipped / not-run / failed / uncertain outcome and the immediate
  action, including retry or duplicate warnings where present.
- `pi-review-scheduled-orchestrator-turn` — the scheduled entry and due
  occurrence only: the collapsed view never claims execution started or
  completed; the turn's full instructions and metadata are one expansion away.

The existing short subtask launch admission and background-ready notices are
unchanged, and hidden messages and native host-owned messages are not touched.

Boundaries shared by all five families:

- Expanding a notification displays all of its current notification text and
  nothing beyond it: no fetch of the linked report, log, or artifacts, no
  polling, execution, or other I/O, and no change to the model-visible payload,
  upstream privacy or retention behavior, delivery lanes, lifecycle tracking,
  wake policy, or scheduler behavior. This is compaction of the delivered text,
  not replacement of it.
- Unknown historical or malformed notification formats fall back to the full
  retained text rather than a potentially misleading summary, and when the
  host's renderer APIs are absent the native full presentation applies instead
  of a degraded guess. A row that falls back to its complete retained text is
  explicitly marked as such, so it carries NO expand/collapse hint in either
  state — the hint would advertise a change expansion cannot make — while a
  genuinely compact row keeps its hint. The signal is explicit renderer state,
  never a comparison of rendered lines, so width, theme, or partial rendering
  cannot disable a real row's expansion. Tool-result rows do not participate in
  this fallback signaling and are rendered unchanged.
- A failure/recovery notification compacts from its curated diagnostic whether
  the diagnostic arrived as structured message details or only inside the
  retained notification text. The text-only path recognizes only the producer's
  own preamble and literal diagnostic-boundary line, validates the embedded JSON
  structurally, and requires its task/execution/kind/state/revision/progress
  identities and its notice/summary/error text to agree with the preamble — so
  unrelated, inlined, or truncated JSON can never be compacted into a misleading
  recovery summary. Valid structured details remain authoritative; nonempty but
  unusable structured metadata is never replaced by a text-derived diagnostic,
  and a diagnostic recovered from text is rejected when it contradicts a
  supplied taskId, executionId, or state. Genuinely unknown, malformed, invalid,
  or identity-inconsistent content keeps the full retained text.
- Each notification renders in the host's own native custom-message card in both
  states: the pi-tui `Box(1, 1, (t) => theme.bg("customMessageBg", t))` boundary
  the default `CustomMessageComponent` uses — one-cell horizontal/vertical
  padding, every row (including wrapped hints and the blank padding rows) filled
  to the terminal width — with the plain body text and family labels following
  the native `customMessageText`/`customMessageLabel` fg tokens (outcome colors
  preserved). Every color resolves through the theme at render time — never
  snapshotted or hard-coded — so the card follows the active theme, including
  nondefault/custom themes and theme changes, exactly like the native card.
  Width safety holds at every width: below the three cells the native padding
  needs, a width-aware narrow path renders with zero horizontal padding and
  clips every row to the exact cell width (the host's own ANSI-aware
  `truncateToWidth`), so no row — including retained wide-glyph content, in
  compact, expanded, or full-text-fallback states — ever exceeds the requested
  width. Clicking any card content or padding location still toggles only that
  item, and tool-result card backgrounds are untouched.
- The host peer modules the renderers read (pi-tui helpers and the native
  key-hint helpers) are resolved through the established shared host-relative
  loader during session setup — before anything renders, with no loading at
  render time. A compiled extension entry cannot resolve host packages by bare
  `require` name (pi ≥ 0.86 loads pre-compiled CommonJS by native import), which
  previously left every notification family on the native full-text fallback in
  real compiled launches; the compiled-launch regression
  (`tests/message-expansion-compiled-launch.test.ts`) now pins the actual
  behavior through pi's public `--extension` seam on a real PTY: compact rows
  with the live configured hint — including a remapped `keybindings.json`
  expansion binding driven by its real keystroke, and a configured-empty binding
  that renders no hint — global expand/contract of the complete retained text,
  and independent fullscreen clicks.
- Keyboard expansion is the same native-configured `app.tools.expand` binding
  the tool rows use, toggling all expandable rows together. In fullscreen mode,
  clicking one notification operates that item only, through the public pi-tui
  `MouseRegion` surface, with each message's local expansion state reconciled to
  the host's global expansion flag. Regular mode remains keyboard-only. The
  extension performs no host patching and registers no competing keyboard
  binding.

Consumer-facing notes for the affected families live in the product guides:
[Delegated execution → Notifications and UI](delegated-execution.md#notifications-and-ui)
and [Scheduled tasks](scheduled-tasks.md#schedule-destinations).

## Model-stream failure reporting (#84)

When an assistant (model) message ends with `stopReason` `"error"` or
`"aborted"`, the host assigns a synthetic error result to every still-pending
tool card and never dispatches those tool calls. The extension reports this
honestly through one shared bridge (`src/stream-failure-report.ts`), consumed by
both tool families (Subtasks* and Shell*) in collapsed and expanded states:

- Capture is bounded and in-memory only (no durable sidecar): the public
  `message_end` event retains allowlisted diagnostics per `toolCallId`
  (diagnostic type, bounded error name/code/message, `phase`,
  configured/recorded transport, `eventsEmitted`, `requestBytes`,
  provider/model/api), with credential tokens, URLs, and private paths redacted
  and every field length-bounded. Raw provider payloads, headers, and stack
  traces are never retained. The displayed and copied host error summary passes
  through the same redaction/bounding contract before it is shown, so the card
  never carries the raw provider text. Records are rebuilt from the session's
  active branch on `session_start` (new/resume/fork) and `session_tree` (branch
  navigation, which does not fire `session_start`) and cleared on
  `session_shutdown`.
- "Not dispatched" is asserted only when the correlated errored assistant tool
  call is retained AND the host render context explicitly reports
  `executionStarted === false`. Anything else renders an honest unknown status —
  never a fabricated execution result. A real dispatch (`tool_execution_start`)
  deletes the record, and an actual toolResult in the session supersedes the
  stale errored assistant message, so real execution always wins over
  stream-failure uncertainty.
- An aborted stream is reported as a cancellation, never a provider failure. A
  recorded fallback transport is described as recorded only — never as a
  completed switch, a performed retry, or a transient/retryable classification.
  Actual tool errors after a real dispatch keep the existing error rendering
  unchanged.
- The model receives one concise sanitized note per unresolved failed attempt
  through the public `context` event (`transformContext`) when the failure
  details would otherwise be invisible to the provider payload (the host removes
  the failed assistant message from agent state on auto-retry). The note is a
  plain user-role message — no tool-result message is ever fabricated — it marks
  quoted diagnostics as untrusted data, states the evidenced execution status
  (not dispatched, or unknown when evidence is missing), and changes no
  retry/transport behavior. At most one note is appended per request (never
  accumulated); an actual toolResult in the built context supersedes the
  uncertain record entirely; a note is re-injected on later context builds only
  until the successful response that followed its delivery consumes it
  (`message_end` fires for every assistant message before `agent_end`), and a
  request that consumed nothing from re-arms it; pending notes are never
  consumed by an unrelated or earlier-turn success. Records excluded by the
  note's attempt and character bounds stay pending and are described by a later
  build, or described minimally when even one full section exceeds the note's
  character bound (with every unresolved call still either described or counted
  by the note's omission marker). The note is contextual only — it is never
  persisted, never claimed durable, and never injected for restored history.
- Limitations: only providers whose pi-ai adapters emit assistant-message
  diagnostics (for example the Codex websocket transport's
  `provider_transport_failure`) produce transport detail; other failures report
  the host error text with an explicit "cause not retained" disclosure.
  Model-visible notes cover only failures captured live in the current session —
  restored history and compacted-away attempts are not re-noted.

## Third-party code

- The background-shell implementation and its tests are modified from Little
  Coder by Itay Inbar and are used under the Apache License, Version 2.0. The
  source files carry modification notices. See [NOTICE](../NOTICE) and
  [LICENSES/Apache-2.0.txt](../LICENSES/Apache-2.0.txt).
- The `ApplyPatch` V4A diff engine and its compatibility tests are adapted from
  the OpenAI Agents JS apply-patch implementation and are used under the
  MIT License. See [NOTICE](../NOTICE) and
  [LICENSES/MIT-openai-agents-js.txt](../LICENSES/MIT-openai-agents-js.txt). The
  canonical envelope parser (`src/apply-patch/envelope.ts`) implements the
  publicly documented OpenAI/Codex apply_patch grammar so patches authored by
  OpenAI models apply unchanged; it is an independent implementation of the
  public format — no Codex source code is copied. Only the headerless update
  application is retained from the upstream engine: create-file mode was removed
  with the legacy structured `operation` argument because canonical
  `*** Add File:` hunks carry their final content directly.
- The saved-session search parser, matcher, and relevance ordering are adapted
  from Pi Coding Agent under the MIT License: v1.1.0 for the query grammar and
  the single-text matcher the settings deny pickers still use, and v1.5.0 for
  the per-field tiered session matcher the saved-conversation catalog follows.
  See [NOTICE](../NOTICE) and
  [LICENSES/MIT-pi-session-search.txt](../LICENSES/MIT-pi-session-search.txt).
  The fuzzy matcher is imported from the pinned `pi-session-host-tui` dependency
  and is not copied. The parser and both matchers live in the shared
  `src/session-host/saved-search.ts` module, which the saved-conversation
  catalog search and the settings deny pickers (issue #463) both use: the two
  surfaces parse one grammar, but the catalog matches conversation fields with
  the v1.5.0 tiered matcher while the deny pickers keep matching one searched
  text (the tool name).
- The session-host sidebar palettes copy Pi Coding Agent v1.5.0's built-in Dark
  and Light theme foreground values (twelve authored colour tokens per
  appearance) into the host-owned table
  `src/session-host/sidebar-theme-colors.ts`, used under the MIT License. See
  [NOTICE](../NOTICE) and
  [LICENSES/MIT-pi-theme-colors.txt](../LICENSES/MIT-pi-theme-colors.txt). The
  values are converted to terminal output by the pinned `pi-session-host-tui`
  dependency's public colour API, never by a copied converter, and no Pi theme
  loader, saved theme, configuration, or running Pi is read.
  `tests/session-host-sidebar-pi-color-parity.test.ts` compares the copied
  values and every converted role against the pinned installed Pi package's own
  theme files, so a drifted copy fails.
