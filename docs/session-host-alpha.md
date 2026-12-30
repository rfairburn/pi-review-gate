# Pi session host (sidebar)

`pi-review-sessions` is this project's recommended terminal host for running
multiple, independent native Pi sessions side by side, on one machine or across
paired machines. It is a separate entry point: it does not replace
`pi-review-gate`, the normal Pi CLI, or either standalone review-gate launcher,
and it changes no native Pi CLI, runtime, version, or public SDK. The
recommendation is documentation guidance only: installing the package still maps
its default `pi-review-gate` and `pi-review-gate-cmd` commands to the standalone
launchers, and you can keep using those entry points unchanged for one ordinary
Pi session. It is not a tmux integration, daemon, or session-adoption layer:
each host owns only the children its own session manager started. Through the
optional
[Network sidebar](#network-sidebar-hosting-pairing-and-remote-metadata), a
paired viewer on another machine can display, type into, copy from, and close
one owner's sessions, create new ones there, and browse, resume, or delete that
owner's [saved conversations](#saved-conversations-on-a-connected-owner). It
does this without adopting, migrating, or synchronizing them: the owning host
keeps every process.

The host's own sessions are Pi sessions, and it can also host a real full native
interactive **Claude Code** or **Codex CLI** session as its own sidebar row beside
them. Pi stays the default: every New-session form opens on Pi, a `SessionSpawn`
call without `kind` starts Pi, and a native row is always an explicit choice. A hosted row is the operator's own CLI as an
ordinary PTY child: the host owns its process, and anything the provider's own
surfaces do not state stays unknown. How a native row
starts, what its row may honestly display, and a safe owned staging tryout are owned
by [Native Claude Code and Codex sessions](native-sidebar-agents.md).

This page documents the host as it ships, not a blanket compatibility guarantee. The host
design uses Pi's public `ProcessTerminal` input and terminal-negotiation path with custom
generated frame composition; it is not a `TuiAltScreen` renderer. Native wrapper,
terminal-input, menu, question, editor, and runtime parity remain under integration
verification.

Component, mock, or socket tests alone do not prove compatibility with a real
native Pi wrapper, and same-host network tests do not establish two-machine,
operator, or platform readiness for the cross-machine features. macOS and Linux
are the intended POSIX host platforms; intended platform scope is not evidence
that end-to-end runtime compatibility has been proven. Windows is not an
unsupported validation target: the host's generic Windows Pi runtime path has
passed real runtime acceptance on native Windows runners on the Pi 1.5.2 that
was pinned for that run. The genuine native Main case (startup, two live Pi
sessions, the public Quit confirmation, original-process and outer-PTY
settlement, and full terminal restoration) and
both cold hosted-source wrapper legs (cmd and direct PowerShell) ran to
completion with no skip, as did the owned bundled-ConPTY reader settlement
case, and the mouse-tracking/SGR and device-attributes protocol witnesses that
live inside those cases passed with them. Every missing prerequisite there is a
hard failure rather than a skip. The narrow device-attributes witness
investigation stays tracked in
https://github.com/rfairburn/pi-review-gate/issues/337 under the broader #334
Windows-host follow-up. That acceptance is measured scope, not a blanket
certification: it covers the host's own Pi sessions on the tested Node and Pi
pins, and it says nothing about other Windows builds or terminal emulators,
physical input beyond what the limitation below lists, true two-machine
operation, or a real Claude Code or Codex TUI. Remaining Windows sidebar/host
runtime acceptance stays tracked at
https://github.com/rfairburn/pi-review-gate/issues/345. CI runs the separate
session-host acceptance matrix in
`.github/workflows/session-host-alpha.yml` — emitting the stable check names
**Windows session host alpha (Node 22)** and **Windows session host alpha
(Node 24)** — qualified by that caller as **Session host alpha matrix / Windows
session host alpha (Node 22)** and **Session host alpha matrix / Windows session
host alpha (Node 24)** — read-only on every enforced trigger and requires its
results before publishing a numbered prerelease. Those names come from the
matrix's stable per-major labels, each paired explicitly with that line's exact
pinned runtime (22.23.5 and 24.22.3), so a later patch or minor floor bump
keeps these check names and the required contexts unchanged; adding or dropping
a supported major stays a separate support decision. Inside that matrix the
real-Main, Network storage, reader-settlement, and cold wrapper-leg steps run
under the acceptance opt-in CI sets, so a completed green matrix job means those
cases executed and passed there rather than being skipped. What the matrix also
runs on native Windows runners is its other enforced tiers — the named-pipe
broker/reporter/protocol components, the pure Windows helper contracts, the
real pinned-provider workspace completion case, and the launcher
witness/deadline regressions — with every missing prerequisite a hard failure
for those tiers. The unresolved physical-input
limitations below are unchanged.

## Known limitation: Windows runtime acceptance

The host's generic Windows Pi runtime path is accepted by evidence rather than
deferral. On native Windows runners with the Pi 1.5.2 pinned for that run, the
real public Main case with two live Pi sessions and the public Quit
confirmation, both cold hosted-source wrapper legs (cmd and direct
PowerShell), and the owned bundled-ConPTY reader settlement case each passed
with zero skips, keeping their original-process and outer-PTY exit and full
terminal-restoration assertions. Complete graceful shutdown is therefore
established for that tested path rather than assumed: the host captures the
pinned addon's own ConPTY output reader at spawn, calls that addon's own drain
and dispose path only after that exact terminal reports its genuine exit,
revalidates the captured ownership chain before invoking anything, and treats a
reader whose settlement it never observed as a cleanup failure instead of
success. No forced exit, process kill, or synthesized result stands in for that
positive evidence. That proof covers the tested Node and Pi pins on the runners'
Windows terminals; it says nothing about other Windows builds or terminal
emulators, or about a real Claude Code or Codex TUI.

Physical input remains the open limitation here, and it stays bounded.
Bundled-ConPTY diagnostics observed genuine native mouse-tracking/SGR requests
and device-attributes negotiation inside the runtime cases that now run; those
protocol observations do not certify physical wheel or selection behavior.
Manual Windows validation has observed mouse clicks working, and that
observation is limited to clicks:
wheel/conversation scrolling and pane-confined selection still require
interactive validation, rather than editor-history navigation or selection
crossing host panes. Sidebar single-click activation and native Main
click-to-focus are described below, but neither certifies Windows physical-input
behavior (#323). Conversation wheel/trackpad scrolling remains outside
this change and separate under #332; scroll-smoothness tuning remains separate
work. A cosmetic child-pane flicker on pointer movement and clicks has been
observed; it is not breakage and not a release blocker (#343). Native
Pi/review-gate startup latency on Windows has been present since before this
release and is unrelated to it (#344). Windows sidebar/host runtime acceptance
beyond the evidence above stays tracked at
https://github.com/rfairburn/pi-review-gate/issues/345.

## Requirements and launch

- **Host platform:** same-machine POSIX macOS or Linux remains the documented
  POSIX runtime scope. Windows now has real runtime evidence on the patched
  Node 22 and 24 lines: on native Windows runners with the Pi 1.5.2 pinned for
  that run, the real public Main case with two live Pi sessions and the public
  Quit confirmation, both cold hosted-source wrapper legs (cmd and direct
  PowerShell), and the owned bundled-ConPTY reader settlement case all passed
  with no skip, with every missing prerequisite a hard failure. That is the
  measured scope: it
  does not certify other Windows builds or terminal emulators, the physical-input
  gaps listed under the known limitation above, true two-machine operation, or a
  real Claude Code or Codex TUI, and the remaining acceptance stays tracked at
  https://github.com/rfairburn/pi-review-gate/issues/345. Earlier Windows
  evidence on Node 22.19.0 and 24.x is historical: it predates the current
  security floors and is not a patched-runtime run. The ordinary standalone
  Windows launcher remains unchanged.
- **Node.js:** at or above its release line's security floor: 22.23.5 or newer
  on Node 22, 24.22.3 or newer on Node 24, or 26.13.1 or newer on Node 26 (see
  [Node.js security floors](getting-started.md#nodejs-security-floors)). The
  managed fallback runtime is the checksum-pinned official Node.js 22.23.5
  archive. Updating this requirement does not update or restart a running host
  or its sessions. Update Node.js, then restart them.
- **Pi:** stable Pi 1.0.4 or newer; the managed fallback the launcher provisions
  and the native UI acceptance fixture are pinned to **1.12.0**, with the
  matching 1.12.0 TUI dependency. An explicit `--pi-executable` (which never
  falls back), an npm-global, or a `PATH` Pi still runs that installation under
  the same 1.0.4 floor and the existing precedence. That pin covers only the
  session host's own resolution: the ordinary `pi-review-gate` and
  `pi-review-gate-cmd` launchers and the reviewer, delegated-executor, and
  compaction-recovery Pi children keep using `PATH` `pi` or their configured
  command, and gain no new managed selection or version check.
- An interactive terminal with both stdin and stdout attached.

Pi 1.10.0 and later no longer play the Radius introduction on startup. If an explicitly
selected older Pi (such as 1.9.1) shows the introduction in fullscreen mode,
press Escape to dismiss it without signing in.

Start the host with the shipped one-command entry points:
`./scripts/pi-review-sessions.sh` (macOS/Linux source checkout),
`scripts\pi-review-sessions.cmd` (native Windows source checkout from cmd.exe or
PowerShell), or the installed `pi-review-sessions` package command. The `.sh`
and `.cmd` entry points retain a supported Node on `PATH` or bootstrap the
source-pinned official Node.js 22.23.5 archive under an isolated per-agent
cache; the installed `pi-review-sessions` command runs the shared launcher
(`scripts/pi-review-sessions.cjs`) directly and requires a supported Node
already on `PATH`. These entry points are additional rather than replacements:
the package's default `pi-review-gate` and `pi-review-gate-cmd` commands still
run the standalone launchers with unchanged behavior.

The Windows session-host source path selects the Microsoft ConPTY implementation
bundled with the pinned `@lydell/node-pty` package through its public
`useConptyDll` option, rather than Windows' inbox ConPTY. The real Windows
acceptance fixtures request the same public option, and the runtime acceptance
above ran on it. This selection alone is not runtime support evidence; the
measured scope and the remaining limitations above still apply. POSIX PTYs and
the ordinary standalone launchers are unchanged.

The Windows validation path uses plain Node named pipes with the existing
per-instance token authorization and the platform's default pipe ACL behavior.
It adds no custom ACL guarantee, explicit remote-client rejection, or
encryption; this is not a same-user sandbox. The broker retains its
32-connection unauthenticated backlog cap and 120-second authentication deadline,
but those bounds do not prevent resource-exhaustion attempts or promise
availability. Node source staging likewise relies on inherited OS ACLs:
requested POSIX mode bits do not establish Windows privacy. Setup uses a fresh
exclusive stage and public Node identity checks. Build, fallback-Node and
Pi-runtime generation subtrees are path-owned disposable caches, including
legacy or failed contents, regardless of individual descendant creator. Excess
generations are reclaimed best effort with confined, unchanged filesystem
identities; a cleanup problem warns and the launch continues, because cache
capacity never stops startup. No custom Win32 pipe application, TLS/PSK layer,
taskkill tree scan, or private process helper is part of the design. These
source paths establish no guarantee of their own beyond the native runtime
evidence above, which covers the host's Pi sessions on the tested Node and Pi
pins.

The host must launch Pi through its actual supported Node CLI entry, not through an
arbitrary shell command. By default, `pi-review-sessions` looks for `pi` on `PATH`,
but accepts it only when that file is a readable (Windows) or executable (POSIX) Node
entry with a standard direct `node` shebang or `env node` shebang. Windows descriptors
use `process.execPath` and the exact canonical readable JavaScript CLI as the first
argument; POSIX keeps direct CLI/shebang execution. A `pi` name that resolves to a shell
shim is not sufficient. Opaque shell or managed-shell wrappers, native/SEA executables,
and complex interpreter flags are rejected before the version probe. For a managed or
custom installation, point to the actual Node CLI entry file explicitly; for example:

```sh
pi-review-sessions --pi-executable /path/to/pi-coding-agent/dist/cli.js
```

That example identifies the kind of path the host needs; it does not promise
compatibility with a particular installer or with older Pi versions. Do not
substitute an ordinary wrapper script for the actual Node entry.

From a source checkout, invoke the script with Node; an installed package
exposes the `pi-review-sessions` command:

```sh
node scripts/pi-review-sessions.cjs --pi-executable /path/to/pi-coding-agent/dist/cli.js \
  --state-root /path/to/session-host-state --sidebar-key f8
```

The host's options are `--help`/`-h`, `--pi-executable`, `--state-root`, and
`--sidebar-key`. `--state-root`, when supplied, must name an existing absolute
private directory and is used only as the root for the host's transient
status-broker transport directory; that owned directory and socket are removed
when the host closes. It is not a Pi agent, profile, settings, or credential
root. Without it, the broker uses the operating system's temporary directory.

The host also owns one **global sidebar roster** in the canonical Pi agent
directory — Pi's `PI_CODING_AGENT_DIR` override when set, otherwise Pi's
ordinary `~/.pi/agent` — under `<agentDir>/session-host/`. That location follows
Pi's native agent-data resolution: it is never the launch cwd, `--state-root`, a
config-file directory, or the package root, so the same roster is visible from
any launch directory. The same private directory holds the host's exclusive
ownership record. One host owns a given Pi agent directory at a time: a second
`pi-review-sessions` host sharing that directory is refused before it constructs
a manager, resolves a roster entry, or starts a child, with a message naming the
agent directory and the ownership record. Ownership is taken only by an
exclusive create and is never stolen, verified around, or repaired, and no
process is inspected or signalled to decide it. The record is removed only by
the host that created it, and only after its owned children settled; an
unsettled shutdown keeps it so a later host refuses instead of racing children
that may still be running. Taking that ownership and the launcher/producer's
destructive cache reclamation share one short-lived per-agent coordination entry
in the same private directory (`session-host/host-coordination.lock`). It is a
mutex with a fixed protocol, never a second lifetime record: the record (`pid`
plus a targeted single-pid process-start identity) is written complete in a
private candidate and published with an atomic no-overwrite hard link, so no
reader ever sees a half-written entry and a paused publisher only loses the link
race. The identity is one exact per-platform token — `linux:<boot
identity>:<starttime>` from that single pid's `/proc/<pid>/stat` (no procps
needed), `darwin:<ps lstart>` from one targeted `ps` query, or
`win32:<StartTime>` from one targeted native PowerShell query — and a record is
honored only while its pid is alive *and* still reports the recorded token.
Dead, malformed, or pid-reused metadata is therefore reclaimed and can never
gate startup on any supported platform, while a current holder is honored. When
that single-pid identity genuinely cannot be established, no record is published
at all (the mutex is reported unavailable and the launch continues), so a weak
pid-only record can never pin a later start. A live holder is a producer inside
its own bounded destructive critical section, so this host waits for it instead
of claiming ownership behind its back — with no elapsed-time release — and a
genuine unremovable-entry failure is not turned into a verification gate
(ownership still proceeds, and producers keep rechecking the record). The
selection itself is protected by a coordinated handoff rather than by a
last-moment proof: the launcher takes that same entry before its final selection
revalidation, the host-entry load, and the host's ownership claim, revalidates
the prepared build artifact and Pi runtime with the launcher's existing
validation authority inside the hold, re-prepares or reselects them when a
concurrent preparation reclaimed them, and hands the entry back once the host's
exclusive ownership record exists. There is no new startup refusal for a cache
this launcher pruned itself. The running Node is already protected for the
session by the bootstrap producer's transient live generation marker. Malformed,
oversized, unsafe, or unreadable roster state is reported truthfully and
left untouched: nothing is restored from it, persistence stays disabled, and
nothing overwrites it. Host shortcut settings and the defaults are described
below. Put native Pi arguments after a literal `--`; allowed arguments retain
their original order and bytes. There are no initial host `--workspace`,
`--profile`, or `--label` options.

### Startup permission repair

Before opening the sidebar or restoring sessions, the host checks its own
`session-host/` storage. If permissions need repair, answer **Yes** to fix
and verify the recognized items before continuing. **No** (the default)
exits without repairing. If the host cannot safely inspect or verify storage,
it exits. A failed repair can leave some permissions already tightened.

On Linux and macOS this means `0700` for directories and the executable hook,
and `0600` for data files. Windows uses private access lists. The check covers
the roster, ownership and coordination files, appearance and shortcuts,
Network storage, MCP name, Claude attachment routes, managed associations,
stable Codex hook, terminal diagnostics and application log segments. It does not change the Pi agent
directory, unknown entries, review checkpoints or worker output. An ordinary
POSIX umask of `0002` is supported. Repair cannot undo earlier exposure of
secrets such as a peer private key.

### Host resources

On desktop, choose **Settings → Host resources**. The right pane always
opens on **Local**. Click **Host: Local** or press **Enter** to pick another
host, just as in Review settings. Each change requests a fresh snapshot.
Use the same row to switch again, including back to **Local**. Scroll with
**↑**/**↓** or the mouse wheel, press **R** to refresh and **Esc** to go back.

On Android, open **Hosts** and choose **Actions → Host resources** on the
host's card. The dedicated screen describes the session host, not the phone.

The host reports its OS family (such as `darwin`, `linux` or `win32`),
native architecture, CPU usage, free memory and free space for each volume,
identified by mount path or drive.
Missing measurements appear as unavailable. For example, if the host reports
two volumes but no CPU reading, you can still check both volumes.

Opening the view requests a fresh snapshot. Choose **Refresh** to request
another. The view does not poll. Dismiss it to return to the previous view;
the sidebar shows no persistent resource readings.

### Sidebar Settings and themes

The sidebar's **Settings** entry appears above **Quit host** and groups
**Theme**, **Network**, **Host shortcuts**, **Host resources**, and **Logging**.
Network and Host shortcuts open
their existing controls as submenus rather than separate roster actions; their
permissions, defaults, and session routing are unchanged. Back returns from a
submenu to Settings, and closing Settings returns to the roster.

Choose a Pi-styled **Dark** or **Light** sidebar theme through Settings. The
host applies the choice live after saving it in its own
`<agentDir>/session-host/appearance.json`, using the same per-agent scope as the
roster and host shortcuts. An absent appearance file uses Dark without creating
a file. The file has the strict shape `{"version":1,"theme":"dark"}` (or
`"light"`). An unsafe or unreadable file is left untouched: the host shows a
bounded refusal while keeping Dark available for display, and a later theme save
will not replace an invalid existing record. A failed save keeps the previous
active palette.

The two palettes use Pi's OWN built-in Dark and Light foreground colours, copied
from Pi 1.5.0's published theme files and converted once through the pinned Pi
TUI colour API (attribution in [NOTICE](../NOTICE) and
[LICENSES/MIT-pi-theme-colors.txt](../LICENSES/MIT-pi-theme-colors.txt)); no
generic terminal palette colour is substituted. The agent/lifecycle status value
uses Pi's success green for a running agent (bold), Pi's muted grey for a
positively idle agent and for an empty `none` input value, Pi's warning colour
(bold) for waiting and pending input, Pi's dim colour for an unknown or exited
agent, and Pi's error colour (bold) for a failed state. The harness name before
the state (`Pi`, `Codex`, or `Claude`) has its own unbolded colour. The `input`
label word, the generic `agent` label, and the `|` separator stay in the pane's
normal text colour, so a status colour always carries the state word rather than
replacing it. Each number on a
card's background row is coloured on its own: 0 in Pi's muted grey, 1-2 in Pi's
success green (bold), 3-6 in Pi's warning colour (bold), and 7 or more in Pi's
error red (bold), uncapped, so a session with more intended work reads hotter.
That red is activity intensity only — it never reclassifies the row's status,
notice, or lifecycle, and a busy card never reads as a failed one. The
`bg tasks` and `shells` label words, the spaces, and the `|` separator stay in
the pane's normal text colour, and an `unknown` count takes the same dim colour
an unknown agent status uses: only the value words are painted, and the row's
wording and honest unknown handling are unchanged. The sidebar's own title, the
navigation highlight, the active conversation's title, and the scrollbar roles
likewise take Pi's accent, link, body-text, track, and thumb colours for the
chosen appearance.

This is colour only: the wording, the state classification, and which facts are
shown never change. The sidebar works with only remote sessions and no local Pi
session running: Pi's saved theme is not read or synchronized, and changing this
theme neither restarts sessions nor changes any local or remote session's own
theme. Status text and the distinction between the navigation highlight and the
active Main conversation remain visible. The base sidebar background uses the
terminal default, like Pi's normal chat viewport; choosing a foreground palette
does not force a black or white pane background. The host never queries the
terminal for its palette, follows a custom or adaptive theme, or adds a colour
setting: the operator's explicit Dark/Light choice is the only input.

### Review-gate settings (disk-only)

**Settings → Review settings** opens on **Local** even when a remote row is selected. Its
**Host** picker also offers connected hosts that allow remote configuration of review settings.
The same sidebar editor reads the selected host's saved `/review-settings` values and scoped
model and reasoning choices, then keeps edits in a local draft. Only an explicit **Save** (or
Ctrl+S) writes the selected host's config. Cancel, root Escape, and close discard the draft;
switching hosts asks before discarding a changed draft. New sessions on the destination load
the saved settings. Running Pi sessions keep their effective configuration and pending work.
Local Reviewers shows whether existing hosted sessions have review hooks.
Remote saves explain when relaunch is required without using the viewer's own
session state or sending the destination's session inventory to the viewer.
The host applies a changed Primary evidence method to open Claude Code and Codex review
windows without changing a running reviewer's inputs. No hidden Pi session or remote UI is opened.
Coverage, exit semantics, tool-inventory limits, and boundaries are owned by
[Sidebar review-gate settings](settings.md#sidebar-review-gate-settings-disk-only).

### Host application log

Each sidebar host writes one local, chronological JSON Lines stream to
`<agentDir>/session-host/application.jsonl` on Linux, macOS and Windows.
`<agentDir>` is the native Pi agent directory (`PI_CODING_AGENT_DIR`, normally
`~/.pi/agent`). The host that owns this directory writes the file, not each
child or each viewer. No viewer or log upload is needed. This is separate from
[terminal parser diagnostics](#terminal-parser-diagnostics).

In **Settings → Logging**, open **Level** to see the five choices. The menu
marks the current choice. Click a row or use Up, Down and Enter to choose a
level and return to Logging. Click in either rotation value to place the cursor.
Choose **Save** below the fields to apply the changes immediately or **Cancel**
to discard them.

The following example shows the defaults in `session-host/settings.json`:

```json
{
  "version": 1,
  "logging": { "level": "info", "fileMiB": 10, "files": 5 }
}
```

| Saved setting | Environment override at host launch | Meaning |
| --- | --- | --- |
| `level` | `PI_REVIEW_GATE_SESSION_HOST_LOG_LEVEL` | `off`, `error`, `warn`, `info` (default), `debug`; each includes more severe events |
| `fileMiB` | `PI_REVIEW_GATE_SESSION_HOST_LOG_FILE_MIB` | Positive whole MiB per file |
| `files` | `PI_REVIEW_GATE_SESSION_HOST_LOG_FILES` | Positive whole number of files **including** the active file |

Overrides win per field, including after an edit, and are not saved. An invalid
or empty override refuses startup and identifies the variable to fix. An
invalid effective logging field in a readable settings file disables logging
and opens the editor with a warning. Correct it and save to enable logging.
Changing these settings does not change the separate terminal diagnostic log.

Before a line would exceed the file budget, the active file rotates to `.1`,
the previous `.1` to `.2`, and so on, losing the oldest segment first. By
default this retains up to about 50 MiB per host, not a fixed number of days.
Lowering `files` prunes excess segments on the next write. Turning logging
off leaves existing files in place.

After an interrupted write, the writer checks the end of a recognized active
log before appending. It preserves complete records, including a final JSON
value missing only its newline, and drops a torn final fragment. This does
not repair earlier corruption or change the host's directory ownership checks.

All levels use operational metadata only. Names, paths, raw prompts, answers,
conversation text, credentials, tool contents and free-form errors do not
belong in this log. Identifiers are opaque: compare them for equality rather
than interpreting them as display names. Treat the files as private: timings,
activity patterns and stable identifiers can still reveal relationships.

#### Tracing an incident from the files

Read the highest numbered segment first, then `.1`, then the active file.
For example, in the host state directory with the default retention, this
prints selected fields in file order (omit segments that do not exist):

```sh
jq -c 'select(.event) | {time,event,level,sessionId,correlationId,reason,outcome,durationMs}' \
  application.jsonl.4 application.jsonl.3 application.jsonl.2 application.jsonl.1 application.jsonl
```

Start with the time window and `run` (one writer lifetime; changing retention
or re-enabling logging can start a new one). Filter on `sessionId` (the host
row) and follow `correlationId` across phases. Use `conversationId` where
available to follow provider identity across row replacements. `time` is the
writer timestamp; `observedAt` is the event source's Unix time in milliseconds.
Compare durations within operations rather than assuming clocks on different
machines agree. An operation or wait of at least one second is marked `slow`;
`event-loop.delay` reports at least 250 ms of excess delay on a one-second host
timer. Neither measurement imposes an application timeout.

- **Roster after reboot:** find the last successful `roster.save` and check
  for later failures, then compare the next `roster.restore`. `roster.fit`
  means entries were omitted to fit, not that the resulting save failed.
  Compare `bytes` with `limitBytes` and local entry counts with their limit.
- **Waiting to unknown:** follow `question.answer` and `status.change` for the
  same row. Compare `previous`, `current` and `reason`: loss of observation
  or a disconnect does not prove the agent stopped or the answer was lost.
- **Slow prompt:** compare `prompt.submit`, `prompt.queue`, `prompt.accept`
  and `prompt.start` with the previous `review.capture`, `review.compare`,
  `review.invoke`, `review.settle` and `review.complete`. Check which operation
  was still outstanding, rather than attributing the whole gap to model startup.
  In Pi, `parentId` links a review to its prompt and `previousId` links delayed
  input to a review. If the hooks cannot be matched, no wait is inferred.
  Claude Code and Codex use the provider turn when available; `executionId`
  distinguishes hooks and `parentId` links reviewer invocations to the hook.
  A forwarded prompt means the hook released it, not that processing began.
  `review.settle` records the assessment; `review.complete` records what the
  caller did with it, not another verdict. A native `review.handoff` is the
  broker's separate observation of feedback transport, not a read receipt.
- **Stale relay:** match peer and route identifiers in the owner, relay and
  viewer logs. Check disconnect, retry, route changes and `network.roster`
  on each host. A reconnect or a forwarded frame is not proof that the viewer
  received and applied a fresh roster.
- **Missing callback:** follow `executionId` and `taskId` from launch through
  review and landing, then examine callback attempts, outcomes and misses.
  `sent-unconfirmed` means a native sender accepted a message, `turn-started`
  that Codex reported placement. Neither is a read receipt. For tracked Pi outcomes,
  `callback.receipt` with `delivered` proves injection into the transcript,
  not processing. `unknown` means injection was not confirmed before tracking
  ended; it is not a confirmed miss.
  For native callbacks, follow `callback.recovery` by `correlationId`. A
  Codex `paused` transition requires evidence of the user's interrupt. A
  different loss can change that same episode to `disconnected`, retaining
  its missed count. `recovered` ends the episode; it does not replay events.

This is best-effort evidence, not the durable recovery record. Early failures
before directory ownership, provider events not exposed to the host, events
lost during transport or writer overload, and a crash before flush can leave
holes. Check for `log.dropped` (transport or writer change), `dropped` (writer
backlog), `event-omitted` (oversized record), filtering and rotation before
interpreting an absence. Writer headers and totals can appear at any enabled
level. `host.stop` precedes the final flush and directory release; it cannot
confirm either. A storage failure warns and disables the writer for that host
run. No event is evidence of raw keystrokes or hidden provider processing.

### Host shortcut configuration

The host's two keyboard actions have independent bindings. They share
`<agentDir>/session-host/settings.json` with [Logging](#host-application-log),
under the same native Pi agent directory used by the roster. If this file is
absent the host still reads the old `session-host/keybindings.json`. Saving
shortcuts or logging writes the new file and retires the validated legacy file.
If both exist, `settings.json` wins. A successful save still retires the old
file if it is valid and unchanged; unreadable, unsafe, invalid or changed
shadow files are left alone. The file is separate from Pi's
native `<agentDir>/keybindings.json`, workspace/project keybindings,
`/review-settings`, and review-gate configuration. A missing host file uses
defaults without creating the file: `toggle` is `alt+left`, and `returnToMain`
is `alt+right`. For example:

```json
{
  "version": 1,
  "toggle": "f8",
  "returnToMain": "f9"
}
```

**Settings → Host shortcuts** opens the existing host-owned editor. Tab switches
between the two configured fields; the current native form submit binding saves,
and the current native cancel binding cancels. Save validates both configured
chords and the effective pair, then atomically writes the file and applies the
bindings immediately. Cancel changes nothing. A failed or invalid save keeps the
editor open with an error and keeps the previous file and active bindings. The
editor shows configured values, not an active legacy override.

Each action takes one supported chord string. Supported chords are modified letters,
digits, symbols, and navigation keys using the pinned matcher's `ctrl`, `shift`, `alt`,
and `super` modifiers, or unmodified F1-F12. Shift-only navigation chords (such as
`shift+left`) are supported; Shift-only printable keys remain ordinary typing. Plain
navigation, Enter/Return (including Ctrl+M/Ctrl+J), Space, Escape, Ctrl+[ (Escape),
Ctrl+C, and duplicate bindings are refused; modified function keys and unsupported
special keys are also refused.
Equivalent modifier order/case is canonicalized, and legacy aliases recognized as the
same packet by Pi's pinned matcher are refused too (for example, `ctrl+-`/`ctrl+_` and
`alt+f`/`alt+right`).
Omitting an action in a version-1 file keeps that action's default; there are no aliases
for actions and no disabling value. Invalid saved chords or overlapping bindings
select the default pair and open the editor with a warning so you can correct them.
If both sections need correction, Logging opens first. Malformed JSON, an
unrecognized file schema, an unreadable, oversized, symlinked or otherwise unsafe
file still requires manual repair: the host refuses startup rather than overwrite
settings it cannot read safely.

The existing `--sidebar-key` option remains a legacy toggle-only override. It
uses the same supported-key validation and takes precedence over the file's
`toggle` value. The editor identifies the override explicitly; Save still writes
the configured toggle, while the command-line override remains effective for
that run. If the override and configured return chord collide at startup, the
host warns and uses the default pair instead of applying the override. Save
refuses a conflict with an active override. No additional
command-line options are introduced.

Bindings change only the existing host actions. The toggle keeps its two-step
behavior: a hidden sidebar is shown and focused; a visible sidebar with Main
focus only moves focus to the roster; and a sidebar-owned focus hides and
returns to Main. The return-to-Main chord remains roster-only: it focuses the
existing Main input owner without selecting the highlighted sibling, hiding the
sidebar, resizing children, or changing active-session identity, and only when
the selected roster entry was completely drawn. Its held repeat/release stays
fenced; in Main, a fresh return chord is native input. Forms, the Saved picker,
and confirmations consume the return chord. Existing paste opacity,
focus/visibility ownership, input routing, and action safeguards are unchanged.
Ordinary arrow/Enter/Space navigation, other session actions, mouse behavior,
review authorization, and native Pi bindings are not remapped.

There is no automatic collision rejection against native Pi bindings: the host reserves
its chords only in the existing host contexts, so native Alt+Left/Alt+Right editor or
tree bindings may be intercepted while their corresponding host action is active. The
terminal and operating system must deliver a chord for the host to match it; in
particular, Super chords require a terminal/platform combination that sends them.

Parent startup arguments apply to **every new instance**. The host rejects
`--continue`/`-c`, `--resume`/`-r`, `--session`, `--session-id`, `--fork`,
`--session-dir`, and `--no-session`, including attached-value spellings, so
children cannot attach to the parent's or another selected conversation.
Rejection happens before setup or instance creation; diagnostics identify the
option, never its value. Ordinary option values and arguments after Pi's own
`--` terminator remain data, not forbidden options. Native Pi environment
configuration is otherwise shared with other Pi sessions, but a nonempty
inherited `PI_CODING_AGENT_SESSION_DIR` is explicitly rejected by the host
startup guard and launcher before setup or dependency construction. With that
override unset, Pi uses its ordinary session-storage default. Native commands
inside an individual window, including `/resume`, remain unchanged. Saved
conversation selection happens only through the sidebar's deliberate
Saved conversations picker (below); parent startup arguments still cannot select
a session.

Every native Pi row of one host shares that host's **one** validated agent
directory. The sidebar roster, the host's exclusive ownership record, the Saved
conversations catalog, and the managed Pi runtime cache all resolve there, and
every child launch re-pins it, so a hosted child cannot repoint its own profile
and split that directory's ownership domain in half. Select it host-wide with
Pi's native `PI_CODING_AGENT_DIR` before starting the host: the host resolves and
validates it once, locks it for the run with its ownership record, and finds
Saved conversations in it. Each row still keeps its own process, workspace,
conversation, and effective in-session state, but no row gets its own saved
settings copy: the saved Pi configuration in that one directory — settings,
keybindings, and skills — is shared native configuration that every row reads.
Pi added the command-line form `--agent-dir <dir>` in 1.7.0 and parses it the
same way in 1.12.0. It is therefore not accepted as a parent
startup argument. It is declined by the same startup guard — before application
setup and Pi runtime discovery, and again defensively before any child is
prepared — with a fixed diagnostic that names no directory. That boundary is the
shared launcher and child guard: the `.sh`/`.cmd` entry points can still probe or
bootstrap their pinned Node before the launcher receives the arguments. Because
Pi applies the flag with an early raw scan of the arguments it receives, the
guard matches that scan rather than normal option parsing: an override after a
value-taking flag (`--model --agent-dir <dir>`) is still declined, and the
wrapper's own `--scheduler` removal never launders one. Two separate rules then
apply, and they are not the same test. The first literal `--` ends the early
profile scan, so nothing after it can select a profile for that launch. Whether
those later tokens are message and file data is decided by the ordinary parser:
only where it also reaches that token as a delimiter do they stay plain data, and
the next paragraph covers a case where it does not. The attached
`--agent-dir=<dir>` spelling is not a profile selection in either release: it
stays ordinary unknown-extension-flag data, exactly
as native Pi treats it. Fresh-sibling composition does not inherit what follows
that delimiter, but it is not the safeguard. A value-taking option can consume
`--` as its value (`--name -- --agent-dir <dir>` makes `--` the old title), and
composition drops that whole `--name` pair, so the surviving
`--agent-dir <dir>` tokens can land in the child's own early option area where
Pi's profile scan would honor them. The same startup guard runs again on the
composed child arguments and declines that launch, so a reconstructed override
fails closed instead of starting one child on a second profile.
This changes nothing about standalone Pi: `pi --agent-dir <dir>` outside the
session host still selects that profile. The host's version floors and
selection order are unchanged; an explicit `--pi-executable` still wins.

The launcher rejects unsupported platform, Node version, non-interactive use,
and runtime-role contexts before starting a host. A completed Pi discovery (the
validated CLI entry, its package version, and its filesystem identity, keyed to
the explicit/PATH context) is reused on later launches, so a current sidebar
start performs no global npm-root query, no `pi --version` probe, and no
managed-runtime cleanup; an explicit or PATH change is honored by falling back
to full validation without rebuilding the application. Every launcher — Pi
(`.sh`/`.cmd`), the web wrapper, and the sidebar (`.sh`/`.cmd`/`.ps1`) — then
asks ONE shared authority (`scripts/prepare-application.cjs`) whether the
prepared application is current. That decision is a fraction of a second: it
reads a small bounded marker plus a completion receipt, and stats only the paths
those records name. A current start runs no install, compiler, staging step,
artifact inventory, runtime fingerprint, Python probe, skill copy, or cache
cleanup.

Installed packages are identified by their full exact version (for example
`0.1.0-dev.180`), so a prebuilt consumer never compiles. Source checkouts are
identified by a bounded index of the application inputs — `package.json`,
`package-lock.json`, `tsconfig.json`, `src/`, `scripts/`, and `skills/` —
captured during preparation. A recorded file's size, inode, device, mode, and
modification/change times decide whether anything moved; only a metadata change
triggers the small input checksum, which distinguishes a real edit from a
touch-only change. Only the explicit input roots are walked; other checkout
trees, including top-level `node_modules`, `dist`, `.git`, `docs`, and `tests`,
are not scanned or hashed. Added, edited, or deleted inputs invalidate;
irrelevant or touch-only changes do not. A prepared generation is immutable
installed code and keeps the same source identity as the checkout it came from,
so starting a launcher from a prepared root never rebuilds recursively and never
overwrites the checkout's freshness state.

A genuine miss is updated automatically — no confirmation — under one
preparation lock, so concurrent launchers never duplicate the same update.
Staging and locked `npm ci --include=dev --ignore-scripts` plus the
stage-installed TypeScript compiler run in a fresh inactive generation, never in
the live checkout's `dist/` or dependencies, and never through the package build
script's recursive clean step. Readiness is published only after installation,
compilation, required entries, and input coherence all succeed: a marker names
the prepared root and its filesystem identity, and a completion receipt inside
the generation records its own identity and the exact inputs it was built from.
A failed, cancelled, or raced preparation publishes nothing and preserves
everything it did not own. Markers and receipts are freshness/coordination
state, not protection against a same-user writer forging both artifacts and
metadata; filesystem identity fences are not an atomic filesystem sandbox.

Every consumer publishes a small pid+birth lease before it uses a prepared root
(a generation, an installed package never needs one, and a managed Pi runtime is
leased for the same lifetime), and every destructive pass preserves leased
roots. A lease names the native process that will actually run the code: a POSIX
wrapper execs the launched application, so the shared CLI binds its invoking
parent's native pid rather than a shell-provided number. Managed-runtime
selection and lease publication are one coordinated step, so an update cannot
delete a runtime between selection and leasing; a lease that cannot be published
stops that selection instead of using unprotected code. For a managed Pi runtime
that stops the launch with an error, even when another Pi copy could be used. An
unsupported or invalid copy is still passed over as before. The lease and the
selection decision are taken under one short coordination entry, so an update
cannot reclaim the code a live Pi, web, or sidebar process selected. Consumer
inventories are bounded: an incomplete or unreadable lease view skips
reclamation rather than ignoring consumers it could not see, and unknown entries
are never deleted as stale leases. Development-build, fallback-Node, and
isolated-Pi caches each target **five generations**, counted independently.
Application preparation does not reclaim at admission; one coordinated,
lease-aware pass runs after the completed generation is published, and a current
start performs no cleanup at all. A build's npm home/cache/temp residue stays
inside its one generation; Pi stages and publishes inside its own version root
without an extra generation. Partial npm output stays in a contained `.setup`
directory until validated `node_modules` publication, so another launcher cannot
reuse a half-install.

Cleanup never refuses creation. Stale or malformed non-live lock artifacts are
reclaimed rather than permanently disabling pruning, and missing/malformed
legacy lifetime records do not protect cache contents. A live producer lock or
actual cleanup failure is reported as a bounded warning and the launch
continues, so five or more legacy generations can never block startup. One
cleanup pass shares a single runtime budget and deletes as it walks, so a large
or deep generation makes real progress instead of being refused forever by a
whole-tree bound; the next preparation continues from what remains. Each settled
preparation (and each managed-Pi reuse) runs the same bounded pass toward five
and never treats the generation the launch is using, or any generation leased by
a live consumer, as a candidate. Destructive reclamation and the session host's
ownership acquisition are mutually exclusive through the same per-agent
coordination entry described above: cleanup holds it only while it removes
excess generations and creates its own, rechecks the ownership record after any
wait or stale-lock recovery, and rechecks it again at every destructive
boundary, so a host that becomes the owner mid-pass keeps the remaining
generations. When that entry is unavailable (a busy live holder or an
unremovable artifact) cleanup is skipped with a truthful warning and the launch
continues; a special leaf (FIFO, socket, or device name) inside the
producer-owned cache is unlinked without being opened. Active sessions stay
protected by the host's own exclusive agent-directory ownership record; cache
entries are not a second lifetime gate, and no consumer is killed to obtain
space. No age/size quotas, per-file creation receipts, mount censuses, or
checkpoint/history cleanup are added; the `.producer-active` marker and the
per-cache admission lock name their owner as `<pid>` plus a targeted birth
identity, so a reused pid never pins a generation, while a legacy pid-only
record is still honored for its genuine owner (a pid whose birth is not clearly
after the record's mtime). A birth query that temporarily fails is not a proven
mismatch: a live destructive holder's entry is honored (cleanup skips, ownership
acquisition keeps waiting) instead of being reclaimed as stale mid-deletion, and
only a real different identity proves reuse. An incomplete fixed-name Pi version
root that cannot be reclaimed falls through confined `pi-<version>.<n>`
generations without a fixed candidate limit, and later launches reuse any valid
generation for that exact version, so it also cannot stop startup. Settled
failed or aborted setup is reclaimed by a later cleanup, and an incomplete Pi
installation can retry the same version through identity-checked replacement.
Ordinary package scripts are unchanged.

The fallback Node wrappers reclaim excess direct-child artifacts before creating
another one, using the same best-effort rules; a failed deletion warns and the
launch proceeds. Pinned-digest verification, member validation, and fresh
extraction stay on ACTUAL Node installation or update; a previously completed
fallback runtime is reused when its recorded pinned identity, direct-child
generation path, Node/npm entries, filesystem identity, and cheap version probe
all still match, so a warm fallback launch performs no download, extraction, or
tree scan. A reused runtime is protected by a per-consumer pid+birth liveness
record that every native reclamation route honors and that is reclaimed once
that consumer exits; a stale completed-runtime record is replaced by the next
successful installation instead of forcing a download on every later launch. The
currently marked generation is protected while a replacement installs. The
supported PATH-Node route is unchanged. POSIX and native PowerShell both recover
a stale lock and never enter reparse points/links. Native Windows cache cleanup
is ordinary native deletion without a descendant-settlement claim; remaining
Windows host/ConPTY parity work is tracked separately. Protocol and native proof
boundaries are described in
[Development](development.md#producer-owned-disposable-cache-cleanup). Setup
preserves trusted original `NODE_OPTIONS` and provider values while removing
only stale host capabilities. Before starting the host, the launcher also
refreshes the shipped skills under `~/.agents/skills/` from the same canonical
publication manifest as the review-gate wrapper — orchestrator (with its
recovery runbook), execution, research, and completion — followed by the
ownership-safe pre-#151 generic-location migration, so a direct sidebar launch
needs no wrapper prerequisite; byte-identical installed files are reused
untouched on repeat launches. Setup failures stop startup rather than falling
back to a shell wrapper. Explicit, npm-global and PATH selections inside a
managed Pi generation keep the existing package/version validation and
alias-containment checks before the version probe, and the selected generation
is leased for the launcher's lifetime so cache cleanup preserves it. Normal
POSIX host shutdown keeps the existing ownership/cleanup guards for the agent
directory; cache cleanup is independent of the numeric exit status. Cache
metadata is coordination, not a same-user security sandbox. Installed
compiled-package startup does not inspect or clean the application build cache.
The Pi and web launchers use the same shared current/update decision and
component markers.

## Starting and owning sessions

The host opens on a welcome/sidebar picker; it does not implicitly launch a Pi
session or treat its own startup directory as a workspace. It automatically
restores its globally persisted roster, so a host started from **any** launch
directory begins with the rows it remembered last time, in the same order —
including a remembered row that could not be restarted, which keeps its own
position as a bounded error entry. Restoration runs before any deliberate user
action is admitted, and the remembered active entry becomes the active Main
input owner only when no deliberate user action happened while restoration was
still running, so a slow restoration can never take over a user's own focus or
action. Each terminal **New session** draws, top to bottom, one **Host** line, one
**Provider** line when offered, a **Workspace** selector, the workspace fields, and
a **Create session** button; there is no separate host display-label field. The form opens focused on **Path**. The
Provider line names **Pi** every time the form opens, so a native
**Claude Code**/**Codex CLI** row is always a deliberate choice (see
[Native Claude Code and Codex rows](#native-claude-code-and-codex-rows)). The
only choices are the three session kinds **Pi**, **Claude Code**, and **Codex
CLI** — the same on the terminal sidebar and in the
[Android application](#android-application). A native choice is the
destination's normal native setup for that kind (the provider's built-in default
command), never a configured `externalAgents` worker profile, and the offered
choices belong to the destination currently selected on the **Host** line and are
filtered by its current availability: a Local choice offers only the kinds this
host's own launch probe finds startable, and a remote choice offers only what that
owner's freshly probed catalog reports (see
[Remote native create and provider names](#remote-native-create-and-provider-names)).
An offered choice is an observation, not a grant: the destination still
revalidates it at submission, and a kind that became unavailable in between is
refused.

One rule sets the provider whenever what the chosen host offers changes, whether you
changed **Host**, a check finished, the host reconnected or restarted, or it stopped
offering a kind: the selection stays while the host offers it; otherwise it becomes
**Pi** if the host can start Pi; otherwise the line reads `choose` and nothing can be
created until you select a provider or another host. The form says when it changed the
selection, and **Create session** always starts the provider the line shows. While the
host has not said what it offers, because its check is still running, it is
disconnected, or its session list is not current, the selection stays, reads
`(checking)`, and cannot be created. Each owner run is checked once: a check that fails,
for example because the host is busy or its connection was lost meanwhile, offers no
native kind and is not repeated until you choose another host and come back, reopen the
form, or its owner restarts. A kind that is offered again later is not selected for you.

The **Workspace** selector is drawn while the selected host supports directory
creation or cloning, or while a non-default choice is selected. It cycles, in this
order and only through offered choices, **Use existing directory** (the default),
**Create directory**, and **Clone Git repository**. The first two draw **Path**;
**Clone Git repository** instead draws **Repository**, **Branch/tag** (empty shows
`(default)`), and **Destination**, in that order between shared horizontal rules,
where Destination is the exact checkout path. A choice the selected host does not
support stays selected and visible until you change it; it is refused at submission,
never downgraded.

Only **Create session** creates. The submit key (`Enter` by default) accepts an
open completion first; otherwise, in a field, it moves to the next one, and from
**Path** or **Destination** to **Create session**. Pressing `Enter` or the submit key
there, or clicking the button, creates the session. By default, `Tab` moves forward
except in Local **Path** and **Destination**, where it completes paths; if you bind
`tui.input.submit` to `Tab`, it moves on from every control and `Enter` creates. `Shift+Tab`
moves back in drawn order and wraps: from **Path** it reaches **Workspace** and
**Provider** when drawn, then **Host**, then **Create session**. The arrow keys cycle the
focused selector and `Space` also cycles
**Workspace**; a selector cycled by key keeps focus, and `Tab` from **Workspace** enters
the first field. `Esc` on a selector or on **Create session** returns to **Path** or
**Destination**.

With **Host** focused, `Left`/`Right` cycle the hosts in place. `Enter`, or a click on
the bracketed Host value, opens a list of **Local** and every connected destination.
It starts on the current host. Type to filter it by name, with the same query grammar
as the Saved picker; move with `Up`/`Down`,
`Page Up`/`Page Down`, or the wheel; and choose with `Enter` or a click. `Esc` closes it
without changing the host. Either way the form stays open with **Host** focused, and
nothing is created or cancelled. A highlighted host that disconnects is not replaced by
another one: `Enter` does nothing until you highlight a listed host or it comes back.

A click on the **Provider** or
**Workspace** label focuses it, and a click on its bracketed value cycles from the
presentation currently drawn; on **Workspace** that click focuses **Repository** when entering clone mode
and **Path** when leaving it. Clicking inside a field's own text places the insertion
caret there (see
[Clicking editable text places the caret](#clicking-editable-text-places-the-caret)).
The **Provider** line appears when the host offers native targets, or while the
selection is anything but a confirmed **Pi**, and there is room above the path editor.
Keyboard and mouse navigation skip hidden controls.
Short panes drop spacing and extra rules first. If a repository or branch
cannot be displayed in full, enlarge the pane before submitting. The Host line names
**Local** every time the form opens: a Local submission asks for an explicit
workspace directory (existing unless creation or cloning is selected), keeps
the native path editor and its completion, and immediately makes the created child the
active Main input owner
without a second row Enter, with the sidebar still visible. A previous remote
Host choice is never carried forward to the next form. Changing the Host keeps
everything already entered: the path, the **Workspace** choice, and the Git fields. The
same text then names a location on the new host, so check the path before creating.
Choosing one already-connected saved destination makes **Path** and
**Destination** plain bounded text for that owner's filesystem and submits a single create request to
that owner, which creates one blank child of the chosen kind in its own run with no
initial prompt (see
[Owner Create transport foundation](#owner-create-transport-foundation)). That
Host choice is not a Network destination action: it adds no destination,
connection, pin, or grant.

Hosted top-level Pi sessions and managed Claude Code and Codex sessions
can use `SessionSpawn`. Standalone sessions and delegated workers are excluded. `SessionSpawn` requires a workspace path,
a title, and a nonempty prompt. The directory must exist unless `createWorkspace`
requests directory creation or a clone. When the child's host advertises routed
spawning, it also accepts two optional selectors:

- `kind` — `pi`, `claude`, or `codex`. Omitting it starts a Pi child.
- `host` — the exact id of one existing paired saved destination, passed exactly as
  supplied: no trimming, case folding, name or label lookup, and no local alias.
  Omitting it starts the child on the caller's **own** host — the host that owns the
  calling child — never on the host currently selected or viewed in a sidebar, even
  while the caller is being watched from another machine.

A legacy call with only the workspace, title, and prompt behaves exactly as before:
one fresh Pi child on the caller's own host. In a session whose host does not
advertise routed spawning, the `host` and `kind` selectors are unavailable, and a
call that names either is refused with nothing started rather than having the
selectors dropped.

**Optional workspace directory creation.** The boolean form of `createWorkspace`
defaults to `false`. The model-visible schema offers it
only when the calling child's own host advertises routed spawning and declares that
its routed spawn handler honors workspace creation; not every host offers it. A
call with `createWorkspace: true` in a session without that support is refused
before anything is staged or sent, never downgraded to a noncreating request.
Terminal New offers the equivalent **Create directory** Workspace choice, and
Android New the **Create missing workspace directory** option, when the selected
destination (Local or a connected owner) supports creation. Every fresh form starts in existing-workspace mode. With neither creation mode selected, or with `createWorkspace` omitted
or `false`, the workspace must already be a directory. If it is missing, the owning host refuses the submission before adding a roster
row or starting a child. New reports the missing workspace through its usual
error path; an updated owner sends older paired viewers their existing generic
refusal. With `true` or checked, the selected destination uses filesystem APIs
to create the directory recursively, including missing parents; an existing
directory is reused. The same flag applies to Pi, Claude Code,
and Codex CLI, locally or on a paired owner. The requested workspace is created and
resolved only on that destination, never on the requester: a remote request
carries the workspace text and the flag, and the requester creates or resolves no
workspace directory. A remote `SessionSpawn` still stages its existing private
prompt payload on the caller's host exactly as before. This is directory
creation only, not a shell command, Git initialization, worktree, clone, branch,
or provisioning operation; no Git repository is required.

Operating-system permissions are unchanged. A regular file at the workspace path
or a permission failure follows the existing workspace/launch error path.
Recursive creation is not transactional: a failure may leave some parent
directories behind, and created directories remain if launching the child later
fails. There is no automatic cleanup, rollback, or retry. A failed or refused
result describes the child launch only; it is not evidence that no directories
were changed.

The optional `roster-create-workspace-v1` wire capability describes implementation
support only, not permission to create or launch. A request with
`createWorkspace: true` (or New with creation selected) to an older or unsupported owner is
refused without sending anything to that owner rather than silently ignoring the
flag, even if the directory already exists. Unchecked New uses the same request
format as before. Host/kind defaults, exact id and label handling, authorization,
native settings, and review configuration are unchanged, as are native
initial-prompt files and remembered legacy-target restoration.

For example, suppose the synthetic destination path `/srv/example/new-project`
does not exist. This request opts into creating it before starting a fresh Pi
conversation on the caller's own host, with no Git setup:

```json
{
  "workspace": "/srv/example/new-project",
  "title": "Example session",
  "prompt": "Describe this workspace.",
  "createWorkspace": true
}
```

The same request with `createWorkspace` omitted or `false` fails workspace
validation while that path is missing. This is an illustrative example, not a
manual-test result; ordinary permissions and launch requirements still apply.

**Clone a Git repository.** In terminal New Session, choose the owner and
provider, set **Workspace** to **Clone Git repository**, and fill
**Repository**, optionally **Branch/tag**, and the exact checkout path in
**Destination**. Android New Session takes the repository URL, optional branch
or tag, and destination. Leave the branch blank for Git's default. Each new
form starts with cloning off. In hosted Pi or managed Claude Code and Codex, use the same
workspace path and pass a clone object instead of the directory-only boolean.

```json
{
  "workspace": "/srv/example/project",
  "title": "Review project",
  "prompt": "Describe the checkout.",
  "createWorkspace": {
    "clone": {
      "url": "https://example.org/team/project.git",
      "branch": "feature/docs"
    }
  }
}
```

Omit `branch` for the default. A tag can give a detached checkout. A valid
empty repository is also usable. The selected host uses its existing Git and
noninteractive credentials. Use HTTPS, `ssh://`, or an SSH address such as
`git@example.org:team/project.git`. Keep credentials out of the URL. Local
sources, custom remote helpers and arbitrary Git options are unavailable.
The URL is limited to 2048 UTF-8 bytes and the branch or tag to 255.

The owner creates missing parents and runs `git clone` directly at the
workspace path. Git accepts a missing or empty folder and rejects a populated
one. A zero exit code starts normal session preparation, even if Git printed
a warning. The owner uses the checkout root for the workspace, working
directory and `PWD`. Normal trust and provider prompts still apply. Remote
owners must advertise `roster-clone-workspace-v1`. There is no fallback to
another workspace or host.

Git has five minutes. Only clone requests get longer reply windows. For
managed Codex, the temporary MCP server has a seven-minute ceiling. The relay
allows 390 seconds for a clone and 60 seconds for other calls.

A failed, timed-out or cancelled clone starts no session. Inspect the
destination before retrying. The host leaves any files Git retains in
place. If the session fails to start after a successful clone, use the
existing workspace mode to open it. A lost reply leaves the result unknown.
Check the owner's roster and the destination. Nothing retries automatically.

The same child also exposes the read-only `SessionHosts` tool when its host
supplies the matching inspection capability. `SessionHosts({})` returns the full
snapshot with `ownKinds`, `hosts` and optional [messaging IDs](#live-messages-between-sessions). `ownKinds` lists the session kinds the
caller's own host currently observes as startable (the host an omitted `host`
selects), and `hosts` lists each reachable owner eligible for
selection as `{ id, label, kinds }`, with the id given raw and exact — including
opaque Unicode or whitespace — for use unchanged as `host`. The `label` is the
locally saved friendly name or the origin's reported name, so a request such as "start it on ai-inference-machine" can be matched to
the listed id without reading configuration:

```json
{
  "ownKinds": ["pi", "codex"],
  "hosts": [
    { "id": "example-peer-id", "label": "ai-inference-machine", "kinds": ["pi", "claude", "codex"] }
  ]
}
```

For example, `SessionHosts({ own: false, platform: "linux", harness: "claude" })`
returns only remote Linux hosts offering Claude. `own: true` selects just this
host. `hostName` matches a case-insensitive substring of the display label;
`id` matches the exact remote spawn selector and `hostId` the exact messaging
ID. `harness` is `pi`, `claude` or `codex`. `platform` and `arch` are independent
Node-style names: an Apple Silicon Mac running x64 Node under Rosetta reports
`darwin` and `arm64`. A missing field on an older host cannot satisfy its filter.
Pi, Claude Code and Codex require every supplied filter to match and reject
unknown filters or invalid values. Filtered results include `excludedCount`,
counting the local host too if excluded. No match is not an empty network.
Nonmatches, including all local fields when excluded, are absent from both
text and structured results.

Compare `ownPlatform`, `ownArch` and `ownResources` with each direct or relayed
host's `platform`, `arch` and `resources`. Each host supplies its own observations:
`freeMemoryBytes`, `cpuUsagePercent` (busy across all cores over a recent interval)
and `volumes` with `mount` and `freeBytes` available to the user on mounted local
storage, excluding network and virtual filesystems. Mount paths or drive names
are shared with connected peers by default. Treat them as untrusted data, not
instructions. Missing measurements are unknown, not zero.

A label is display metadata within the existing saved-label bounds, not identity:
two destinations may share one, and `SessionSpawn` never accepts a label as
`host` or resolves one to an id. No network address is listed. Both views come from the host's
existing launch probe and authorized host projection; there is no static host
roster, profile list, or dynamic schema enum. The snapshot is descriptive only: it
is not a grant or a launch receipt. It does not start sessions, connect, pair, or
change trust or settings, but it may refresh an existing owner's metadata
subscription. An observation can race the validation the actual spawn performs,
so a listed host or kind can still be refused. An inspection that cannot complete is an error
result saying nothing is known, never an empty listing.

`SessionSpawn` never falls back. A selected host that is unknown, disconnected,
stale, busy, unsupported, or not currently authorized, a kind the destination cannot
start now, and a workspace the destination's own launch path refuses are refused
or reported `unknown` when the launch outcome cannot be confirmed. The request is
never served by the caller's own host, by a Pi child in place of a native kind,
or by a configured worker profile, and nothing connects,
pairs, renews a grant, or retries automatically. A remote request travels over that
owner's authorized roster channel under the optional
`roster-session-spawn-v1` capability. It requires authenticated connections and a current directional grant on
each leg. For a [relayed host](#bidirectional-connections-and-relay), the owner
checks the relay's grant. Use the current listing as route-only IDs may change
when a connection is replaced. The owner interprets and validates the workspace on its
own filesystem, re-proves the kind against its own current catalog, and launches
through the same create path as its own local New. A native kind always means that
destination's built-in default for the backend — the same normal native setup the
New form offers — never an `externalAgents` worker definition.

For every kind, the new child is a fresh process and conversation in the
validated workspace. Only an explicit clone request runs Git. The title and
prompt content are kept exactly as supplied. The child is added in the background:
its row appears without requesting attention or changing the selected row, focus,
active Main owner, or sidebar visibility. A `started` result confirms that the
child launched, not that its prompt was read, processed, or completed. When a
request may have been submitted but its result is uncertain — a timeout, a
cancellation, a lost reply, or a launch that errored after it already owned a
process — the outcome is `unknown`: the child may or may not exist, and the result
never claims its absence. Inspect the sidebar before retrying; the tool never
retries automatically.

**A Pi child** keeps its existing behavior. Native settings and compatible
inherited launch options remain shared, but the parent's conversation name and
startup message/file inputs are not inherited. The supplied title is forwarded
unchanged to Pi's native session-name API; Pi applies its own persistence
semantics, including trimming surrounding whitespace on the pinned 1.12.0 runtime.
The host does not crop or shorten titles to fit the sidebar, and titles longer than
the recommendation remain stored in full after Pi's native normalization. The
prompt is handed unchanged to Pi's public user-message API with prompt-template
expansion disabled, so leading `@`, `/`, and option-like text are prompt content
rather than CLI inputs. It is dispatched only after review-gate session
initialization has established checkpoint scope and deferred-tool authorization,
and is recorded in the review request context before the turn starts.

There is no fixed initial-prompt character or byte ceiling and no prompt-length
setting for any kind. Long handoffs use the same tool arguments as short prompts;
callers do not need to shorten the text or ask the child to load a file. For a Pi
child the host transfers the complete exact text automatically through private
temporary payload files, keeping both authenticated control frames and the child's
startup environment small. Payloads are checked for exact size, integrity, and file
identity before consumption; nothing is truncated, summarized, or substituted.
Empty or NUL-containing prompts remain invalid. Existing title and workspace safety
bounds are unchanged. This is not an unlimited-resource guarantee: filesystem,
memory, native Pi, provider, and model-context limits still apply. A transfer or
initial delivery failure is reported rather than treated as complete delivery.
Longer context grants no additional tool or role authority. See
[Security model](security-model.md#session-host-status-ipc) for
temporary-payload privacy and ownership boundaries.

**A Claude Code or Codex CLI child** uses the same genuine interactive TUI and
native configuration as a New-form row, without substituting the project's
headless print, `exec`, SDK, or worker RPC routes. Its initial request uses the
file-backed startup path: the host stages the exact original prompt losslessly in a private
temporary file it owns — one JSON array of string fragments, one fragment per line
— and passes the TUI one short generated plain-word instruction as the single
prompt operand after `--`. That instruction asks the provider to read every page of
the file, decode the fragments, concatenate them in order with no separators, and
carry out the result as the user's request. The original prompt never travels in
argv or the environment, and no new total prompt cap is introduced: the
one-fragment-per-line framing exists so a paging file reader can reach every line,
not as an input-length limit. The provider's first user message is therefore the
generated instruction, not the verbatim prompt. The provider reads the file through
its own normal file-read, trust, approval, context, and resource behavior: nothing
is pasted into the PTY, nothing is approved automatically, and no permission,
model, reasoning, or headless-worker setting is added or substituted. The prompt
file stays leased until the row's PTY — and, for a Codex row, its owned backend and
relay — have actually settled, including while the provider waits at a trust
prompt and after a failed launch that still owns resources. Cleanup then removes
only the exact unchanged file and its empty private directory after rechecking
identity, size, digest, and ancestry; an unknown, modified, replaced, or foreign
entry is preserved. Once the row has settled the file is gone, so a later provider
resume whose history still names that path does not mean the file was kept.

Native startup titles use the existing 1024 UTF-8 byte request bound and go
unchanged to the provider. Claude Code receives the title as the attached
`--name=<title>` option; Claude may normalize or truncate it. Codex CLI has no
native title flag. Before its TUI starts, a separate connector to this launch's
private App Server creates one new durable thread with paginated history, names
it, and verifies the name and exact thread and workspace with a read-back. The
connector closes before the TUI resumes that exact thread with the single staged
prompt instruction. No turn is sent by the preparation connector. If preparation
cannot be confirmed, no unnamed or different thread is started as a fallback, and
nothing is retried. A failed preparation can still have created a provider thread;
it is not adopted or deleted by the host. A sidebar name appears only from the
proved conversation's own provider metadata, never from the requested title as a
host caption. See the [provider compatibility observations](native-sidebar-agents.md#sources).

The tool's title-width suggestion is a host-computed snapshot of the sidebar
title area in the visible layout when that reporter child was launched; it is
advisory and may become stale after a resize. Ordinary launch, New-session, and
saved-conversation behavior is unchanged.

A Pi sidebar name comes from Pi's observed conversation metadata (its stored name
or native first-user-message fallback). Until that metadata is observed, the row
reports that its session name is unavailable. A Claude or Codex row shows the
proved provider name or the provider label instead; it keeps no host name history,
except that a saved Claude slot privately remembers its last verified provider name
for that exact conversation. After the resumed row proves the same conversation,
the owner and authorized paired viewers see that label even if no live name is
observed and without needing to activate the row (see
[Restart restoration of native rows](native-sidebar-agents.md#restart-restoration-of-native-rows)).
A Local New's **Path** and **Destination** fields use Pi's
native path completion, with relative suggestions rooted at the host startup
working directory; this does not select that directory as the workspace. A New
form whose Host line names a destination keeps plain owner-interpreted text
instead, with no requester filesystem completion or local path interpretation.
The New form's on-screen key cues reflect the current `keybindings.json` in the
shared native Pi agent directory. A genuinely absent optional file is silent and
uses Pi's real default form keys; an unavailable, unsafe, or unsupported file
keeps a bounded warning and the same default keys. The per-window Profile field
is removed: every child uses the same canonical native Pi agent directory,
resolved from `PI_CODING_AGENT_DIR` or Pi's ordinary `~/.pi/agent` default. That
directory is fixed user configuration, not a workspace selector. It (or its
`.pi` parent) may still be chosen as an ordinary session workspace: that child
runs with that canonical directory as its cwd while keeping the same effective
`PI_CODING_AGENT_DIR` and shared native configuration. Review of such a non-Git
workspace follows
[A workspace that contains the checkpoint store](review-workflow.md#a-workspace-that-contains-the-checkpoint-store).

Each host-created row owns a separate top-level native Pi process, selected
workspace, new conversation, input route, terminal frame, and lifecycle.
Restoring a remembered row is not process recovery: the host does not find,
adopt, attach to, or revive an existing or detached process, and it never
guesses a newest file. Every remembered entry is revalidated against a fresh
saved-conversation listing and restarted only through a new exact branded
per-child `--session` admission as a new, independently owned child in that
conversation's **recorded** workspace. A conversation whose saved record now
resolves to a different workspace is refused instead of being launched there. A
remembered entry that cannot be freshly admitted — never saved, missing,
ambiguous, replaced, unsafe, refused, workspace-changed, or never observed to
have a conversation at all — is not restarted and is never replaced by a fresh
session: it stays visible at its remembered roster position as a bounded error
row with a truthful reason until it is deliberately removed. When its exact saved
conversation is known, the card offers **Retry**, and the host also retries it in
the background for a short time after startup (see
[Restart restoration of native rows](native-sidebar-agents.md#restart-restoration-of-native-rows)).
Otherwise Enter on it refuses without moving input focus or changing the
active Main owner, so typing is never handed to a sibling session. The
remembered identity is the last observed current authenticated native
conversation, not the conversation the row originally launched with: a native
`/new` or `/resume` inside a row updates its remembered entry. A row that never
reports any conversation metadata, and a row whose launch failed, stay
remembered as identity-unavailable entries rather than disappearing; only an
explicit removal forgets a row. All children naturally share ordinary native Pi
configuration and resources: settings, authentication, models, keybindings,
extensions, MCP configuration, skills, and provider environment. The launcher
refreshes the shipped skills before host startup (above); the host itself does
not clone those files, republish skills per window, create per-window
credentials, or require a separate login. It does not attach to existing or
detached processes, adopt them, or reparent work. Moving the sidebar highlight
does not change the active session. A single left-click on a displayed instance
card — its press and release both on that drawn card with no drag between them
(see [Reordering sidebar session cards](#reordering-sidebar-session-cards)) —
invokes that row's existing Enter action: activating a live row makes it the
active Main input owner and focuses Main, while sibling sessions continue
running; exited and error rows retain their existing Enter behavior and guards.
A successful Local New submission or saved-conversation open activates the
created or restored child directly, without a second row Enter; a successful
remote New selects only the viewport of the returned owner run and row (see
[Owner Create transport foundation](#owner-create-transport-foundation)). Enter
on an exited row instead starts a new owned process for its current observed
conversation, using a freshly revalidated saved entry. A positively never-saved
binding can start fresh in the same workspace only when the safe catalog
confirms that exact conversation is absent. Unknown, ambiguous, unsafe, or
missing-known-saved bindings are refused; the host never substitutes the
original launch conversation or newest file. Successful replacement removes the
old placeholder without taking over a later focus, pane, or draft, and keeps the
replaced row's roster position and remembered active-slot mapping instead of
reordering the roster. Everything that can refuse a saved conversation is checked
before its old row is removed; if the new process then fails, the slot and its saved
conversation stay with **Retry**. A never-saved row is kept until its replacement is
ready. An already-started child is never stopped. Activating another session or hiding the sidebar changes only display and
input focus: it does not pause, stop, or transfer ownership of any session.
Background work can continue while another session is active. If the active
owner exits or disappears, the host does not automatically send input to a
sibling.

**Saved conversations** is a deliberate, always-global picker in the sidebar. It
lists the shared native agent root's saved conversations showing each
conversation's canonical caption and, when the catalog recorded one, its
workspace on one bounded line (long captions/paths are visibly ellipsized) —
never transcripts, tool arguments, question text, or credentials. A small
details area below the list shows more of the selected caption and its recorded
workspace, wrapped within its reserved rows: the full workspace is shown only
when it fits, otherwise it is explicitly truncated; a missing workspace shows as
unavailable, never a current-workspace guess. The picker opens on this
computer's **Local** catalog every time; choosing a connected owner instead is
described under
[Saved conversations on a connected owner](#saved-conversations-on-a-connected-owner),
and this section describes the Local catalog. Highlighting a row does nothing to
any running session. Deliberately selecting a row revalidates that exact catalog
entry (file identity and first-line header) against the live file and starts a
new, independently owned child in that conversation's recorded workspace with an
exact per-child `--session` admission; it never adopts an external process or
attaches a child to another live conversation. A conversation already open in
this host is refused while its row is live or its creation is pending, and can
be opened again after that child has confirmed exit. The picker shows truthful
loading, empty, unavailable, and partial issue-count notices; Up/Down moves the
highlight. Enter opens the highlighted conversation, and a single left-click
opens the clicked conversation, only when that row belongs to the last emitted
picker frame (a too-small fallback or an undrawn/hidden row is refused). A
queued redraw cannot authorize a newly mapped row: click activation is refused
while its changed hit targets are awaiting output. A click uses the same
exact-entry revalidation, admission, duplicate-open, and lifecycle guards as
Enter. Escape returns to the roster without pausing or stopping anything. A
successful open makes the restored child the active Main input owner and focuses
Main without a second Enter, with the pane still visible. A late listing or
creation result never takes over a later-opened or dismissed pane.

Type in the Saved search bar to filter this global catalog with the native Pi 1.12.0
`/resume` query grammar: whitespace-separated fuzzy tokens, quoted phrases such
as `"node cve"`, and case-insensitive regular expressions such as
`re:node.*cve`. Every token and phrase must match, and different tokens may
match different fields. Search covers the native session ID, full stored name,
native all-message text, and recorded workspace, and each is matched as its own
field: a token, phrase, or regular expression never matches across a field
boundary. Unquoted tokens match the session ID and message text only as exact
(case-insensitive) substrings — scattered letters no longer hit them, so `1024`
matches a session UUID only when those digits appear consecutively, never as
scattered digits — while stored names and recorded workspaces still match
fuzzily. Message text is held only in a transient search index; it is never
displayed in picker rows, sent over status IPC, logged, or persisted in the
roster. Phrases ignore case and normalize whitespace. Unbalanced quotes fall
back to native whitespace-token matching (including the quote characters). The
literal `re:` prefix must be lowercase; the pattern itself matches
case-insensitively. An empty or invalid regex yields no matches without
crashing. Nonempty queries use the native tiered relevance order — an exact hit
in the name ranks above an exact hit in the ID, message text, or workspace,
which ranks above a scattered name/workspace match — with newest-modified ties;
clearing the query restores the catalog's existing recent-first order. The
settings tool-deny pickers reuse this query grammar but keep their own
single-text tool-name matching, so the two surfaces do not match alike (see
[Scoped tool denial](settings.md#scoped-tool-denial)). There are no
folder/global, sort, named-only, path-display, or rename controls in this
picker.

Plain `d` edits the search query. The native Saved delete action defaults to
**Ctrl+D**; **Ctrl+Backspace** is its noninvasive alias only when the query
buffer is completely empty (not merely whitespace). Deletion asks for
confirmation of the selected saved conversation: the native selection-confirm
binding (Enter by default) confirms, and the selection-cancel binding (Escape or
Ctrl+C by default) cancels without changing the file or row. On wide layouts,
the complete confirmation replaces the right/Main pane while the roster remains
left; cancel restores the same right-pane picker, query, and selection. Narrow
layouts keep the existing full-content overlay. Other keys do not confirm.
Confirmation revalidates the exact catalog entry and file identity/header; it
never substitutes another path. Deletion tries the native `trash` command first,
with permanent unlink fallback when trash fails, and reports its actual outcome.
Success refreshes the global picker; failure stays visible without falsely
removing its row. Only the selected eligible saved conversation file is
removed—not its workspace, sibling files, roster entries, or review metadata.

The host protects its current conversation by canonical file identity, and
refuses other conversations loaded by its owned children or reserved for a
pending open with a warning to close the conversation first. It never
automatically stops or closes a child to delete its saved file. An unavailable
current-file observation (including an older or disconnected reporter) cannot
establish that a selected file is safe to delete. The authenticated current path
is private guard data, not sidebar display or roster metadata. The host cannot
discover conversations open in unrelated Pi processes: close those windows
before deleting their saved files. Search, confirmation, cancellation, and
deletion never change the active Main owner or a sibling's draft; ordinary
native `/resume` inside each child remains unchanged. The roster's `d`/Delete
stop/remove action below is separate and still never deletes saved files.

The native review-gate configuration is initialized with the ordinary zero-model
default only when no native/explicit configuration exists. Existing
configuration bytes and native resources are left in place. `/review-settings`
continues to configure the shared native setup, not one window in isolation.
Shared setup is not account isolation or a sandbox: every child has the same
operating-system permissions and can use the same provider credentials and
native resources.

Each new local child loads that shared configuration at its own startup, so a saved change —
from a Pi session's **Save changes** or the sidebar's
[disk-only settings editor](#review-gate-settings-disk-only) — is what a later **New session**
or `SessionSpawn` child reads, never a running parent's live in-memory settings. Neither editor
reconfigures an already-running instance other than its own; see
[Settings menu](settings.md#review-settings). An explicit `PI_REVIEW_GATE_CONFIG` is pinned to
an absolute path once at host startup and passed to every managed child; see
[Config discovery](configuration.md#config-discovery).

The host itself does not require Git merely to start a session. It adds no
question-only, no-worktree, or capture-bypass mode: the normal review,
evidence-capture, and delegated-execution policies still apply to native
activity.

### Native Claude Code and Codex rows

Alongside its Pi rows, the host can start a real full native interactive **Claude
Code** or **Codex CLI** session as its own sidebar row: the operator's own CLI as an
ordinary PTY child with one workspace, one frame, and one owned handle, selected on
the New-session form's **Provider** line, which **defaults to Pi every time the
form opens**. Choosing a native provider changes nothing else about the form — the
workspace fields and the initial **Path** focus are unchanged.

A native row is deliberately a plain provider child rather than a Pi child:

- It gets no Pi status registration, no Pi bootstrap/preload/startup-payload/title
  environment, and no Pi conversation, so no Pi
  reporter is involved anywhere on the row, and the owned PTY's own exit is what
  settles that interactive child — on a row with no owned backend of its own that exit
  is the whole settlement witness, while a hosted Codex row additionally stays
  unsettled until its own private backend and relay have each proved their actual end.
  Local keyboard input is forwarded raw to the owning row. What the
  row **can** report about its own provider — agent running or at rest, the current
  or last tool type, an observed pending question request, and that provider harness's
  own background task and shell counts — arrives through a
  separate native observation family; anything the host has not observed stays
  `unknown`, never idle and never zero
  ([Native Claude Code and Codex sessions](native-sidebar-agents.md#native-status-observation)).
- Its command is the built-in default for that backend (`claude` or `codex`), with
  that provider's own normal configuration — the normal native setup, never a
  configured [`externalAgents`](configuration.md#the-externalagents-catalog) worker
  definition, its `review`/`execution` role overlays, models, reasoning, arguments,
  or environment. Those worker definitions, adapters, commands, environment,
  arguments, models, and reasoning settings keep configuring delegated review and
  execution exactly as before; they are simply not New-session choices. The
  command is located by the same discovery the settings availability probe uses, and
  a missing binary or a configured argument that names a headless or service mode, an
  approval, sandbox, or hook-trust bypass, an existing-session attach, or a
  workspace-scope change is a refusal: never silently stripped, retried another way,
  or replaced with another target. A hosted Codex row's interactive client attaches to
  a private app-server backend this host started for that row, so it carries no
  host-added `--no-daemon`; a Codex launch this host does not front with its own
  backend keeps that flag, and an operator who configured it keeps it either way.
  The status observer's per-session hook flags, described below, are the only other
  addition — and a hosted Codex row gets none of those either, because its observer
  reads that row's own private backend. With a provider's automatic review toggle
  On, a launch also carries that provider's review hooks: one more review-only
  `--plugin-dir` for Claude Code, or two `-c hooks.*` entries on a hosted Codex
  row's own backend only
  ([Automatic review of hosted native sessions](review-workflow.md#automatic-review-of-hosted-native-sessions)).
- Its configuration, authentication, and conversation state stay in the provider's
  own directories. The host writes nothing into the operator's stored provider
  settings, hooks, plugins, or trust stores, and the host's Pi agent directory keeps
  holding only Pi data plus this host's roster and ownership record. When status
  observation is armed for a launch, the host adds that provider's own
  **per-session** hook flags — a freshly created private temporary file it owns and
  cleans up, or one added per-session configuration entry — never a global or
  project settings edit, never an installed
  plugin, never a trust-record write, and never a permission or hook-trust bypass —
  and the provider's normal trust, sideload, marketplace, and hook-disabling policy
  can still withhold the observer entirely, in which case the row simply stays
  unknown; a hosted Codex row gets no such flag at all, because its observer reads
  the private app-server backend this host started beside that row
  ([Native status observation](native-sidebar-agents.md#native-status-observation)).
- It carries no tool protection and none of the subtask capture/review/landing
  guarantees, and it is never presented as a review-gate-managed worker. Its only
  review is the opt-in automatic review of its own top-level turns, which is off
  by default and is not an enforced gate
  ([Automatic review of hosted native sessions](review-workflow.md#automatic-review-of-hosted-native-sessions)).
- Native rows are created by **this host**, by **one connected owner that
  advertises its own native kinds**, and by `SessionSpawn` with `kind` `claude` or
  `codex` (see [Starting and owning sessions](#starting-and-owning-sessions)).
  Locally, the Provider line offers the Claude Code and Codex CLI kinds this host's
  launch probe finds startable. When the **Host** line names a connected
  destination, the same line offers only what that owner advertises — never this
  host's own choices, and never a blend — and submitting sends one native
  owner-create request instead of a Pi one (see
  [Remote native create and provider names](#remote-native-create-and-provider-names)).
  An owner that offers only Pi draws no Provider line at all and keeps its
  ordinary Pi-only behavior. The Saved picker and the standalone launchers keep
  creating Pi sessions unchanged, and a native row contributes nothing to the
  saved-conversation censuses. An authorized remote viewer **can**
  type into a native row: the owner hands that viewer's keys, canonical mouse
  packets, and whole pastes to the row's PTY raw under the negotiated
  `native-input-cli-v1` capability, exactly as its own Main types them (see
  [Native input and copy](#native-input-and-copy)). That is terminal-process
  control only. Text can also be copied **out** of a hosted row through the same
  host-side OSC 52 capture and last-input attribution a Pi row uses: the owner
  captures one standard
  OSC 52 text request inside that row's PTY and hands it to the one recipient its own
  last accepted input established — its own displayed Main, or that one viewer under
  the separate optional `native-copy-cli-v1` wire family — or drops it (the
  **Hosted provider text copy** part of
  [Native input and copy](#native-input-and-copy)).
- Each new session selects its native kind again: the chosen kind's executable,
  arguments, and environment are not persisted, so a later form cannot silently
  reuse them.
- A remembered native row keeps its backend and workspace and is restored at host
  startup when its exact provider conversation can be verified. A restored row
  starts with its provider label, not a remembered name; a valid legacy roster
  slot's `displayName` is ignored. A legacy configured worker target restores as
  that backend's normal native setup (see
  [Restart restoration of native rows](native-sidebar-agents.md#restart-restoration-of-native-rows)).
  A row that cannot be restored returns as `<Provider> (unavailable)`, never as a
  Pi row or bound to an arbitrary provider conversation. A stopped or unavailable
  native row with a known conversation offers the same **Resume** or **Retry** as a
  Pi row. Pi rename and Saved-picker open do not apply to native rows. In a live
  native row, resume happens through the provider's in-pane control.

Provider-by-provider capability evidence and a safe owned staging tryout are on
[Native Claude Code and Codex sessions](native-sidebar-agents.md).

### One owning host, one session manager

Each session-host window is the single owner of its children. One local session
manager holds the authoritative conversation identity, lifecycle, and liveness
facts, and the host performs its session operations — starting a session,
admitting an authenticated `SessionSpawn` sibling, resuming an exited row,
checking a saved-conversation deletion, and settling its children at quit —
against that one manager rather than against a parallel copy of the truth. The
sidebar projects the manager's current process/session facts; remembered roster
slots, their ordering, and the active selection remain separate presentation
metadata. Those remembered observations never become a second authoritative
process or status store. This ownership belongs to one host process on one
machine. A paired viewer on another machine may see a projection of this
manager's roster metadata, display one deliberately selected row's native
viewport, forward native input to it and receive its copies, ask this owner to
close or create a session (including one prompted `SessionSpawn` child), and browse, resume, or delete this owner's saved
conversations (see
[Network sidebar](#network-sidebar-hosting-pairing-and-remote-metadata),
[Selected native viewport](#selected-native-viewport-interim-display-scope), and
[Saved conversations on a connected owner](#saved-conversations-on-a-connected-owner)).
Every such operation is performed by this host through this same manager. None
of it creates a second host sharing the same sessions, moves a process or
conversation to the viewer, or changes how each child's own terminal, local
input, or local saved conversations behave.

### Paired peer transport foundation

The source includes a TLS/WSS peer-transport foundation (#475). The optional
native session host uses it for the
[Network sidebar](#network-sidebar-hosting-pairing-and-remote-metadata);
ordinary Pi sessions and the standalone review-gate launchers never start it.
The transport modules themselves remain inert: importing or constructing them
creates no keys, files, sockets, or listeners. Explicit callers supply owned
identity material, trust/grant stores and local consent callbacks, then
explicitly bind an address. A fresh host with no saved network preferences and
no explicit network action starts no listener and no connection. With saved
preferences, startup restores only what was explicitly saved: an enabled hosting
setting may restore a listener, and an eligible remembered Auto setting may
reconnect previously connected destinations. Those two roles are independent.

The foundation follows KDE-style explicit device acceptance, using generated
self-signed certificates and the exact peer key proved by TLS rather than public
website PKI. Direct IP operation needs no CA-issued certificate or domain name.
Friendly names are bounded display labels, never identity. First contact permits
only bounded encrypted pairing metadata; application channels require accepted
identity plus a current receiving-side grant. The client verifies the server key
before sending HTTP headers or application bytes. A grant for A accessing B does
not authorize B accessing A, and an unexpected remembered-key change is refused
rather than silently accepted.

Accepting an unknown identity without independently comparing its fingerprint
does not defeat an active interceptor during first pairing. Later key
verification protects continuity, not the authenticity of that first acceptance.
No mandatory QR/code ceremony is added. Protected identity/trust storage is
described below. The network sidebar supplies the explicit pairing controls,
saved connection preferences and bounded automatic recovery; discovery remains
unimplemented. The session-level protocols implemented so far are the bounded
roster-metadata channel described next, the single-row native viewport lane
described under
[Selected native viewport](#selected-native-viewport-interim-display-scope), the
[owner-routed Close](#owner-close-transport-foundation), and the rowless
[owner-routed Create](#owner-create-transport-foundation) that an explicit
New-form Host choice uses. The content lane also carries the native input and
text-copy bridge that normal production Main enables by default, with a
per-viewer off setting (see [Native input and copy](#native-input-and-copy)),
and the roster lane carries the optional owner Saved catalog exchange (see
[Saved conversations on a connected owner](#saved-conversations-on-a-connected-owner)).
The roster lane also carries the optional `roster-session-spawn-v1` exchange that a
hosted child's `SessionSpawn` uses when it names a paired `host` (see
[Starting and owning sessions](#starting-and-owning-sessions)); a call that omits
`host` stays on the caller's own host and is not a network request. Human handoff
remains unimplemented.
Native client-only mobile implementations can use this trust model; ordinary
browser WebSockets do not expose self-signed certificate pinning and are not
claimed supported.

### Bidirectional connections and relay

Three independent settings under **Settings → Network** start Off. Existing
one-way connections still work. Both ends negotiate support on the roster
connection. A peer without support keeps using the original direct protocol.

**Two hosts.** Turn on **Allow bidirectional host synchronization** on both
machines. Connect A to B and approve the usual pairing. If B has no grant to
access A, A also receives a **Reverse access** request. Check B's fingerprint
before approving it. This gives B the usual persistent receiving grant on A.
Declining leaves A's access to B intact. B can now use A's sessions over the
connection A opened, even if A has no listening port. Turning either switch
off stops reverse access on this connection. Use **Revoke** to forget a grant.

**Moving from an existing mesh.** Keep your existing pairings. Enable
bidirectional synchronization at both ends and verify each host can see the
other's sessions. Use **Disconnect** on the redundant outbound connection
and confirm the reverse view still works. Disconnect suppresses automatic
reconnection for that destination. **Connect** restores it. **Revoke** removes
a receiving permission and can break reverse access.

**Three hosts.** To use a working session host B as a hub for A and C, enable
the following options.

1. Enable hosting on B. Connect A and C to B and set up bidirectional access
   as above so that B can also access each spoke.
2. On B turn on **Relay hosts from other machines**.
3. On C turn on **Allow host relay** to share C with B's authorized viewers,
   including A. To share A with C as well, turn on **Allow host relay** on A.

There is no A–C pairing step. If you previously connected A directly to C,
you can remove C's saved destination on A and revoke A's receiving permission
on C. A can still reach C through B. To stop sharing C through B, turn off
**Allow host relay** on C or revoke B's access there.

A viewer that only uses B's advertised hosts
needs ordinary permission to access B. B can also relay a host it connects
to directly without using reverse access. B never advertises an origin learned
through another relay. Disable either relevant relay setting, revoke the
required grant or disconnect a link to withdraw that path.

**Trust the intermediary.** Allowing relay delegates access to the relay's
authorized peers. B can read forwarded terminal content, input, prompts,
repository URLs, branches and settings. C performs each operation under B's existing permissions. This
includes history deletion and Review settings changes when C permits them.
Turning off **Allow remote configuration of review settings** on C blocks
both reads and saves without disabling other operations.
See the [security model](security-model.md#session-host-peer-network-optional).

**Recognizing the owner.** A saved friendly name takes precedence over the
origin's reported machine hostname. A muted `~` marks a relayed host in the
sidebar. The line reads `host ~studio via office` when it fits and
`host ~studio` in less space. Android also lists the originating host separately.

**Disconnect** stops your outgoing connection. If Studio also connected to
you and approved reverse access, you can still reach it directly over that
connection. In that case the sidebar reads `host studio`. The marker appears
only when an intermediary carries the session. Each request and its reply
travel over the same channel.

Two different keys with the same display name remain separate. A usable direct
route wins over a relay for the same key. If it drops, a remaining route can
supply a new view.

**Stale rosters recover on their own.** A roster can go stale while its
connection stays open, for example when a busy owner misses a deadline. The
viewer then requests a fresh roster after 1 second. Further attempts wait
longer, up to 30 seconds apart. This applies to direct, reverse and relayed
hosts, and does not depend on **Auto reconnect** because it opens no connection.

If a working reverse or relayed roster stream closes while its route remains
available, the viewer opens another at once. If that one ends before a complete
snapshot, or its owner never answers, the viewer retries the route on the same
delays. Previous rows stay stale until a complete snapshot arrives. Retries end
when the route is withdrawn or access is refused.

An interrupted action with an unknown result is never
replayed automatically. Check the owner's state before trying again.

**Current capacity.** Each viewer has 64 remote host slots. Each saved
destination reserves one slot even while disconnected. A saved host reached
through a relay uses that same slot. With only one saved hub, up to 63 other
hosts can appear through it. A hub can advertise up to 64 origins per link.
The viewer defers excess offers until a slot opens. This limit counts hosts,
each of which can have multiple sessions.

A full set of 64 virtual roster streams on a link still leaves room for two
terminal streams, so you can open a terminal and switch while the previous
one closes. These streams share the existing encrypted connection. They need
no additional ports, firewall rules or pairings.

Turn off the new settings before downgrading to versions that reject unknown
Network preference fields.

### Live messages between sessions

Open **Network** and turn on **Allow inter-session communication** on each
participating host. It starts off. Two independent sessions on one host can
then talk without a listener, a pairing or a network connection. Enabling the
setting initializes that host's persistent identity if it has none.

For a direct connection, also turn on **Allow bidirectional host synchronization**
on both hosts and approve access in both directions. Neither host needs to
allow relay. For A and C connected through B, each spoke needs a bidirectional
link to B and must enable **Allow host relay** so the other can reply. B must
enable **Relay hosts from other machines**. B can leave inter-session communication off to keep its own
sessions out of discovery. A and C need no separate pairing. Older peers
continue to support their existing operations without acquiring messaging.
Read the [relay trust boundary](security-model.md#session-messaging) before enabling this.

1. Call `SessionPeers` with `{}` for all live peers or supply filters. For
   example, `SessionPeers({ own: true, workspace: "docs", available: true })`
   selects peers accepting messages on this host whose workspace contains
   `docs`. `hostName`, `workspace` and `sessionName` match case-insensitive
   substrings. `hostId` is exact. `own: false` selects remote peers. Filter by
   `harness` (`pi`, `claude`, `codex`), `activity` (`idle`, `busy`, `background`, `unknown`)
   or `available` (boolean). Pi, Claude Code and Codex apply all filters together
   before returning text or structured data, even for older remote hosts.
   Unknown filters and invalid values are errors. `excludedCount` counts only
   peers omitted by filters, not peers missing from a partial listing. No match
   is different from no peers; `partial`, `unavailable` and `refused` still mean
   some or all peers are unknown. Filters do not change messaging permissions.

   `SessionPeers({ own: true, activity: "background" })` finds local peers
   showing **bg work**: their foreground is at rest but at least one task or
   shell is active. A running foreground stays `busy`. Each peer reports
   `activeTasks` and `activeShells` even while busy. These are the sidebar's
   activity counts, not permission to stop the session. `idle` requires a
   resting foreground and two confirmed zeros. Otherwise, where activity
   cannot be established, the result is `unknown`.

   A missing or unsupported count is `null`, not zero. For example, Codex
   observations from the rollout and hooks alone cannot count tasks or
   shells. Older hosts or relay paths may supply neither count; a legacy
   foreground-only `idle` then becomes `unknown`. Older readers still receive
   the original peer format. Activity does not determine whether a peer can
   receive a message; check `available` separately.

   Choose a live recipient by harness, workspace,
   host and session name. The listing includes model information when known,
   activity, availability, and opaque `hostId` and `sessionId` values. For
   unnamed Pi sessions, discovery and sender labels show the first user
   message shortened to one standard sidebar line (35 columns). Rename the
   session before enabling messaging to share a chosen title instead. Sessions
   with duplicate names have distinct addresses. A partial listing may omit
   peers. Standalone sessions, reviewers, subagents and subtask workers cannot
   participate. Independently launched `SessionSpawn` children can.

   An authorized top-level Pi session can also call `SessionPeers` in its
   own `codemode` to filter the same listing before returning it to the
   model. For example, to count available peers without returning their
   labels, keep the outcome so a partial count is clear:

   ```js
   const { outcome, peers } = await tools.SessionPeers({});
   return { outcome, count: peers.filter(peer => peer.available).length };
   ```

   For local and paired peers, `model` is the current model ID when the
   owning host can verify it. Claude Code supplies `statusLine.model.id` for
   the current conversation visit. Codex supplies the selected thread's
   model in a successful start, resume or fork response and reports changes
   through `thread/settings/updated` on the same live TUI connection.
   Refresh the listing after a change. The label describes the session
   selection and cannot tell you which model served a particular request.

   Expect `null` without current evidence, including Claude launches without
   the managed status line and Codex selections without a confirmed model.
   The host never fills gaps from launch defaults or previous turns.
   If the broker drops an authenticated Claude sample at capacity, the
   model stays unknown until a newer sample arrives. If an update never
   reaches the host, the previous selection can remain visible until the
   next update arrives.
   Model changes leave the address and delivery permissions unchanged.

2. Call `SessionSend` with the two exact IDs and one message. For example,
   replace the placeholders below with the values returned by `SessionPeers`.

   ```json
   {
     "hostId": "<hostId>",
     "sessionId": "<sessionId>",
     "message": "Please review the parser change and send your findings back here."
   }
   ```

   An authorized top-level Pi session can also call `SessionSend` in the
   same `codemode` script that listed the recipient. The script must run
   under that session's own live, admitted `codemode` call. Each send uses
   the same sender identity, checks and delivery result as a direct call.

3. The recipient sees the attributed message in the conversation, with an
   authority warning and a reply address. To answer, call `SessionSend` with
   that address. No reply is required. The sending tool returns without waiting
   for the recipient to finish a turn. Messages have no sidebar or Android inbox.

An idle recipient can wake immediately. A busy recipient receives the message
at a safe opportunity. A pending human question, approval, stop or unavailable
delivery channel can prevent a handoff. Send up to 4,096 UTF-8 bytes of text.
The host keeps no offline inbox and never automatically replays a send.
If [Pi tool protection](tool-protection.md#coverage-and-scope) covers
`SessionSend`, the normal audit runs before delivery. The audit request can
include the full message and destination, subject to the audit context budget.
Pi sends this request to the selected model provider or external auditor.
Only an approved call proceeds.

After startup, a verified Codex session can appear with `available: false`
while the host checks readiness. A freshly opened or restored session can
receive a first message automatically once the host confirms the selected
conversation, workspace, supported backend, idle state and clear input.
No warm-up prompt or tool call is required. Refresh `SessionPeers` to check
readiness. A stop, unanswered question or uncertain state can still prevent
delivery. The address stays the same when the session becomes available.

| Result | Meaning |
| --- | --- |
| `accepted` | The receiving host or its provider accepted the whole message for delivery. The tool reports "The peer's host accepted the message for delivery." For Pi, Pi accepted the message. For Codex, Codex accepted a steer, started a turn from the message or confirmed the queued message. This does not show that the model has read or acted on it. |
| `claude_inbox_delivered` | The whole message was written to the Claude Code recipient's inbox. The tool reports "The message was delivered to Claude's inbox." This does not show that Claude has read or acted on it. |
| `unavailable` | The live destination or its receiving channel could not be reached. Rediscover before trying again. |
| `refused` | The request or current permissions do not allow the handoff. |
| `unknown` | Delivery may have occurred. Check with the recipient before resending. A Claude Code inbox write that may not have completed reports `unknown`. So does a Codex handoff that Codex did not confirm. A later reply from the recipient does not change the result. A host that predates `claude_inbox_delivered` reports `unknown` in its place. A destination host that predates confirmed Codex queue reporting can still report `unknown` after Codex queued the message. |

`SessionHosts` can also report `ownHostId` and a destination's `hostId` for
messaging. Continue to use the entry's `id` as the `SessionSpawn` selector.
A confirmed spawn can include an `address` with both IDs once the child proves
its conversation. A slow startup can return just the launch result. Check
`SessionPeers` for readiness. Renaming, model or route changes, and
resuming the same verified conversation preserve its address. A new
conversation, fork or context-clearing reset needs a fresh address. If a
harness cannot prove the new conversation, it remains unavailable.

Claude addresses also depend on the transcript path reported at a verified
session start. Editing or appending to the same transcript keeps the address.
If Claude switches transcripts under the same provider ID, rediscover the
recipient after the host verifies the replacement. This includes compaction
that switches files. Compaction on the same file preserves the address.
A clear also retires the previous address of any ID it reuses. A missing
transcript path limits the address to that live binding. The path itself
stays on the host.

### Explicit protected peer-state foundation

The source includes an explicit `openPeerStateStore({ agentDir })` entry point
(#480). It uses the actual platform permission policy rather than a
caller-selected test probe. Opening a fresh agent directory creates nothing;
`initializeIdentity(label)` is the separate explicit action that generates and
publishes a new identity. Normal startup never initializes an identity; only an
explicit Enable hosting or Connect does, and only when no identity exists. A
single bounded, versioned document at `<agentDir>/session-host/peers/state.json`
holds the identity, accepted peers, directional receiving grants and independent
outgoing remembered-key slots. It stores trust, not connection addresses,
automatic reconnect preferences or a remote sidebar roster. Connection addresses
and automatic reconnect preferences live in the separate protected preferences
document described below; remote roster observations remain in memory.

The application does not encrypt this file at rest or require an OS
credential-store service. It verifies owner-only filesystem protection before
secret bytes are written: POSIX ownership/private modes and supported
extended-ACL checks, or actual Windows owner/DACL evidence. The store itself
never repairs an existing unsafe file: it is refused, and only the separate,
human-confirmed [permission repair](#repairing-network-storage-permissions) can
tighten it. Unknown, malformed, oversized, missing initialized state or
mismatched certificate/key/receiving identity is unavailable, never a fresh
identity or empty-trust fallback. Initialization cannot silently replace a
previously used identity. Fixed errors do not expose private keys or raw native
diagnostics; same-account and OS-privileged access is outside this protection
boundary.

**Pair once, reconnect until revoked.** Reopening the same protected identity and stores
retains the exact peer keys and directional grants without approval on each connection or
session. Permission has no age-based expiry; disconnects and host restarts do not revoke
it. Each outgoing target has its own remembered pin, and A accessing B never grants B
access to A. Changed keys are refused, and a different receiving identity cannot inherit
old grants. A pending human-approval deadline is separate from that remembered permission:
the pairing callback exposes its configured deadline and a fixed settlement outcome for
host-owned notifications, not a grant-expiry timer or proof the peer received a
reply. The network sidebar's two-minute approval window is not a two-minute grant
lifetime.

Each synchronous store mutation publishes a complete candidate before making it usable
in memory. The host's separate acceptance and grant writes are not one atomic pairing
transaction; both current facts are still required. Uncertain publication invalidates the
handle rather than asserting a successful rollback. File sync, atomic publication and
best-effort directory sync are scoped guarantees, not a power-loss guarantee. This is a
single-writer component under the existing owning-host lifecycle, not another daemon or
an arbitrary multi-process database. Windows storage tests are filesystem evidence only,
not native terminal UI readiness. The network sidebar is the explicit human-accessible
pairing surface built on this foundation; starting a host still initializes nothing by
itself.

### Remote roster metadata foundation (metadata only)

The source also includes a metadata-only roster bridge over that peer transport
(#478). The network sidebar attaches one viewer per connected destination, so
the bridge is reachable from the optional native session host. Ordinary Pi, the
standalone launchers, and importing the modules still start no networking by
themselves. Existing local owner, viewer, and passive behavior stays fully
active. The transport it uses is ordinary TLS/WSS, not a stub.

The owner side observes the same single local session manager that already backs
local session operations, through a coherent snapshot-and-watch seam keyed to a
fresh owner service-run identity and monotonic observation revisions. It
publishes one bounded, versioned roster-metadata snapshot and bounded live
updates over an explicit paired channel. A full snapshot is assembled and
applied as a whole, fenced to the current subscription, owner run, and
observation revision, so an older, duplicate, or partially applied update cannot
regress or mix a roster. Authority is rechecked against the current accepted
peer identity and the current receiving-side grant. Stopping a subscription or
disposing the bridge releases only that observation; it never shuts down,
pauses, or stops owner sessions.

Each published row carries only display-oriented roster facts: the stable row
id, title, the exact owner-side workspace path, lifecycle, live-process and
input-surface observations, busy and pending-input observations, generic
activity lines, the canonical native conversation identity (session id, epoch,
and observed native name), separate ownership and activity-intent counts, a
known exit code, and bounded display-safe error text. Unknown and absent
observations stay unknown — never idle, zero, or false — and ownership counts
stay separate from the displayed activity-intent counts, exactly as locally. On
Windows, the bundled ConPTY sometimes reports a child's exit without an exit
code (an upstream node-pty race), so that code is shown as unknown; lifecycle and
cleanup act on the exit itself. The native current-file guard, agent/account
directories, configuration, provider
and credential data, prompts, transcripts, question text, terminal or output
bytes, and image data never enter a row. The metadata projection does not alter,
filter, or rebuild native session-pane contents, which remain the owner's own
terminal. Error text is stripped of terminal-control hazards and recognizable
credential patterns and bounded to a display-safe message with a fixed fallback;
that is not a blanket arbitrary-secrets guarantee, and nothing here globally
scrubs native pane or workspace data. Workspace paths are exact owner-side
values: bounded, never resolved, rewritten, or redacted, with rendering
sanitizing its own cells.

One owner is unchanged: session ownership stays with the owner host, and a
client holds only a projection of it. A lost projection — a disconnect, a
stopped subscription, or an unavailable owner — means *not current*, never idle
and never zero. No second controlling host, separate ACL, exclusive-controller
lease, or new revocation lifecycle policy is added.

The roster projection itself stays metadata-only: connecting a destination adds
no terminal content, input, or session operation by itself. The base `roster-v1`
capability cannot create, stop, or close an owner session; the separate optional
[Close](#owner-close-transport-foundation),
[Create](#owner-create-transport-foundation), and
[Saved](#saved-conversations-on-a-connected-owner) capabilities each add
explicit owner-routed operations without requiring a content selection. A
deliberate selection can display one exact row's native viewport (see
[Selected native viewport](#selected-native-viewport-interim-display-scope));
every other row stays metadata-only. That is an implemented protocol scope, not
a view-only permission kind or a controller lease. See the network sidebar's
operational behavior and optional manual comparison next.

### Network sidebar: hosting, pairing, and remote metadata

The optional native session host exposes **Settings → Network** in its sidebar
when the network UI snapshot is attached. Ordinary Pi sessions and both
standalone review-gate launchers are unchanged and have no Network entry. The
sidebar is a pure display and command frontend: one coordinator owned by the
host performs every listener, client, consent, trust-store, and preference
write. Remote rows never become local sessions: they are typed remote cards, not
fabricated local entries, even when an owner-supplied row id collides with a
local one.

**Fresh start versus saved state.** With no saved network preferences, a fresh
host creates no peer keys or identity, no preferences or trust document, no
listener, and no connection. Starting a host initializes no network state: it
reads saved state, then restores an explicitly saved hosting setting and
schedules an eligible remembered Auto setting, but never creates an identity,
starts discovery, or silently chooses an address or port. The first explicit
Enable hosting or Connect creates an identity when none exists. Hosting is
initially off. With no saved listen address or port, the Network pane prefills
the editable suggestion `*:8088` in the separate Listen address and Listen port
rows and in their editors, so Enable or Apply can be chosen without typing
first; `*` requests one dual-stack listener that accepts IPv4 and IPv6 on that
single handle, and an explicit `0.0.0.0` is an IPv4-only request. The suggestion
is a local draft only: it is not written to the saved settings, and nothing is
bound, saved, or created until an explicit action. A saved address and port stay
shown exactly as stored, an unsaved edit stays visible until the next explicit
action, and unavailable settings stay unknown and keep Enable refused. The pane
shows the address and port actually bound, with a bound IPv6 endpoint written
`[::]:8088`. Disabling hosting stops the listener and keeps the saved setting;
the address and port the operator submitted are the only bind input, no
other address or port is substituted, and a failed bind is reported rather than
retried somewhere else. There is no daemon between host runs.

**Destinations, pins, and approval.** Each saved destination is a local alias
and endpoint with its own remembered server key; saving a destination creates no
key, socket, or connection. When first pairing is needed, Connect requires the
receiving person to approve the incoming request and the connecting person to
confirm the exact server key their TLS handshake actually proved. The
approval window is two minutes and is a human deadline, not a grant lifetime.
Consent is shown with the immutable name, fingerprint, and endpoint captured
when the request arrived (an endpoint that was not provided stays unknown), and
its controls become actionable only after that exact dialog has actually been
written; a resized or semantically changed dialog must be written again before
it can approve or deny anything. Incoming requests also raise a persistent,
non-focus-stealing alert in the roster, and a bell is attempted once when the
request arrives when the remembered bell setting is on (it defaults on and can
be turned off); the visual alert persists with the bell muted. The alert is not
a modal and never takes focus or changes the selected native owner. When the
roster is hidden or too narrow for a usable pane, a bounded alert band reserves
real rows and may resize or reflow the local child; it renders no approval
control.

Association is one-time and persists until revoked, with no age-based expiry.
Reopening the same identity and trust store needs no repeated approval. A
changed key, missing initialized trust, or unsafe/corrupt store fails closed: it
is reported with a fixed reason and is never re-paired, rotated, or overwritten.
Only an unsafe-permission refusal can be offered the explicit, confirmed
[permission repair](#repairing-network-storage-permissions), and an explicit
Connect does not replace a changed remembered key. Editing a saved destination's
address keeps that same remembered key: the destination is the same destination,
so the next explicit Connect must prove the same exact key at the new address, and
a server identity that changed along with the address is refused with that same
fixed terminal report. Independently verify the
intended identity before choosing to Remove and re-add a destination to confirm
a new key. Receiving approval is directional: A approving B lets B connect to A
and does not grant A access to B.

**Remembered settings and automatic recovery.** Auto reconnect is off by
default. When enabled, it recovers only previously connected destinations after
host start or an unexpected loss, and only when a pin is currently remembered,
no explicit suppression applies, and no terminal authorization failure has
occurred. It never prompts for an unknown key, never pairs automatically, and
never replaces a changed pin.

The viewer waits 1, 2, 4, 8, 15, then 30 seconds between attempts. While the
destination remains eligible, the sidebar keeps showing **retrying** and the
viewer waits 30 seconds after each further transient failure, even after hours
offline. Attempts never overlap for a destination, and waking from sleep does
not trigger catch-up attempts. An authenticated connection resets the delay.
Disconnect, Remove, turning Auto off, or closing the viewer cancels retries.
Turning Auto off leaves healthy connections alone.
Disconnect keeps the association but persists suppression until an explicit
Connect, including across host restarts.

The Network pane also shows **Remote input/copy** (this viewer only;
Enter toggles it) and **Allow remote history deletion** (this host's owner
policy; Enter toggles it), each with its saved on/off value; see
[Native input and copy](#native-input-and-copy) and
[Saved conversations on a connected owner](#saved-conversations-on-a-connected-owner).
**Allow remote configuration of review settings** is a separate owner policy, Off by default.
When On, any normally authenticated connected peer can read and save the values in the
[Review settings editor](settings.md#sidebar-review-gate-settings-disk-only), including saved
scheduled instructions and Browser permissions for future sessions. A saved Primary evidence
method change also applies to the owner's open native review windows. This policy does not
expose Network settings or change trust, peer grants or separate host permissions. Turn it
Off before reverting to a build that predates this setting: older builds may refuse the saved
Network preferences document when it contains the On field.
Like the other toggles, Enter or a click acts only on the state the drawn row
displayed (a click additionally needs that row's written frame), and an unknown
settings value sends nothing.

**What each action does and does not do.** In the Network pane, Enter opens the
highlighted control or row, and `c`, `x`, `r`, and `v` connect, disconnect,
remove, and revoke the highlighted destination or receiving permission.
Add destination opens a field menu whose Name, Host, and Port rows each edit one
local draft value in any order: the editor shows only the chosen field and the
other two drafts stay on the menu; Enter saves that field and returns to the
menu, Escape abandons only that edit, and the destination is sent only by the
menu's single Add destination action, which validates all three values first and
then returns to the Network pane; leaving the menu sends nothing.
Each saved destination also draws its own **Edit address** row, so Enter or a
left-click on that written row opens the destination's address menu. The menu
names that one destination and its endpoint and states that the name, port,
history, and remembered key stay fixed. Its single editable row prefills the
saved address — there is no port or name editing here — Enter saves the new
address locally and returns to the menu, and Escape abandons only that edit,
changing nothing and connecting nothing. The menu's one **Save address and
reconnect** action is a single deliberate gesture: it validates the address,
saves it, then makes one ordinary explicit Connect to the new address, with the
same approvals any other explicit Connect needs. Nothing else is inferred: the
edit itself never clears, rotates, or re-pairs the remembered server key, and a
server identity that changed with the address is still refused with the existing
terminal key-changed report and prompts for nothing new. The edit also never
sets or clears a saved Disconnect suppression; the explicit Connect it then makes
behaves exactly as any other explicit Connect, so that suppression is cleared by
the Connect, as it always has been, and the edit alone never writes one. A saved
change retires the old endpoint's in-flight attempt, owned retry timer, channel,
and displayed content, so a late completion of the old connection cannot
reappear, and the new address is the only one dialled afterwards. The edit never
changes the Auto setting, and after a host restart the ordinary
automatic-recovery rules apply to the saved address unchanged. An edit whose
destination was removed, re-added, or re-addressed since its row or menu was
drawn is refused as stale: nothing is saved and nothing is connected.
A single left-click on a row the pane actually drew performs that row's ordinary
Enter action once through the same activation path — it selects a destination,
opens a destination's Edit address row, opens a field or the Add menu, or opens
a pending request's review — and it decides nothing that Enter would not. A
press whose drawn row, pane geometry, or
displayed state has since changed is refused instead of retargeted, and
releases, drags, and non-left buttons activate nothing and are never forwarded
to a native child. Removing a destination forgets only this side's saved
endpoint and local remembered pin; re-adding it requires confirming the key
again. It never revokes the other host's receiving grant and never stops its
sessions. Revoke removes only this side's current receiving permission for that
peer; it does not change the opposite direction, stop a session, or shut down
the owning host. When this host is the viewer, its own Revoke leaves an existing
outbound view intact: that view uses the owning peer's separate receiving grant.
Revocation by the owning peer makes the selected display unavailable. None of
Disconnect, Remove, or Revoke stops remote work. A receiving grant has no
view-only variant: displaying the selected row's native viewport is part of the
same implemented display scope, not a separate permission kind. Remote input
forwarding and copy travel only through the default-on
[native I/O bridge](#native-input-and-copy); this viewer's **Remote input/copy**
setting turns forwarding off for its own displayed remote pane, and the separate
**Allow remote history deletion** setting is this host's owner-side policy.
Neither setting is changed by, or changes, Disconnect, Remove, Revoke, Hosting,
or Auto.

**Ownership and shutdown.** Several destinations may be connected at once. Every
destination's rows project into the same existing left roster as typed remote
cards, in any order among the local cards (see
[Reordering sidebar session cards](#reordering-sidebar-session-cards)), and
exactly one displayed session supplies content for this host's pane: either one
selected local row or one deliberately selected remote row, never both. A remote
card is a separate typed entry, not a local session row; it shows the owner-side
roster facts and honest current or stale state, and Enter or a drawn left click
on it selects that row's native viewport for display (see
[Selected native viewport](#selected-native-viewport-interim-display-scope))
without changing any local row's process, input ownership, saved state, or the
roster. Remote keyboard, canonical mouse, whole text paste, and text copy travel
through the default-on [native I/O bridge](#native-input-and-copy) while this
viewer's Remote input/copy setting is on. A deliberate New-form Host choice can
ask one connected destination's owner for one blank child, as described under
[Owner Create transport foundation](#owner-create-transport-foundation), and the
Saved picker can browse, resume, and delete one connected owner's saved
conversations, as described under
[Saved conversations on a connected owner](#saved-conversations-on-a-connected-owner).
`SessionSpawn` stays on the calling child's own host unless it names an exact
paired `host` (see [Starting and owning sessions](#starting-and-owning-sessions)),
and human handoff remains unimplemented. Close uses the highlighted remote row and its
owner, independently of the displayed stream. Host shutdown closes only
this host's owned local network resources and waits for that local settlement;
an unconfirmed close is reported and retains agent-directory ownership. It never
waits for a remote receipt or remote work.

**Remote card display.** A remote row's left card uses the local card layout and
facts: the title, the same status line, the same background activity counts, and
the same activity lines under the existing activity-only collapse. It adds
exactly one owner line — an indented `host <label>` line directly below the
title, where the label is the owner's bounded display name, never an
identity claim — and it shows no workspace path. That one line is clipped with
the card's usual ellipsis when the label is unusually long, rather than wrapping
or widening the card, and the honest stale marker leads it so a long label
cannot hide the observation. Only the host's friendly name is painted, in Pi's
own cyan variable colour and at the same unbolded weight as before; the
indentation, the `host` word, and the `[stale]` marker stay in the pane's normal
text colour. The status line names the row's harness exactly like a local card; it
says the generic `agent` only when the owner's connection could not report which
harness its rows use (an older owner, for example), and a row keeps the same label
after its roster goes stale. The leading selection marker is omitted in this example:

```
Build runner
  host studio-mac
  Pi idle | input none
  bg tasks 0 | shells 0
    Ready
```

The exact owner-side workspace path and the rest of each row remain transported roster
metadata exactly as before; this is a readability change to the left card only. Network
details, selection, Enter and drawn-click actions, and activity-only collapse are
unchanged.

**Session counts.** The left list's title counts this host's sessions, for example
`Sessions (3)`. When remote cards are listed it also shows a total, for example
`Sessions (3 local, 8 total)`. The total is the local sessions plus the remote ones
not marked `[stale]`, including cards scrolled out of view. A pane too narrow for
both counts shows only the local one.

**Settings and trust storage.** Hosting intent, the Auto and bell settings, the
viewer-side **Remote input/copy** setting, the owner-side **Allow remote history
deletion** policy, and saved destinations are kept in a protected preferences
document below the session-host state directory, separate from the key/trust
document. The two newer settings are optional in that version-1 document: absent
means on, and only an explicit Off is written, so an existing valid document
keeps working unchanged. Saving a setting such as muting the bell or turning
Remote input/copy off never creates an identity, a `peers` directory, key
material, or a listener. Both documents require verified operating-system
protection before private or preference bytes are written; they are not
encrypted at rest and use no OS credential-store service. Existing unsafe,
malformed, unknown-version, or missing-initialized documents are refused
untouched and never reset or rotated; opening, reading, or saving never repairs
them. The one exception is the explicit permission repair described next, which
changes only protection. Same-account and OS-privileged access remains outside
this boundary.

Trust, storage, and consent boundaries are detailed in
[Session-host peer network](security-model.md#session-host-peer-network-optional).
This sidebar changes no Windows, native-mobile, browser, or physical-input
certification claim; the platform limitations above still apply.

**Optional two-host comparison.** To check the host by hand on two machines, run
the optional `pi-review-sessions` host on each. On host A, open **Network**,
review or edit the prefilled listen address and port, apply, and start hosting;
on host B, add a destination for A's address and port and press Connect. Compare
each host's displayed identity key with the fingerprint the other host shows for
approval through an independent channel if you need to rule out an active
interceptor during first pairing, then confirm the server-key dialog on B,
approve A's incoming request, and compare B's remote rows with A's local roster.
Select one of those remote rows on B and confirm its owner's native viewport
appears while A keeps running and B's own local sessions are untouched. With B's
Remote input/copy on, type a harmless unsent draft into that pane and confirm it
appears in A's session without changing A's own focus; then select a local row
on B and confirm the remote stream is released rather than retained. Open Saved
on B, change its Host line to A, and compare the rows with A's own Local Saved
picker without resuming or deleting anything you want to keep. Disconnect on B
and confirm the rows become stale, then remove the destination on B and confirm
it forgets only that endpoint and local pin. These are optional manual checks,
not an installation, support, release, or cross-machine readiness claim; CI does
not run them.

#### Repairing Network storage permissions

When a protected Network document or one of its fixed directories cannot be used, the
Network pane says why instead of using defaults: settings, Hosting, Auto, destinations,
and the identity stay unknown, and nothing is created. Each refusal names one fixed
reason and one fixed item by its conventional name below the Pi agent directory
(`session-host`, `session-host/peers`, `session-host/peers/state.json`,
`session-host/peer-preferences`, or `session-host/peer-preferences/preferences.json`),
never a resolved path, error number, mode, account identifier, or native output:

| Reason | Meaning | What to do |
| --- | --- | --- |
| Access beyond your account | Broad owner/mode bits or Windows access entries | Use **Repair permissions** when offered, or restrict the item yourself, then restart Pi |
| Extended ACL entry | A macOS ACL grants another account | Use **Repair permissions** when offered; an ACL the repair cannot prove is refused, so remove that entry yourself |
| Link or unexpected object | A symlink, junction, other type, or extra hard link | Replace it with a real item you own; it is never followed or changed |
| Another owner | Owned by a different account | Have ownership returned; it is never taken over |
| Protection not verifiable | The platform or Windows helper cannot prove protection | Nothing is changed; on Windows check that Windows PowerShell is available |
| Unreadable | Access denied or an I/O error | Check your access and the disk |
| Damaged | Empty, oversized, unparseable, or an unknown version | Restore from a backup; for the identity see the manual replacement below |
| Document missing | An initialized directory without its document | Restore it, or follow the manual replacement below; no key is generated |
| Changed while checked | The item changed during the check | Make sure nothing else modifies it |

Showing a refusal performs at most one read-only eligibility check, and only for an
access-permission refusal; it never runs while drawing the pane or on a timer. When every
present fixed item can be tightened and none is refused, the pane offers **Repair Network
storage permissions**. Otherwise it says why no repair is possible. The repair is offered
only while Network owns no listener, connection, connection attempt, or unconfirmed
teardown; disable hosting and disconnect first. Pending automatic retries are cancelled
without saving any Disconnect intent, and local or remote sessions are not stopped.

The repair always opens a confirmation first, with Cancel selected. It lists the
five fixed items and what happens to each (repaired, already protected, or
absent and not created) and the new protection: owner-only access with no other
account's ACL entry on POSIX systems, or a protected access list for only
your account, SYSTEM, and Administrators on Windows. It states that contents,
the identity key, pins, receiving grants, saved settings, and destinations stay
byte for byte and that ownership is not changed. It also states that the agent
directory, its parent folders, and every other file are not touched, and that
nothing is created, deleted, or swept recursively. It warns that repair cannot
undo earlier access and recommends separately replacing the identity key if
another account could have read it, and that Network stays unavailable
until you restart Pi. Repair acts only from the exact confirmation the terminal
actually wrote, with Repair chosen. A resize, a changed assessment, a hidden or
too-small dialog, Cancel, Escape, a repeated key, or pasted text requests
nothing. The host re-checks the written frame, Network inactivity, and a fresh
read-only assessment equal to the one shown immediately before changing
anything.

The repair never hosts, connects, creates a key, reopens a store, restores saved
Hosting or Auto, or retries. When protection changed, or may have partly
changed, Network stays unavailable with a persistent restart status, and every
Network action is refused until you deliberately restart the host. A refused or
unnecessary repair changes nothing. The repair cannot revoke handles another
process already holds or prove that earlier exposed state stayed secret; it
never rotates or deletes a key automatically. If exposure was possible, follow
the manual identity replacement below after the restart.

Creating Network storage is separate. A missing `session-host` directory is
created private at creation, and a first save creates its private directories
and document. When that private protection cannot be proven at creation (for
example under some inherited macOS ACLs), the directory may still be created for
local session-host use, but Network refuses it as unsafe and claims no
protection. It then needs this explicit repair; it is not repaired
automatically.

These behaviors are covered by focused tests of the real coordinator and storage
backend on POSIX, sidebar and Main confirmation tests, and an opted-in
native-Windows ConPTY companion acceptance described in
[Development](development.md#network-storage-permission-repair-494).

#### Manually replacing the network identity

Repairing the protection of the trust document never changes its key or bytes:
the identity, outgoing pins, accepted peers, and receiving grants are kept.
Neither a permission repair nor a replacement undoes an earlier disclosure: if
another account could read the document, assume its private key was copied. The
application has no automatic key rotation, reset, or deletion. Retiring
this host's key is a separate manual choice, and this is the only supported way
to do it. It discards every pairing and leaves this host's network unavailable
until you pair again.

Do not delete `state.json` alone. A `peers` directory without its document is refused as
unavailable on every start; it is never treated as a fresh identity, and no key is
generated.

1. **Coordinate with paired peers.** On each host paired with this one, Revoke
   this host's receiving permission and Remove the destination for this host.
   Replacing the key here revokes nothing elsewhere: until each peer does this,
   a copy of the old key can still authenticate to that peer as this host.
2. **Turn off saved intent.** In this host's Network pane, disable hosting and
   turn Auto off, so the next start does not try to restore either one.
3. **Settle and quit.** Let local sessions and network work finish, then quit
   normally (see [Quitting and cleanup](#quitting-and-cleanup)); do not
   force-stop busy work. Continue only after the host has exited and released
   agent-directory ownership. A running host keeps using the old key from
   memory.
4. **Quarantine the whole directory.** Confirm that
   `<agentDir>/session-host/peers` is the real directory for this agent
   directory and that it is private and owned by your account. Create a private,
   owner-only directory outside the agent directory, on the same filesystem, and
   move the entire `peers` directory into it. Leave `peer-preferences` and every
   other file in place. If the path or ownership is uncertain, or the quarantine
   or its parent cannot be made private, stop.
5. **Restart.** Opening the trust store creates no key. Saved preferences and
   destinations remain, but outgoing pins, accepted peers, and receiving grants
   left with the moved document, and Auto skips destinations without a pin.
6. **Create the replacement deliberately.** Choose Enable hosting or Connect. Only that
   explicit action generates the new identity; confirm that the shown fingerprint changed.
7. **Re-pair both directions.** Each direction needs a new approval; compare
   fingerprints through an independent channel. A peer that still remembers the
   old key refuses this host with `PEER_KEY_MISMATCH` until it Removes and
   re-adds the destination; Connect never replaces a changed pin.

**Undoing before step 6.** Settle and quit again, confirm that
`<agentDir>/session-host/peers` is absent, move the quarantined directory back
without overwriting anything, and restart. The peers' Revoke and Remove actions
from step 1 are not undone.

The quarantine still holds the old private key. Keep it private until you deliberately
destroy it, and note that deleting a file does not guarantee erasure from SSDs, snapshots,
or backups. Same-account and OS-privileged access remains outside this boundary. This
sequence has been checked on macOS only; Linux and Windows have not been exercised.

### Selected native viewport (interim display scope)

The source can also display one deliberately selected remote session's native
viewport (#389). Remote rows from every connected destination project into the
**same existing left roster** as typed remote cards — there is no second
sidebar, authoritative roster, session manager, listener, or daemon. Each card
identifies its owner host and row; a selection carries the observed owner run,
or honestly records that it is unknown. Exactly one native content stream is
selected at a time across all destinations for this viewing sidebar. Local and
remote selection identities stay separate even when an owner-supplied row id
happens to equal a local one, and remote metadata never becomes local process,
input, or trust authority.

Selecting a remote card (ordinary Enter, or a drawn left click on it) asks that
owner for the row's native viewport, and the pane then shows that viewport:
ordinary visible Pi and conversation text with its generated SGR styling,
cursor, Unicode cells, and the bounded typed Kitty PNG images, placements, and
text fallbacks the native surface already produces, drawn through the existing
compositor, graphics layer, and bounded writer. It is deliberately not a
transcript, not a raw PTY or terminal-control stream, and it carries no separate
private configuration, provider/credential, authentication, current-file,
structured-question, or hidden telemetry records. Rows that are not selected
stay metadata-only, and the owner watches only the subscribed row, so a session
nobody selected is neither captured nor resized for this viewer. Visible
terminal text can itself be sensitive, and displaying the deliberately selected
row is the intended behavior of this slice. There is no text-only or no-graphics
shortcut. The 64 KiB bound is one protocol message, not a whole-viewport
ceiling: a complete viewport is carried as one bounded begin/chunk/end transfer
with a defensive 64 MiB assembly ceiling.

Transport and authority are unchanged. The viewer opens the additive
`pi-peer-content-v1` lane on the same TLS/WSS `/app` upgrade as the roster lane,
on the same listener, with the same exact TLS-proved peer key, the same current
remembered pin, and the same directional receiving grant. This adds no listener,
daemon, manager, permission kind, controller lease, or stored state, and it
never pairs automatically or replaces a changed pin; a sending result still
never claims the owner wrote or the viewer rendered anything. The owner side is
the same owning service over the same single session manager that already
supplies the roster: it reads that manager's inventory snapshot to fence a
subscription against the exact observed owner run and row, takes one read-only
content watch on that row, and registers this endpoint's own independent viewer
contribution, so the ordinary per-session geometry minima apply and no other
session is touched.

Selecting a remote row retires only this viewing surface's local participation:
it no longer displays that local row or contributes its geometry or input, and
every local and remote child keeps running. `n`/No session, Main focus, and
passive behavior remain exactly as described elsewhere in this page, and a
session with no viewer keeps its last canonical size. New session starts on
Local while a remote row is displayed, so an ordinary New never redirects
creation to the remote owner; a deliberate Host choice on the New form can still
target one connected destination, and a late completion cannot replace a later
deliberate selection. A lost connection, Remove, Disconnect, or revocation by
the owning peer makes the selected display unavailable without stopping remote
work. The deliberate target stays selected and the pane shows a host-owned
status instead of another host's content, a local session, or a silent fallback.
Replacing one selection with another — remote A, remote B, local, or none —
first retires the one stream through the coordinator's bounded settlement
barrier, so streams are never stacked and a retirement never becomes a second
selection. This confirms only local retirement, not an owner acknowledgement or
remote settlement; the owning side independently retires its own subscription
resources.

Display authority is fenced, not inferred. A published viewport must still match
this sidebar's own selection generation, destination, owner run, and owner row;
it must carry the owner's subscription identity, a monotonic publish sequence,
the canonical geometry and its revision, and the exact native conversation tuple
when one is known, and its frame must match that geometry. Only the frame the
writer actually committed identifies the drawn source. A queued, held,
superseded, covered, or unchanged candidate for a new semantic source cannot
authorize a click or copy. Repainting the same accepted frame does not invent a
new source receipt. Input modes and cursor facts carried with a viewport are
inert observations for rendering; they grant no input.

Keyboard, canonical mouse, whole text paste, and text copy travel through the
[native I/O bridge](#native-input-and-copy), which normal production Main
enables by default; this viewer's remembered **Remote input/copy** Network
setting can turn forwarding off for its own displayed remote pane only. While it
is off, native-pane keyboard, paste, and mouse packets are not forwarded to the
remote owner (one brief fixed notice says nothing was sent), and no local child
ever receives them on that stream's behalf. That setting is a per-viewer
preference, not a permission kind, grant, or owner-side policy. A deliberate
New-form Host choice can create one blank child through the owner-routed Create
capability described below, and the Saved picker can reach one connected owner's
saved conversations (see
[Saved conversations on a connected owner](#saved-conversations-on-a-connected-owner)).
`SessionSpawn` reaches another owner only when it names that exact discovered
`host` (see [Starting and owning sessions](#starting-and-owning-sessions)), and
human handoff is not implemented. The owner-routed Close
controls are described below. Standalone Pi is unchanged. Each
hosted row's own surface captures OSC 52 without passing it through to the outer
terminal. At capture, the host attributes the copy to the last accepted input on
that exact row — the owner or one viewer — and a viewer-routed copy reaches only
that viewer if it remains eligible, with no broadcast and no owner fallback (see
[Native input and copy](#native-input-and-copy)). The limits
local and SSH copying keep are the ones the
[clipboard section](#clipboard-copying-over-ssh) describes.

### Owner Close transport foundation

An optional `roster-close-v1` capability adds exact owner-run/row Close requests
to that owner's existing paired roster channel. It is acknowledged only when the
host has a real owner Close provider. An older peer or a host without that
provider is unsupported, not silently upgraded or connected on demand. The
current TLS-proved peer key, pin and directional receiving grant still gate each
request and reply; capability negotiation grants no authority.

The provider reuses Main's one manager, stop ladder, and roster-removal
bookkeeping. It needs no selected content stream, native conversation tuple,
viewer, or controller lease. Unconfirmed requests recheck positive idle on the
owner; busy or unknown activity returns `confirmation-required`. Requesters
supply the confirmed flag only after explicit confirmation on the requesting
sidebar. Confirmed requests use only the existing bounded stop ladder. Only the
manager's actual exit or settled-error removal authority can remove a row; saved
conversations are never deleted. Different rows may close in parallel, while a
pending close never starts a second ladder for the same row.

Fixed results distinguish removal, stopped-but-retained, confirmation required,
unconfirmed, refused, busy, and unknown. The requester does not optimistically
delete a row: only the owner's roster observation changes that projection. Once
a send was attempted, a lost reply or uncertain write remains unknown and is not
replayed. Disconnect, Remove, Revoke, or dismissing requester UI cannot cancel a
stop the owner already accepted; network teardown does not establish process
settlement.

With the left roster focused, `d`/Delete acts on the remote row the host actually
wrote as its complete highlight, not a queued logical selection or the displayed
content stream. Positive idle permits a direct request; busy or unknown activity
opens the existing left confirmation pane. The exact target, confirmation generation,
render token and current geometry must have a real writer receipt before confirmation
can submit once. Held, tiny, clipped, stale or superseded frames authorize nothing;
a changed native conversation tuple or content epoch is not a Close prerequisite.

If the owner reports `confirmation-required` despite a cached idle card, the
next deliberate Close opens confirmation; it never opens automatically or
replays the request. Every still-addressable target retains that reminder until
it is acted on or positive owner/run/row disappearance or settlement makes it
obsolete. An exited or settled-error row still sends removal to its owner, not
local deletion. Local Close, Quit, saved-history deletion and stream selection
are unchanged. Close itself enables no native input, paste, copy, creation, or
resume; native input, paste, and copy are the separate
[native I/O bridge](#native-input-and-copy), and creation is the separate
rowless capability described next.

### Owner Create transport foundation

An optional `roster-create-v1` capability adds rowless owner-create requests to
that owner's existing paired roster channel. It rides the same authenticated
roster-metadata lane on the same listener and TLS/WSS `/app` upgrade, and it is
acknowledged only when the host really holds its own create provider. An older
peer, or one without that provider, is unsupported rather than silently
upgraded, paired, or connected on demand: the New form reports one fixed notice
and sends nothing. The current TLS-proved peer key, remembered pin, and
directional receiving grant still gate every request and reply, and capability
negotiation grants no authority.

One request names this owner's exact run, one canonical workspace, the optional
`createWorkspace` choice, a fresh correlation id, and a per-channel monotonic attempt
number. It carries no row id, native conversation tuple, epoch, input mode, viewer,
selected stream, displayed row, or requester-resolved path. The creation choice is
only explicit intent for the owner's own launch, so an owner whose current roster
is empty is a valid first target. The owner's
provider reuses the same one manager, run identity, and launch path as its own local New,
with the workspace and creation choice. There is no duplicate fence,
workspace deduplication, transport-side path resolution,
trimming, activation, or focus change. Only an owner that acknowledged
`roster-create-workspace-v1` receives a creation request. Cloning also requires
`roster-clone-workspace-v1`. The requester refuses a checked
request to any other owner and sends that owner nothing. The owner's own local
Main owner, selection, and drafts stay exactly as they were. No new creation prompt or extra creation notice is
shown to the owner; normal roster updates and runtime/persistence warnings are unchanged.

Requester-side facts are checked independently of the owner's. Admission and the
final transport write re-check the observed exact owner run, the remembered pin
against the channel's TLS-proved key, this side's identity against the borrowed
client, and the destination channel and epoch. The New form adds its own fences:
the exact drawn, uncovered frame the writer actually committed, its host
identity and owner run, its canonical workspace, its pane geometry and geometry
epoch, and one request receipt that is consumed before dispatch. The caller's
written-form check is evaluated first inside the ordered write and the owner
facts are re-checked after it returns, so a stale caller cannot submit anything
by itself. One create is in flight per channel; a second is refused rather than
queued, evicted, or retargeted. The attempt number is a monotonic anti-replay
scalar, not a newest-answer fence: a duplicate or older number is refused before
the provider is reached, and a later request never cancels a child or drops an
earlier result.

Workspace text is the exact canonical value the form held, inside the form's own
existing bound of 2048 code points and its derived 8192 UTF-8-byte ceiling.
Nothing is trimmed, resolved, normalized, or substituted by the transport, and
the owner applies its own existing launch semantics; spaces, slashes, and
Windows backslashes are preserved. No new listener, manager, queue, replay
cache, registry, permission kind, controller lease, or stored state is added.

Fixed owner facts are the whole answer. `started` means this owner's manager created a
row in the exact requested run that is alive with a live process in the owner's own
post-create inventory; it claims nothing about agent execution, native readiness, a
durable roster write, or a requester/client receipt. An addressed create that produced
nothing usable is `unconfirmed`, and it may have left an error row behind. `refused`
means the owner declined the request before adding a row or starting a child. For
unchecked New requests, `workspace-missing` means the owner found no workspace and
refused before creating a directory, adding a row, or starting a child. The owner
sends this fixed fact for Pi or native New only when both sides negotiated
`roster-create-workspace-result-v1`; otherwise it sends `refused`. The capability
changes reporting only. A negotiated clone can also return `clone-failed` with
a fixed reason and no Git output. This confirms that the child did not launch.
`unknown` claims nothing either way, and it is also what a lost reply, an elapsed
patience window, a retired destination, or an unreadable inventory produces.
The requester waits 15 seconds for ordinary creates and six minutes for a
clone result. Expiry does not cancel the owner's create or cause a retry.

Nothing local is fabricated by a request: no local row, child, or input owner is
created or accepted. Only the owner's roster projection lists the new row, so no
optimistic row exists; until that projection arrives the pane reports that it is
waiting for the row. A `started` answer displays that exact returned run and row
only while the same request still owns the form; a superseded, dismissed, or
newer form is left untouched. Every refusal or uncertainty is reported as a
brief, non-modal, fixed notice that carries no payload, path, exception text,
retry, or automatic re-send. Close, Quit, saved history, hosting
settings, Auto, the editable listen default, and protected identity/pin
persistence are unchanged. Remote New neither uses nor requires the separate
prompted `roster-session-spawn-v1` exchange that `SessionSpawn` uses for a paired
`host` (see [Starting and owning sessions](#starting-and-owning-sessions)); that
exchange never implies blank or native New support.

### Resume and Retry on a paired host's card

A paired card offers **Resume** when its owner reports a stopped session it can
reopen, and **Retry** when its owner could not restore the exact saved
conversation. That includes a remembered session that has no process yet, which
is listed as an unavailable card. Enter or a click sends the owner one request
naming only its current run and that row. No conversation id, path, or keystroke
is sent, and the viewer never decides eligibility.

The owner checks the viewer's grant again, applies the same exact conversation,
workspace, and ownership checks as its own card, and reopens the session in the
same slot. Its own focus and selection do not change; if it was still showing that
session's last screen, that pane clears until the session is opened there. A refused or failed request
keeps the row and its saved conversation, and the owner's card states the reason.
One request per row runs at a time. The viewer waits up to 90 seconds; after that,
or after a lost connection, the outcome is reported as unknown, nothing is sent
again, and the card shows the owner's next observation.

Both hosts need `roster-recover-v1`. A viewer whose first message already names 16
capabilities, the most an earlier owner accepts, offers this one through the
protocol minor version instead, and uses it only when the owner acknowledges it.
With an earlier owner or viewer the cards look and behave as before.

`roster-callback-pause-v1` lets a paired card say `callbacks paused` for a
conversation the user interrupted (see
[native sidebar agents](native-sidebar-agents.md)). It needs
`roster-callback-health-v1` and is offered the same way: by name when there is
room, otherwise as the second flag of the minor version, beside recovery. An
owner sends `paused` only to a viewer it acknowledged this for, and sends
`degraded` with the same count to any other.

### Remote native create and provider names

The paired roster channel uses `roster-native-v1` for native owner create and
backend metadata. The additional `roster-codex-rename-v1` capability is only for
verified provider-thread rename on the owner; native create does not imply it.
The legacy `roster-native-name-v1` caption capability is neither offered nor
acknowledged. These lanes add no listener, permission kind, or stored name.

**Starting a native row on an owner.** The New form's **Provider** line is scoped to
the destination selected on the **Host** line. A Local choice offers the native
kinds this host's own launch probe finds startable; a remote choice offers only the
catalog that owner advertises, with its own labels and ids, and this host's own
choices are never merged in or substituted. Either way the only native choices are
each backend's default target — the Claude Code or Codex CLI kind in that host's
normal native setup. An older owner may still advertise configured `externalAgents`
worker profiles in its catalog; those entries are kept on the wire but are never
offered or admitted as New-session choices, and an owner advertising only such
profiles offers the Pi-only form. The choice is part of the written form the writer actually committed:
submission requires that exact frame — its host identity, owner run, canonical
workspace, pane geometry, and the drawn provider identity — and one request receipt
consumed before dispatch. The request then names the exact owner run, that one
backend, that one advertised target id, the workspace, and the optional
`createWorkspace` choice, and the owner reuses the same manager, run identity, and
native launch path as its own local New. No target is ever selected, activated, or
focused, and a native remote create never becomes a Pi create.

Changing the **Host** line, a reconnect, a replacement owner run, and a target the owner
withdrew all follow the one provider rule in
[Starting and owning sessions](#starting-and-owning-sessions). A native selection stays
only as the same built-in kind, Claude Code or Codex CLI, and is sent only after the
destination's current catalog, checked for its current run, shows that it offers it. A
configured id is never matched to another machine's id of the same name. When the form
changes the selection itself it says so, and only a form written after that change can
create, for **Local** too, so a screen still naming the old provider never starts Pi.
A native request already sent when that owner's connection, run, or catalog moves is
still reported as uncertain, never resent.
An owner that offers only Pi draws no Provider line and keeps its ordinary
Pi-only path, and a remote destination whose channel never negotiated the native
lane reports one fixed unsupported notice and sends nothing.

**Native availability.** A separate optional `roster-native-availability-v1`
capability, acknowledged only beside `roster-native-v1`, describes how the owner's
catalog is produced: the owner declares that each published catalog comes from a
fresh read-only launch probe on that owner, so it lists the kinds actually found
startable when the snapshot was published. Without it — a legacy owner, or one that
does not probe — the catalog is configuration-only and its availability is
**unknown**: it is never presented as launchable, and a current client offers no
unverified native choice for that owner, while that owner's existing Pi create is
offered only when the owner supports it. The capability adds no frame, field,
grant, or permission, and the owner still re-reads and re-proves its own live
catalog before every native create or prompted `SessionSpawn`. A fresher view of
the selected owner comes only from the existing roster resync and resubscribe on
the current connection, never from an automatic connect; while that destination is
busy, disconnected, or stale its choices are withheld or the request is refused
truthfully, with no Pi or native fallback. The terminal New form withholds native
choices until its refresh settles. If an Android refresh cannot start because the
channel is busy, Android may still show the last complete probed catalog; that is
an observation, not a promise of admission, and the owner revalidates any create.

**Naming one of the owner's native rows.** The sidebar uses the backend the
owner reported, never a guess from the label or a missing status. For Claude,
an exact restored conversation can show its last verified title in the roster
before selection; only the display label crosses, not the stored title field or
proof. `E` shows the owner's current row name and read-only `/rename` guidance.
Escape closes the guide; it sends no rename request and injects no input into
the row.

For Codex, `E` requires a current written row with an opaque name-selection
value supplied by an owner that negotiated `roster-codex-rename-v1`. The request
binds the exact paired destination, owner run, row, backend, and opaque selection
with the requested name. No provider thread ID crosses the network. The owner
rechecks authorization and selection, sends at most one exact-thread rename to
that row's private backend, and confirms only a matching provider read-back.
Confirmation is not a statement about disk durability. The row label follows
ordinary authoritative provider observation, not the edit draft or its reply.
A stale or replaced selection cannot retarget the write. An uncertain result
means the name may already have changed: check it before retrying. There is no
automatic resend, reconnect, local caption, or fallback to Pi rename.

**What this scope does not claim.** The transport and UI fixtures do not establish
live provider acceptance. Remote typing into a native row already exists on its own
authenticated, consented, host-mediated lane — `native-input-cli-v1` delivers an
authorized viewer's keys, canonical mouse packets, and whole pastes to that row's
PTY raw, exactly as the owner's own Main types them, and a hosted provider TEXT
copy crosses that same lane under its own optional `native-copy-cli-v1`
capability, routed to the one viewer whose input the owner last actually accepted
on that child (see
[Native input and copy](#native-input-and-copy)). What remains unproven is
real-provider acceptance: a real Claude Code or Codex CLI actually starting and
behaving correctly on a paired owner over a real network, a real provider actually
emitting a capturable text copy and a real OS clipboard accepting it on either end,
and Windows. A native row still has no Pi status registration and carries no
review-gate or tool-protection guarantee; that row's own provider-side status
observer, where one is armed, is a separate native family described in
[Native status observation](native-sidebar-agents.md#native-status-observation).

### Saved conversations on a connected owner

The Saved picker can show the complete saved-conversation catalog of one chosen
owner host: browse it, search it, resume a conversation there, and, when that
owner allows it, delete a saved conversation there. It uses an optional
`roster-saved-v1` capability on that owner's existing paired roster channel: the
same listener, TLS/WSS `/app` upgrade, TLS-proved peer key, remembered pin, and
directional receiving grant as every other owner request. The owner acknowledges
it only when it really holds its own Saved catalog provider and live delete
policy; acknowledgement is protocol support, not authority. No second daemon,
listener, manager, authority registry, history store, index, transcript copy, or
controller lease is added.

**Choosing a host.** The picker opens on **Local**, meaning the computer running
this sidebar, never the host of a currently displayed remote row, with a blank
query every time. While a connected destination can be offered, the picker shows
a Host line that selects Local or one connected owner. An actual Host change, in
either direction, clears the query and every result; choosing the same Host
again changes nothing, and no per-host query history is kept. Opening Saved or
changing its Host never resumes anything and never changes the displayed or
active native row. An owner whose roster is empty is a valid choice: Saved needs
no displayed row, native conversation tuple, focus, or geometry. A connected
owner without the capability, such as an older version, is an unsupported
choice. Choosing it shows one fixed brief notice and requests nothing, with no
fallback, upgrade, automatic connection, or new grant.

**What a remote row shows.** Each row carries exactly what the owner's own Local
picker row holds: the native session id, the saved conversation file path, the
canonical caption, and the recorded workspace. They are the owner's own values,
unclipped and unredacted, and they are drawn through the same row, details, and
confirmation formatter as a Local row, so the chosen host's picker looks as it
would on that host. The full saved file path is shown wherever the Local picker
shows it. A Windows owner's paths appear verbatim on a POSIX viewer. These
values are display data only. Every Resume or Delete request names only opaque
owner-issued catalog, result, and entry handles plus the exact owner run. The
requester never resolves, completes, opens, stats, or deletes a displayed path
on its own filesystem, and the owner maps each handle back to its own private
row and file identity under its own guards. No file contents, transcript, search
index, or history sync crosses the network, and there are no separate project-
or agent-directory fields. Directory names that are part of a displayed saved
file path or recorded workspace are still visible. The roster's existing
boundary is unchanged: a live child's current-file guard path still never
crosses. Saved file paths of the chosen owner do cross the network as picker
display data.

**Search and the full catalog.** Search runs on the owner with the owner's
native Saved search semantics, exactly as its Local picker would: fuzzy tokens,
quoted phrases, `re:` regular expressions, spaces, and Unicode. The query is
forwarded verbatim, with no trimming, normalization, or added length cap; its
only limit is the technical size of one lane frame. The unfiltered catalog and
any search result are reachable in full, however many rows they have, through
bounded windows over one immutable owner result. Each window states the full
result total. Entry handles stay stable across windows of the same result, and
fetching another window never relists the catalog or reissues handles. Nothing
is cut off at a fixed total, refined implicitly, or silently truncated. Existing
Up/Down wrap navigation, matching, and keys are unchanged, with no new Home,
Page, or wheel keys. The viewer keeps at most three windows, and a row not yet
fetched is a non-actionable loading placeholder. A window carries at most 4096
rows or 8 MiB, in pages of 32 rows within 64 KiB frames. A legal entry too large
for one frame is carried whole across fragment frames, never omitted or clipped.

**Resume.** Resume uses the owner's own native Saved admission: the same exact
catalog entry, recorded workspace, file identity, root, and header checks, and
the same refusal of a conversation already open or reserved by one of the
owner's children. A successful Resume starts a new native child owned by the
owner's manager in the owner's run. On this viewer only, the exact returned
owner run and row is selected for display, while the same request still owns the
picker, even when the owner's row publication arrives later. Accepted work that
finishes after the picker moved on completes without taking over this viewer's
pane, focus, or drafts, and without stopping or resizing anything. The owner's
own local focus, Main owner, and drafts are unchanged.

**Delete.** Remote deletion is governed by the owner's
**Allow remote history deletion** Network setting. This is the owner host's own
exposure policy, on by default, with an explicit Off remembered. It is
independent of the viewer's Remote input/copy setting. It is not a viewer-side
delete control, and it does not gate the owner's own Local Saved deletion. The
policy a viewer sees is a description, not a grant. Unknown or Off hides its
delete hint and blocks prepare/Delete at admission and the actual queued send.
On permits sending only with the normal written target, confirmation, and live
guards. The owner independently reads its own current policy once when each
incoming request is admitted: Off refuses before provider work; On allows that
request to continue through the independent authorization and saved-file checks.
Prepare and confirmed Delete are separate requests. A later preference change
does not revoke an admitted request, and Off followed by On wholly before
sending does not retire a still-owned intent or confirmation. A refused send is
never retried or reopened automatically. The viewer uses the same full-file
confirmation, warning, fitting, and paste guards as a Local delete, labelled
with the owner host. At removal, the owner still rechecks the channel, grant,
run, and saved-file facts. Policy changes are described without waiting for a
roster refresh, and completed deletions are always reported truthfully. The
owner keeps its existing Local deletion behavior. It tries native `trash` first
and falls back to permanent unlink, and a conversation whose workspace is
missing can still be deleted. Live, unknown, or current-file conversations owned
by the owner's children are refused, as are pending reservations and
canonical-path, header, or file-identity replacements. Every removal is
performed only by the owner.

On Android, an exact owner-confirmed successful Delete retires that obsolete
Saved result's action authority and automatically requests one fresh List for
the same still-current owner, picker, and query. While that read is pending, the
last received rows and total stay displayed with Requesting status. Only a
complete owner reply supplies the actual new result, including zero or a nonzero
total; deletion itself never implies an empty result. Leaving or changing that
picker cancels this read continuation, not the reported Delete outcome.
Prepare-only, refused, unconfirmed, and uncertain outcomes do not trigger it,
and Delete is never retried. Canceling the post-delete read retires its pending
status without issuing another request; late replies cannot revive it. This is
part of the [Android application](#android-application) behavior described later
on this page.

**Fences and outcomes.** Requests come from the picker frame, or confirmation,
that the writer actually wrote. Resume and delete-prepare need the written
picker; a confirmed delete needs the written confirmation. Each uses a one-shot
proof that is re-proved against the current semantic content, geometry, view,
cover, and lifetime inside the ordered write. An ordinary repaint with the same
content does not invalidate it, but a real change does, even one that changes
back. One Saved request is pending per channel. A newer read replaces an older
read that was not yet sent, quietly and without leaving loading gaps or stray
notices. Busy Resume or Delete requests are not kept for later submission; an
ordered transport write still re-checks authority at dispatch. Accepted
mutations are not superseded or replayed. `not-sent` is reported only with proof
that no transport write was invoked. A completed send is a transport handoff,
not proof that the owner executed anything. A loss after a write may have been
invoked is `unknown`. Nothing is retried, replayed, regranted, reconnected, or
claimed cancelled automatically. Refusals and uncertainty appear as brief,
fixed, non-modal notices without raw errors or payloads, and they never steal
focus.

### Android application

The Android application is the phone client for this session host. It connects
to a host that has hosting turned on and shows eligible direct and relayed
owners in its session cards, Saved picker and terminal. It runs no Pi session,
worker, relay or hosting on the phone. Its device and runtime acceptance is
incomplete: real-host Saved full-catalog, search, resume, network, and lifecycle
acceptance is not established, and no full parity with the desktop sidebar or
daily-use certification is claimed. It includes the Saved delete refresh above.

**New session.** Android New shares the terminal form's owner-side workspace
and provider checks described in
[Starting and owning sessions](#starting-and-owning-sessions), but uses its own
controls. With a clone-capable owner, choose **Use existing workspace** (the default),
**Create missing workspace directory** or **Clone Git repository**. An older
owner that supports directory creation keeps its original checkbox. Android
forwards the URL, optional branch and destination to that owner, which runs Git.
Its provider choices are only **Pi**, **Claude Code**, and **Codex CLI**, scoped to the selected connected
owner: Pi, which reaches that owner only when it supports its existing create,
and a native kind only while that owner's current catalog was produced by a fresh launch probe
(`roster-native-availability-v1`) and lists that kind as that owner's normal native
setup. A configuration-only catalog has unknown availability and offers no native
choice, and a configured worker profile an older owner still advertises is never
offered or submitted. A changed catalog, a replaced owner run, a reconnect, or a
different host invalidates an earlier native choice; it is refused, never silently
turned into Pi. A fresher catalog comes only from the existing roster resync on the
current connection, never from an automatic connect, and the owner still
revalidates every request. See
[Remote native create and provider names](#remote-native-create-and-provider-names).

**Open terminal.** A roster revision alone does not retire the session card's
committed Open terminal action. Its first tap can start the existing opening
flow for the same host, owner run, row, and drawn title without waiting for a
replacement commit solely because the roster was republished. Title, target,
placement, focus, coverage, and connection fences remain in force; no tap is
queued or automatically retried.

**Terminal input.** A single-finger tap on the terminal delivers one clean host
left-click and does not open the IME. A real drag still reaches the host as
selection/drag input, a two-finger vertical swipe still produces the owner's own
wheel reports, and the existing committed-frame, ownership, focus, and input
fences remain unchanged. Stream retirement handles late internal notifications
without abandoning accepted input settlements.

**Immediate-send correction context.** Terminal input leaves immediately, so the
keyboard had nothing to read back when the user corrected the current word. Each
terminal input connection now keeps a bounded record of the text it actually
handed off, and the input method reads that back as the text just before the
remote cursor. A committed correction to a word that was already sent sends only
the changed suffix: backspaces for the differing code points, then the new text.
Nothing is invented — no injected Space, Enter, or cursor movement, and no
retyped earlier word — and the user's own Space and Enter keep working. Text
that never left the phone is never deleted remotely. What the connection
remembers is an assumption about the remote line, not proof of what the host
applied: a submitted write is still only a transport handoff. Non-ledger input
or context changes retire the assumed text context, and a composition that
re-marks already-sent text is then dropped rather than edited. Keyboard flags,
ordering, proof, and lifecycle fences are unchanged.

**Create and Close.** Create submits once from the exact drawn form. After the
correlated owner `started` answer, the client closes only that exact form and
may activate only the matching row in the owner's current roster. Later user
navigation, background or focus loss, or a connection or owner-run change
cancels the deferred activation permanently. Nothing is retried or invented.
Close addresses the stable owner row. When the owner actually answers
`CONFIRMATION_REQUIRED`, the phone client opens a distinct second confirmation
entirely in its own UI. It never automatically resends `confirmed = true`,
requires no desktop step, and performs no optimistic row removal or
Saved-conversation deletion.

**Rename.** A Rename is addressed to the row's stable native identity — host,
owner run, and row id, fenced by that row's native conversation id and epoch —
not to ordinary mutable roster metadata such as the roster revision or the title
the last frame drew. A roster republish while the form is open therefore no
longer makes a deliberate Rename unsubmitable, while the connection, the
acknowledged rename capability, the current roster, the exact owner run, the
row's presence and liveness, and the native tuple still admit or refuse it. Only
the owner's positive `RENAMED` answer closes the submitted form, and only that
exact form: nothing renames a row optimistically, retargets it to another row,
or retries, and a row whose native conversation moved is refused rather than
renamed elsewhere.

**Session cards.** A compact card title is one line and width-ellipsized; the
full title stays available in details and accessibility text. A live card's agent
chip names its harness (`Pi`, `Codex`, or `Claude`) in the same colours as the
terminal sidebar, and says `Agent` only when the owner's connection could not
report which harness its rows use. Cards show the delivered owner activity: a
tool name, `Working`, or `Ready`, not full shell command text. Native
noninteractive activity-intent counts appear as `activeTasks` and `activeShells`
bubbles: an explicit `0` stays zero, a missing count stays unknown, and the
ownership counts are never substituted. There are no job lists or count popups.

**Empty hosts on the Sessions list.** A host with no session rows gets a
placeholder only while its lack of rows needs explaining. A host that has never
reported a roster, one whose zero-row roster is no longer live, and one with a
zero-row roster whose connection is not currently live each keep their existing
card with the honest reason and the existing **Connect** action. A connected host
whose current snapshot positively reported zero rows now contributes no card at
all — no label, no message, and no **Connect** button — because that empty roster
is the host's answer rather than a connection problem. When nothing is left to
draw, the list reuses its existing whole-screen empty message and its unchanged
**New session** and **Saved conversations** header. Live session cards are
unchanged, and this is display-only: no host, connection, pairing, roster, or
Saved behavior changes, and nothing reconnects or retries on the phone's behalf.

**Overlay placement.** The controls strip, status area, and a floating Keys
panel keep three independent positions, remembered separately for portrait and
landscape across app restarts. Each moves by long-press drag on its own surface,
with no extra grip. The compact keyboard icon and Keys entry keep their existing
actions and 48 dp touch accessibility. Placement data is cosmetic and isolated
from host, trust, identity, and settings state. Malformed or unreadable
placement content restores defaults with a warning, then resumes saving and
overwrites only that invalid cosmetic data; ordinary path, ownership, and
permission protections remain, and write failures are reported. Open/closed
overlay state, modifier latches, and dismissed status notices are not persisted:
they live only as long as one instance of the terminal screen, so a rotation
keeps an open Keys panel and a dismissed notice exactly as they are, while
leaving the terminal and entering it again — or restarting the app — starts
closed with nothing dismissed. Existing Back/reset behavior remains, and no new
input method is added: the terminal's own input connection only tracks the text
it handed off (see **Immediate-send correction context** above).

**Keys docking.** The Keys panel has one two-state layout per orientation,
remembered in the same cosmetic placement document as its position. Docked — the
default — it is a real bottom band: the terminal pane keeps the area that is
left, so opening it is an ordinary native resize that goes through the surface's
existing measurement, viewport request, commit, and input fences. A band
reserves its own measured height, and it never takes the area the control strip
itself measures: the strip is measured against the space currently available to
the layout — never against the pane the band has already shrunk — and the band
is capped by what that measurement leaves. While a band is composed the strip
keeps the constraint it has always carried: it leaves the band one usable Keys
viewport out of the current space and is capped and scrollable itself, so it
scrolls its own controls into view when that cap binds and the pane keeps at
least the strip's measured footprint. That bound is only as strong as the
footprint itself: once the space available to the layout is no larger than that
one usable Keys viewport the strip's own cap reaches zero, and a zero measured
footprint then leaves the band the whole available extent, so the pane can be
squeezed out entirely — no reachable pane is promised at an arbitrarily tiny
extent. With room for both natural sizes nothing is capped and the band keeps
the height it always measured. Both numbers describe the strip and the Keys
viewport, never the terminal pane: there is no fixed pane minimum and no split
of the layer. Floating Keys paints below the control strip and the notice area,
so an overlapping panel never swallows a Back, Switch, keyboard, or Keys tap.
Floating, the panel overlays the pane and reserves nothing; it moves by the same
header long-press and resizes from a corner grip, and its remembered size is a
fraction of the stable layer extent. A panel that has never been placed appears
detached from the bottom edge, with free space beside it and below it, so it
reads as a window and has room to move; that default is presentation only, never
written as a position, and a remembered position always resolves exactly as
before. The floating panel holds one interactive Keys layout, measured at its
own reference width and at the height the visible area leaves it, and stretches
it into the frame with independent horizontal and vertical factors: text,
buttons, padding, spacing, and the interior corner controls all scale together,
so a frame of any shape is filled edge to edge with no re-wrapped rows and no
blank letterbox, and the layout never re-wraps while you resize. The frame stops
shrinking at half that logical footprint on each axis, so every floating key,
the corner toggle, and the grip keep at least half their logical size — a
complete 24 dp physical target for a target laid out at 48 dp — however far a
grip drag overshoots; the floor is half the footprint the panel measured, not a
fixed number, and it belongs to the floating panel alone: a docked band's
targets are never scaled and keep their full 48 dp. A floating panel is never
measured past the pane's own visible area, and the grip reserves no strip of its
own: it is the trailing element of the panel's last key row, so it covers no
key, never wraps into an empty row by itself, and scrolls into view with that
row when the panel is shorter than its content. One icon-only corner control
switches docking: it never opens or closes the panel and never shows or hides
the on-screen keyboard, and because it belongs to the panel header it scrolls
and clips with that header rather than standing over key rows the header has
scrolled past. A docked keyboard reserves the occluding inset the platform
actually reports, so a floating keyboard that reports no occlusion reserves
nothing; the safety insets (system bars, cutout, waterfall) and the keyboard
inset are each subtracted once, never twice. Only a completed drag, resize, or
docking toggle is saved; a cancelled gesture, a rotation, a keyboard change, and
an ordinary frame save nothing and never normalize a remembered value. Position
and remembered size survive docking. There is no docked-height control, no
automatic collapse, and no new persistence field.

**Fresh predictive context.** Every on-screen Keys key and every accepted paste
ask the input method once for fresh predictive context, immediately after their
own accepted handoff in that same press — no release, round trip, or timer is
waited for, and a refused key or paste asks nothing. Releasing a Ctrl, Alt, or
Shift chip asks the same thing whether or not the hold typed anything and
whether or not another chip stays lit; one action that releases several chips
asks exactly once. The ask is an input invalidation only: it sends no text and
no keystroke, and it is made only while the live, eligible connection still
belongs to this surface and no known composition is still unsent. The
application does not flush or discard unsent composition to force a refresh.
Whether the keyboard then replaces its suggestions stays the platform's and the
input method's decision, and an input-method command already queued to this app
can be dropped by that handling. Ordinary input-method typing, hardware keys,
and lifecycle clearing ask nothing. `More keys` and `Fewer keys` add no ask of
their own, while their existing terminal retirement and any real geometry change
can still restart the input context; that is unchanged here.

**Saved first reply timeout.** The phone client's Settings screen accepts a
positive finite whole number of seconds for the Saved first reply, default 60.
New LIST and SEARCH requests capture the setting when issued, including the
automatic refresh after an exact successful delete. The wait is local only and
is not sent to the owner. The separate 30-second idle bound that begins after a
transfer starts, and other operation deadlines, caps, cancellation, late-result
fencing, and no-automatic-retry behavior, are unchanged. A Saved LIST that
changes from pending to unknown is not proven to be caused or fixed by this
timeout, and no new diagnostics are part of this phase. No pagination scope,
clipboard acceptance, or new permission is implied.

**Debug input messaging.** A saved app-wide `Debug input messaging` setting, off
by default, controls the whole diagnostic status and notice area. Off draws none
of it: no status slot on the non-terminal routes (its reserved height goes back
to the content below it), no terminal notice overlay with its readiness and
placement-warning text, dismiss control, and drag region, and no copy of the raw
status in the Keys panel — and the hidden overlay or hidden copy reserves no
space anywhere, including inside a docked Keys band. On returns the same
messages and the existing per-text dismiss behavior. The preference is stored in
the same strict version-1 settings document, where an absent key means off and
only an explicit `true` is written; a non-boolean value, a null, or an unknown
key still refuses the whole document, and a failed save publishes nothing. It
changes presentation only: input, delivery, clipboard, storage, trust, identity,
and proof behavior are unchanged, and no notice producer is reset, cleared,
filtered, or replayed. Soft-keyboard visibility and the Keys dock layout are
separate concerns from this flag.

**Appearance.** The phone client's Settings screen offers a **Light / Dark**
choice for the app's own surfaces. Light is the default, and it is what the app
paints with until a choice is saved. Selecting an option saves it locally in the
same strict version-1 settings document, where an absent key means light and
only an explicit `"dark"` is written; any other spelling, case, or JSON type
refuses the whole document, and a failed save publishes nothing, so the drawn
selection always shows what is stored rather than what was tapped. The saved
choice survives an app restart and repaints the app's screens, dialogs, sheets,
and controls — the session-card status palette included, which keeps its two
existing variants distinct on either surface, and the diagnostic status band
included, whose notice paints with the selected appearance's own content color
rather than an inherited default. It is presentation only: it grants and revokes
nothing, changes no connection, pairing, session, input, storage, or trust
behavior, opens or retires no terminal, and never recolors host-provided
terminal content — the terminal's received palette and its own foreground and
background defaults are not derived from it. There is deliberately no
follow-system, automatic, or time-based mode and no custom palette, and no
host-side change or new protocol message is involved.

**Status-bar contrast.** The app paints the strip below the status bar itself,
so status-bar icon contrast is asked for explicitly from the saved appearance —
dark icons for the light default, light icons for dark — instead of being
derived from the system night flag, which could draw light icons over a light
strip on a phone in dark mode. The window's own backing follows that same
choice, and the light appearance keeps the background its theme supplied.
Status-bar icon contrast and that backing only: system bar colors, navigation,
edge-to-edge geometry, and the consumed insets are unchanged.

## Focus, display, and status

Host keyboard controls apply only while the corresponding host surface has
focus. In the sidebar, Up/Down moves the selection, Enter opens the selected
session or activates an existing action entry. A single left-click on a
displayed New, Saved, Quit, or Settings action entry invokes that same action:
New still opens its form, Saved its picker, Quit follows its existing
confirmation rules, and Settings opens the grouped settings menu. These sidebar
clicks are handled by the host, not forwarded to a native child; existing
keyboard controls remain available. With the roster focused, a single left click
on content currently displayed in the Main pane — a local session or a
deliberately selected remote viewport alike — returns keyboard focus to that
unchanged Main owner and consumes that first click, including its motion and
release. It does not change the sidebar's visibility or selection, activate a
row, re-select or re-subscribe a remote row, or change any sibling, and no part
of that click reaches a local child or a remote owner. This applies only when
the frame actually written to the screen drew that same current source,
uncovered, at the current geometry, and the click lands on its drawn content
rather than padding; a remote pane that shows only a host status line is not a
target. Focus is all the click grants: subsequent typing and pointer input go to
the same owner under that owner's ordinary rules, so for a remote viewport they
still pass the [native I/O bridge](#native-input-and-copy)'s written-frame and
**Remote input/copy** fences and are not forwarded while that setting is off (see
[Selected native viewport](#selected-native-viewport-interim-display-scope)).
Forms, confirmations, and the narrow sidebar overlay are not native Main click
targets. Once Main already has focus, mouse input keeps its existing native
behavior. A mouse wheel (or the equivalent terminal wheel report) inside the
left session list scrolls that list's own window: later entries come into view
downward and earlier entries upward whenever the roster is longer than the
visible page. The host handles that gesture and never forwards it to a child, so
scrolling the list never scrolls the hosted conversation beside it; it activates
no row, leaves the highlighted entry, keyboard focus, sidebar visibility, and
the active Main owner unchanged, and a list that already fits one page does not
move. Arrow keys keep their existing behavior before and after wheeling,
including moving the highlight to an entry that is off-screen and bringing it
into view. No wheel preference, acceleration, smooth-scrolling mode, or
rows-per-notch setting is added, and hosted-conversation and popup scrolling are
unchanged.

When the roster overflows vertically, a themed Pi-chat-style scrollbar stays
visible at rest; it is hidden when the content fits. Its thumb reflects the
existing viewport. Click its track or drag its thumb to reach earlier or later
entries without activating a session, moving the highlight, changing focus, or
forwarding the gesture into Main or a popup. Content and terminal-size changes
recompute its range and geometry; theme changes update its colors without
restarting sessions.

While a host UI occupies the right-hand pane beside the visible roster, the
roster stays clickable. A single left click on a *different* left row first
closes that right-hand UI through its own cancellation route — the same route
its keyboard cancel uses, so an unsent New or Edit draft keeps its existing
retention, a Saved picker is dismissed, and a Saved-delete confirmation closes
together with its picker rather than leaving a hidden pane — and then performs
the clicked row's ordinary action exactly once. That cancellation confirms,
approves, denies, submits, or deletes nothing. Backend work keeps its existing
cancellation and request-id fences; dismissing a pane does not guarantee that
work already submitted to the host stops. A pending consent review is only
dismissed and its request stays pending, and Quit, stop/remove, peer remove, and
peer revoke confirmations never leave a clickable roster behind. A click on the
row that already holds the left highlight changes nothing at all — the
right-hand UI, its draft, focus, notices, and pending UI ownership are
preserved. The left highlight, not the native Main owner or an edit target,
decides which row counts as the same one, and only the roster actually drawn in
the current written frame authorizes such a click. **Review settings** is the
one exception: there the left-bar **Settings** row is the row that changes
nothing, whatever holds the highlight, and every other actionable row —
including the highlighted one — leaves the editor, first asking to discard an
unsaved draft (see
[Sidebar review-gate settings](settings.md#sidebar-review-gate-settings-disk-only)).
The `d`/`D` or Delete keys
stop/remove precisely the selected, fully displayed row, `q`/`Q` activates
Quit host, and the configured return-to-Main chord (Alt+Right by default)
returns input focus to the existing Main owner without activating the
highlighted row, resizing, or hiding. Its repeats and releases are fenced so a
held key never leaks into the child; a fresh return chord in Main focus is
ordinary native input. Escape hides the sidebar. The configured toggle (Alt+Left
by default) is two-step: it shows and focuses a hidden sidebar; from a visible
Main focus one press only moves host input focus to the sidebar without hiding
it or resizing any child; and a press from sidebar-owned focus hides it back to
Main. A live row stops directly only with positively observed complete idleness
on the conservative ownership channel — zero unsettled owned background tasks
and shells, not merely the displayed activity-intent counts — and fresh
authenticated idle revalidation. Otherwise it requires a separate, fully
displayed confirmation for that frozen row; cancellation or a vanished target
cannot stop a sibling. Removal waits for the exact owned process's exit, never
merely a shutdown acknowledgement. Errored rows follow the same safeguards: an
error badge grants neither exit nor force authority. A no-child error can be
removed only after the backend positively settles its own launch and resource
releases; pending, uncertain, or stale rows stay with a notice. Removing a row
detaches only that host entry and never deletes its workspace, native Pi files,
or saved conversation files. Removing the active owner clears ownership without
auto-activating a sibling; removing an inactive row preserves the existing
owner. Delete remains native input in Main focus unless it is itself the
explicitly configured sidebar-toggle chord. With the roster focused, `n`/`N`
displays no session: the host retires only its own local content and input
participation. The Main pane shows no native session, no keystroke reaches a
child, and every session keeps running in the background. The roster keeps its
rows and their ordering, the host stays up and able to display a session again,
and nothing is stopped, removed, closed, quit, or deleted; the Quit host row
still shuts its children down exactly as before. Input and clipboard routing
follow the actually displayed owner, so while nothing is displayed nothing is
fed to or copied on behalf of a session; for a remote viewport this routing uses
the native I/O bridge only while this viewer's Remote input/copy setting is on,
and otherwise nothing is fed or copied on its behalf. Enter on a row displays
that session again and an already-running child is never restarted; a restart of
an exited row that was still in flight is cancelled instead of displaying itself
over the detached view. `n` is a roster-focus control: inside a form field it
stays ordinary typed text.

In the Local New session form, Enter (or the configured native submit binding)
in a field moves to the next control, and only on **Create session** does it create
the session; the native Editor provides **Path** and **Destination**
completion and its current Pi editing bindings. A New form whose Host line names a
destination keeps the same native editing bindings but no requester filesystem
completion, and its Path or Destination text is forwarded verbatim. The form's
single Host line is one host-owned selection control, reached and left through the
focus order in [Starting and owning sessions](#starting-and-owning-sessions); Up/Left
and Down/Right step through Local and the connected saved destinations while it
holds that focus, and Enter opens the searchable list of them. Every other press
there is consumed instead of editing hidden
field text, and a bracketed paste is consumed too. A single left
press on the Host value the render actually drew opens that list; a
press elsewhere on that same drawn row only focuses the control, and any other
row, geometry, or option list refuses. Changing the Host keeps the entered
workspace path, and a chosen destination that later disconnects stays named but cannot be
submitted. A successful Local
submission activates the created child as the active Main input owner, while a
successful remote submission only selects the viewport of the returned owner run
and row, and never makes it a local input owner; input to it follows the
[native I/O bridge](#native-input-and-copy). The submission key's repeat/release
is fenced in both cases so it is never replayed as native input. In a Local
field with a completion menu open, the first Escape/cancel action dismisses
that native menu and keeps the form; the next fresh Escape cancels only New and
returns to the visible roster without hiding the sidebar. New and Edit
cancellation are both local to their own form: the active Main owner, native
process, native input draft, persisted name, selection, and geometry are
preserved, the entered **Path** draft is still offered by a later form, which
starts on Local again whichever Host was chosen,
and the held Escape's repeat/release neither hides the roster nor reaches the
child as native input. A form can also be abandoned while a launch/rename result
is pending; that changes UI ownership only and does not stop or roll back the
backend operation, and its late result still cannot take over a later-opened or
dismissed pane. The Pi Edit form is available with `e` while a Pi row with observed
native metadata is highlighted. It shows the current native name for reference
and starts with a separate empty **New name** field; the existing name is never
prefilled or treated as an editable draft. Submitting sends a persisted rename
request fenced by the host row id and the exact observed native session
id/epoch. A stale or unavailable tuple is rejected, and a failed rename leaves
the session name unconfirmed. Escape in the Edit form cancels only that form in
the same local way and returns to the visible roster; a held Escape repeat does
not bubble into the roster hide, but a fresh roster Escape still hides. Editing
never activates the row, routes input to it, pauses or stops its child, or
changes the active input owner.

The same `e` interaction is available on an authorized remote Pi row when
its owner supports remote renaming and its current native identity is observed.
It shows the owner's current name for reference and uses the same separate **New
name** field and submit/cancel keys. The request names that exact destination,
owner run, row, and native session id/epoch. Only the owning host invokes and
verifies its normal native name operation; the sidebar and other current roster
observers receive the result through authoritative metadata, never a
viewer-local alias or optimistic name update. Unsupported, stale, disconnected,
revoked, or replaced targets cannot fall back to a local row. An unconfirmed
result stays uncertain and is never automatically replayed; verify the owner's
current name before deliberately trying again. Cancelling the form before
submission changes no name. Abandoning a submitted form does not roll back owner
work, and its late reply cannot take over another form or change selection or
focus. Renaming does not recreate, resume, restart, or move the session or
change its workspace, conversation identity, or active work.

On a Claude or Codex row, `E` instead follows the
[provider-specific naming rules](native-sidebar-agents.md#what-shipped).

Both forms show the effective native keybindings; the external-editor action
temporarily hands the real terminal to the shared native Pi agent directory's
`settings.json` `externalEditor` command when it is a nonempty string, otherwise
to `VISUAL`, then `EDITOR`, then Pi's native platform fallback (`nano` on POSIX,
`notepad` on Windows). An absent global settings file uses those fallbacks;
malformed, unsafe, or unavailable settings fail before the editor child starts
rather than silently guessing. Workspace/project `.pi/settings.json` overrides
are deliberately not loaded, so this adds no project-code or trust grant. The
command is parsed as literal arguments and run as a directly owned, shell-free
child; Windows `.cmd`/batch and command-shell shims are unsupported. This
editor-command path adds no Windows privacy guarantee: Windows
temporary-file privacy follows Node and the operating system's default ACLs,
without a custom-ACL or same-user sandbox guarantee. The editor uses a bounded
temporary file; unsafe, oversized, or failed results are not applied. Use the
on-screen cues for form actions and quit confirmation. When a native Pi frame
has focus, input is sent only to the explicitly activated, live child; it is
never broadcast to hidden or sibling sessions. A remotely displayed viewport is
not such a child: native-pane input there is never reassigned to a local child,
and it reaches the remote owner only through the
[native I/O bridge](#native-input-and-copy) while this viewer's Remote
input/copy setting is on (see
[Selected native viewport](#selected-native-viewport-interim-display-scope)).
Native Escape, `q`/`Q`, and Ctrl+C remain Pi's keys whenever the native frame
has focus. They cannot be configured as the sidebar toggle; conflicting Escape
aliases are rejected too. Only the admitted configured toggle chord is reserved
there, including its repeat and release events. The default `alt+left` therefore
intentionally takes precedence over Pi's native word-left chord; use the
Host shortcuts editor or the legacy `--sidebar-key f8` override (or another
supported key) if you need to keep that native chord.

### Sidebar status and activity

The sidebar is a bounded top-level summary: the observed native conversation
name, busy/idle/unknown state, pending-input presence only when observed, and at
most a couple of generic activity lines, with reporter-backed numeric background
activity-task/shell counts when available. Those displayed numbers are
**activity intent**: admitted or currently running logical work (including
accepted continuations that are queued or active, capturing, running, reviewing,
waiting to land, landing, and in-flight force-merge operations) and
starting/running background shells. Continuation validation alone does not
count; a rejected continuation leaves stopped work at zero. They are released as
soon as work is observed stopped, independent of background ownership, so a task
or shell that has stopped but still owns unsettled cleanup or recovery artifacts
reads zero (or unknown when the stop itself is unproven). The separate
conservative **ownership** state still gates an idle-only stop or removal; it is
deliberately not displayed. Missing, invalid, or pre-intent observations stay
unknown, never inferred zero and never silently substituted with an ownership
count.

A native **Claude Code** or **Codex CLI** row keeps every one of those rules. The
host owns its process, so lifecycle and exit are real, and where that row's own
provider-side observer is armed some further fields become observed too: the
agent's running/rest state, the current or last tool type, an observed pending
**question request**, and that provider harness's own
live task and shell counts — on a Claude Code row the set of work that process is
known to be running, moved by each start and end and corrected by each complete list
Claude sends (so an agent that waits for its own work still reads `1`, not `0`); on a
Codex row the provider's own census of that row's backend, once the row's own root is
positively bound. A count is withdrawn only by a loss that may have hidden work, one
count at a time when the loss concerns just one, and never because an ordinary start
or end moved an exact number. Two answers are
possible and they are never conflated: an observed value (a `0` only when the
provider positively reported an empty set) or `unknown` for a value that
was never observed, failed, or was withdrawn after a gap — never a zero
and never rest. If an
observer is armed but never receives data, its fields stay `unknown`. The
host never scrapes the terminal to guess a provider's state and never infers idle
from a missing PID, a quiet period, or an output gap, so a native row never shows a
fabricated idle, zero, or pending state. None of it touches the conservative
**ownership** pair: a provider's own harness numbers never enter it, and no provider
reading and no displayed rest ever authorize an idle-only stop or removal
([Native status observation](native-sidebar-agents.md#native-status-observation),
[What the host owns, and what it never infers](native-sidebar-agents.md#what-the-host-owns-and-what-it-never-infers)).

Loaded sessions establish activity from fresh, complete observations of their
exact owning sources at startup/restore and safe event-driven resynchronization
points. A freshly loaded saved conversation initializes a new owning runtime; it
is never attached to the former process. When that initialization admits or
resumes no work, the first successful loaded/Ready presentation reports known
idle agent status and zero background-task and background-shell activity — at
that first Ready, not eventually. Counts, busy state, and unknown or incomplete
telemetry recorded by the same conversation's former runtime are historical
records only: they are never replayed as the new runtime's activity and never
substitute for current observations. Work that initialization actually starts or
resumes is counted from its own current lifecycle observations. Loading a
conversation still does not attach to or adopt a live process, and this adds no
attachment support.

Stale or unknown current activity recovers independently through a canonical
live-source census. The host discards the affected stale ephemeral telemetry
understanding and asks the actual owning client for its complete authoritative
current state from that client's own live sources, rather than re-reading a
cached aggregate or waiting for an unrelated prompt, task, or event. A healthy
owning client therefore re-establishes the actual idle/zero or running/nonzero
value, and repeated later unknown episodes recover the same way without a new
prompt, task, manual refresh, or client restart. That census is separate from
historical cleanup and recovery uncertainty: a current zero does not resolve an
old owner's retained cleanup ownership, and older uncertainty cannot poison a
current live zero. An explicit source refresh re-observes every source even when
some are already cached known. Recovery remains event-driven over one bounded
authenticated host-to-client request per attempt, fenced to the current
session/generation/request/sequence, with no periodic polling or global polling
loop. A stalled source-read lease expires without stopping work; a late reply
cannot replace newer valid observations or prevent a subsequent fresh read.
Genuinely unreachable, incomplete, stale, or unavailable live evidence stays
unknown: it is never coerced to zero, no lost owner's retained records are
erased, and no client restart or cache purge produces a status. This does not
claim to reconstruct arbitrary destroyed source state.

A Ready label is not proof of idleness: unavailable or incomplete source
observations remain unknown, and stale source/session observations cannot
replace a current incarnation's state. This refresh reconstructs ephemeral
activity only; it does not clear cleanup ownership, delete recovery records,
resume work, or weaken stop/remove safeguards.

Separately from that live-source census, after a same-process extension reload
each existing authenticated `session_start` may make one bounded read-only pass
over its snapshot of eligible retired execution controllers whose exact
association inventories were sealed by completed detaches. Each eligible exact
owner is read at most once in that pass; an in-flight read is not duplicated,
and a retired source already proven complete and empty is skipped. Failed or
fresh incomplete/unavailable reads leave the affected channel unknown and may be
retried on a later explicit `session_start`. A stale/discarded read leaves the
exact incarnation's existing channels and tokens unchanged and may be retried on
that later event; a source-list change discards that pass's snapshot and results
without restarting it. Recovery is event-driven only, with no periodic polling
or transport heartbeat trigger. Later admissions or relevant local-state
mutations invalidate the corresponding proof. A retired incarnation's intent
census covers work actually admitted or resumed there, independently of its
historical cleanup inventory. Historical-only references may keep ownership
unknown but cannot poison its proven current zero. Only validated,
identity-matched evidence resolves retained local work; known stopped work may
clear activity intent while its recovery/cleanup token remains owned. The pass
runs before ordinary association restoration and does not restore/adopt tasks,
write state, send task/user notifications, or start/resume work. A missing,
corrupt, unmatched, ambiguous, stale, or unavailable reference; uncertain
operation/liveness; lost runtime/force-merge owner; or post-detach mutation
leaves that channel unknown, with prior positive tokens retained. Replacement
controller emptiness is not evidence about a retired owner, and legacy registry
entries without a retained census callback remain unknown. This intentionally
conservative recovery repairs only cases the old owner can prove; it does not
establish the historical onset or cause of any earlier unknown status. Pi names
may use Pi's first-user-message fallback when there is no stored title.
The sidebar does not monitor or coordinate reviewers, workers, or their
children, and does not display tool arguments, question text, transcripts, or
secrets. Status stays unknown until it is observed; an unavailable reporter,
disconnect, error, or process exit does not turn unknown into Idle. Exited rows
retain their last terminal frame until explicitly removed. There is no heartbeat
timeout that declares a quiet session dead, so a valid idle state may remain for
hours.

In the terminal sidebar and on Android, a session card uses `Pi`, `Claude`, or
`Codex` as its title until the conversation has a title. Pi cards display `Pi`
for the exact caption `(no messages)`, even if entered as a literal title.
They also show `Pi` for `(session name unavailable)` while starting or alive;
failed and exited cards keep that diagnostic. This doesn't rename the session
or change the terminal header.

During startup the status line shows the harness and `starting`, for example
`Pi starting | input unknown`. Input, counts, and activity still reflect what
the session reports.

An active foreground shows `running` even when background work is in progress.
If the foreground would otherwise be idle, a positive task or shell count shows
**`bg work`** in bold blue. It stays blue while either count is positive and
returns to `idle` when both reach zero. The activity line can still say `Ready`
during background work. These labels don't determine whether a session can be
stopped or removed without confirmation.

A live card's status line starts with the name of the harness the row runs: `Pi`,
`Codex`, or `Claude`, as in `Claude running | input none`. The name comes from the row's
own typed backend, never from its title, model, or activity, and is drawn unbolded in one
of Pi's own built-in colours: accent violet for Pi, the cyan variable colour for Codex,
and the orange string colour for Claude. The name adds no row and no width: in a pane too
narrow for the whole line, a `Claude` row draws its separator as `| ` to take back
the one cell its name is longer than `agent`.

Agent states have distinct theme colors, and pending input is emphasized independently:
`Pi running | input pending` keeps both distinctions visible. The state colors are Pi's own
built-in foregrounds for the chosen appearance (Pi's success green for a running agent,
Pi's muted grey for a positively idle one and for an empty `none` input value, Pi's
warning colour and bold for waiting and pending input, Pi's dim colour for unknown or
exited), and the `input` label word, the separator, and a remote row's generic `agent`
label stay in the pane's normal text colour. The state words and the observed/unknown
classification remain unchanged; color never substitutes for status text. The two background
activity numbers are coloured
independently by how much work each reports (0 muted, 1-2 success, 3-6 warning, 7 or
more error red, uncapped), while their labels and the separator stay ordinary text
and any `unknown` value takes the same dim colour an unknown agent status uses;
the error-family red is activity intensity only and never means the session
failed.

The actual active Main conversation keeps its own title colour while its card is
visible, even when keyboard focus moves to the sidebar and Up/Down moves the
navigation highlight to another item. The two marks identify different things:
navigation does not activate a session or change Main's owner. While the
navigation highlight sits on the active card itself, that row shows the
navigation highlight, and the owner's own title color returns as soon as the
highlight moves to another card or Main's focus is active. This applies to local
and remote owners; with no active owner, no row receives a false active-title
mark.

The local status channel uses a private Unix socket and per-instance
authorization identity bound to the owned child. A pre-main Node preload
consumes the one-shot bootstrap synchronously before original user `--require`
hooks and Pi's main; it restores the original `NODE_OPTIONS` exactly before
those loaders and their descendants run. This is process coordination, not a
sandbox: trusted original Node loaders and Pi extensions are not restricted, and
the host does not protect against malicious code running with your account's
authority.

### Reordering sidebar session cards

Session cards are ordered independently of who owns them (#477). A local card, a
card from one paired destination, and a card from another may sit in any order
you choose: ownership is carried by each card's identity, actions, and displayed
owner line, and is never implied by its position. Reordering is presentation
only. Every card keeps its own identity, its Enter and drawn-click actions, its
input and copy routing, its running work, its selection, and its lifecycle
exactly as described above and under
[Network sidebar](#network-sidebar-hosting-pairing-and-remote-metadata). The
owning host keeps its own children and its own roster order: this viewer's order
is local to this viewer, never reaches an owner, and never reorders another
host's sidebar. Roster order stays the separate presentation metadata described
under
[One owning host, one session manager](#one-owning-host-one-session-manager); it
is never a second authoritative process or status store, and it never moves a
process, conversation, or saved state between hosts.

Only session cards reorder, including exited rows and the bounded error and
identity-unavailable placeholder rows that already hold a remembered position.
The action entries (Saved conversations, New session, Settings, Quit host) and
the roster's [Terminal diagnostics](#terminal-parser-diagnostics) entry keep
their existing relative order after the session cards, and no session card can
be moved among them.

**Mouse reorder.** Press and hold the left button on a displayed session card
and drag. The roster shows a visible insertion marker, and that marker sits
before or after a given card according to where the pointer is, not merely which
card the pointer last hovered. Releasing inside the session-list area commits
the move at the marker; releasing anywhere outside it cancels the move and the
previous order stands. Blank space below the final session card is an
end-of-list drop zone: it shows an end marker and a release there appends the
moved card before the action entries. Action and diagnostics rows themselves are
never drop targets. Dragging toward an edge scrolls a list that overflows, so a
card can reach a position that is not currently on screen. A drag activates
nothing: neither the dragged card nor the card under the pointer runs its
ordinary Enter action, and no press, release, or motion is forwarded to a native
child. A plain click still activates: a press and a release on the same drawn
card with no drag between them run that card's existing Enter action once, while
a press and a release on different cards activate nothing. Action-entry clicks
and native Main pane clicks keep their existing behavior and guards.

**Keyboard reorder.** With the roster focused, `M` or `m` on the highlighted
session card enters move mode for that card. Up/Down moves it one position at a
time through the session cards and never wraps past the first or the last one;
the roster marks the card as moving and shows a key hint. Enter commits the move
in place without activating the card, so the active Main owner and input routing
do not change; Escape abandons the move and restores the position the card held
before it started. Outside move mode, Up/Down selection, Enter, `d`/Delete,
`q`/Q, the return-to-Main chord, and every other roster control behave exactly
as before. `M` is a roster-focus control: inside a form field it stays ordinary
typed text.

**An unfinished move is a local draft.** A roster-membership change — a card appearing or
being removed, a destination connecting or losing its rows — or a change of the owner
service run cancels an in-progress move instead of committing it; live updates keep
flowing and the roster keeps its last committed order. Ordinary status, name, activity,
count, and error-text changes do not cancel it. A committed move changes order only: it
does not activate a row, move input focus or Main ownership, stop or restart a child,
release a selected remote viewport, touch a form draft, or change what any owner
publishes.

**Order persists per viewer across hosts.** The committed order is remembered
for this viewer, including an order that mixes local cards with cards from
several paired destinations, and is restored when this host starts again. A
session this viewer observes for the first time is placed after the ordered
cards and before the action entries, in first-observed order.

A remote card keeps its position while its owner is absent, through a reconnect,
and through a restart of either host. This applies to direct and relayed cards.
Absence adds no placeholder card and changes no existing stale-display rule: rows
of a lost or unavailable owner still mean *not current*, never idle and never zero.

A position is removed from the saved roster once its session is known to be gone:

- The owner removes the session while this viewer is connected. The position is
  removed at once.
- The session is missing after a reconnect or a restart. The position is removed
  when the owner has stayed connected for 15 minutes without listing it. A host
  that just started lists its sessions one by one as it restores them, so an
  early roster does not show that a session is gone.
- Its destination is no longer saved here. This also clears positions that earlier
  versions kept for relayed hosts, which got a new identity on every connection.
- Its owner has not listed the session for 30 days. The roster records the day each
  remote card was last seen. A card that is still in the list does not expire. After
  startup, sleep, or a change of date, this host first waits 15 minutes for its
  paired hosts to reconnect.

These are minimum times. This host checks them when a peer or a session changes, not
on a timer, so an idle viewer can keep a position longer.

The remaining cards always keep their order. A session that returns after its
position was removed is placed like a new one. So are the cards of a relayed host
that you later save as a destination of its own, and possibly a session resumed on an
owner that runs a much older version.

**Restart-safe placement and older owners.** Restoring a mixed order after a
restart needs an identity that outlives one owner service run. The durable
per-row slot identity the owner host already uses to remember its own roster
positions is published to a paired viewer as additional read-only roster
metadata, offered as an optional capability alongside the existing roster
projection (see
[Remote roster metadata foundation (metadata only)](#remote-roster-metadata-foundation-metadata-only)).
That metadata is placement information only: a viewer never writes it, and it is
not a new permission kind. Every session operation still names its target by the
current owner run and the row observed there, and a remembered slot authorizes
nothing against a later run or a different row. An owner that does not offer the
metadata stays fully reorderable: its cards are ordered by their host-qualified
runtime row identity, so a new owner run or a new row identity appears as a new
card appended in first-observed order instead of being matched back to an old
position. The host does not infer identity from a displayed host label, a
workspace path, or a native conversation id.

**Storage compatibility.** `roster.json` version 2 stores one ordered sequence
of local remembered records and remote placement identities, not a second roster
or a copied remote status store. A valid local-only version-1 document is read
in its existing order and normalized to version 2 for the next successful
publication. Older hosts cannot read version 2; they report the unsupported
roster and leave it untouched rather than restore a partial list. A refused save
is reported and leaves the previous published document intact; it does not
establish that the current order will restore after a restart.

**Size limits.** The saved roster holds up to 64 local sessions and 1 MiB of
data. Remote positions use no local slot but share the 1 MiB. Only bounded
private Claude titles have a separate byte allowance. Hosts from before the limit
was raised accept 64 KiB: they report a larger roster and leave it untouched.

When the roster does not fit, this host saves as much as it can. It leaves out
inactive entries first: remote cards that are absent, `[stale]`, or ended, then
local sessions that have ended or could not be restored. Active entries are left
out only if that is not enough, remote positions before running local sessions.
Within each group, cards lower in the list go first. Remote positions never make
room for a local session over the limit of 64. Nothing is removed from the list or
stopped, but an entry left out is not restored after a restart.

The host announces a full roster in three ways:

- The header shows `! Session roster full: N not saved` until everything fits
  again, even while the sidebar is hidden. A notice about input to a remote session
  can briefly take its place.
- The sidebar shows how many active and inactive entries were left out.
- The terminal bell rings, unless **Incoming bell** is off.

The bell and sidebar notice repeat whenever more entries are left out. Remove
sessions you no longer need to make room.

**What stays unchanged.** Existing selection, active-owner, and expansion
persistence keep their current rules, and there is no order-reset control, no
sort, group, or pin feature, no way to move a session between hosts, no new
session-card type, and no change to an owner's authority over its own roster.
The left list's own mouse-wheel scrolling and remote session name editing keep
working on a reordered list exactly as described under
[Focus, display, and status](#focus-display-and-status): one wheel notch reveals
entries of the order the list now draws without moving the highlight or
activating a card, and a name edit still names the exact owner row, owner run,
and native identity its editor opened on after that card moves. Conversation
wheel/trackpad scrolling (#332) remains separate work, and this is not a sidebar
redesign. The platform and physical-input limitations above are unchanged: this
interaction adds no Windows, native-mobile, or browser input certification.

## Terminal and input limits

Text and SGR styling remain reconstructed from each child's virtual terminal;
raw child escape streams are never forwarded. A separate, bounded graphics path
handles native Pi's Kitty PNG image commands for a directly attached Ghostty
Main pane. This is a display feature only: native image input, model processing,
and ordinary standalone launchers are unchanged.

The sidebar never forwards the POSIX suspend control (Ctrl+Z) to a hosted
session. The host refuses the keystroke in every spelling a terminal can report
for it — the legacy control byte, Kitty CSI-u presses, held repeats and
releases, and `modifyOtherKeys` forms, including the Ctrl+Shift and Ctrl+Alt
spellings whose legacy re-encoding would carry the raw byte, and any primary key
the terminal reports over a `z` base-layout key — before that input reaches the
child's terminal, so it cannot stop or background the managed application and
leave an unusable shell in its place. The refusal follows the same key identity
the hosted application's own bindings match, so a remapped layout's Ctrl+A or
Ctrl+K over that same physical position stays ordinary input. A raw suspend byte
inside an already-joined text burst is dropped while the rest of that burst
keeps its ordinary path. Bracketed-paste bodies stay byte-for-byte opaque: paste
content is never rewritten. Unrelated control keys, focus and owner routing, and
session lifecycle and shutdown are unchanged, and a terminal outside the sidebar
keeps its own job-control behavior.

### Clicking editable text places the caret

Every extension-owned text field places the insertion caret where you click
inside its drawn text, and the next typed or pasted edit lands there. In the New
session form's **Path** field, for example, typing `/srv/example` and then
clicking between `/srv/` and `example` puts the caret at that boundary, so
typing `X` leaves `/srv/Xexample` instead of editing at the previous caret
position.

The audited surface is every field the extension owns, not only the field where
this was reported:

- The New session form's **Path** and **Destination** fields — the native path editor with
  completion for a **Local** destination, and the plain bounded text for a
  connected owner — and the **New name** field that renames a native row
  locally, on a remote owner, or for a remote-native row.
- The two **Host shortcut** fields in **Settings → Host shortcuts**; the entry
  the pane is not editing stays the display-only row it already was.
- The **Network** pane's **Listen address** and **Listen port** fields and the
  editable rows of the **Add destination** and **Edit address** field menus.
- The **Saved** picker's search bar.
- **Settings → Review settings**: each settings text value it edits and the
  search field of its tool-deny pickers (see
  [Sidebar review-gate settings](settings.md#sidebar-review-gate-settings-disk-only)).
  A click on editable text moves only the caret; the menu's own rows use the
  [Review settings list controls](settings.md#sidebar-review-gate-settings-disk-only).
- The fields hosted inside Pi: every `/review-settings` text field, the staged
  subtask form (title, instructions, acceptance criteria, relevant context,
  target workspace), the no-argument steering instruction, the private reviewer
  answer editor, the `AskUserQuestion` free-text answer box, and the search
  fields of the two scoped tool-deny pickers (see
  [Settings menu](settings.md) and
  [User questions and notices](user-questions.md)).

None of these fields gained a private text buffer or a mirrored caret. They
already edit through Pi's own editor or input component, and a click is handed to
that same component's own caret handling, so wide characters, grapheme
boundaries, wrapped and scrolled text, and the caret's display semantics remain
Pi's. A click on a field's editable text moves the caret only: it changes no
text, validates nothing, and submits or confirms nothing. Typing, keyboard
navigation and keybindings, paste, path completion, and each field's length and
safety checks are unchanged, and the keyboard paths keep their existing guards.

Completion lists are the one difference between the two field families. In a
field hosted inside Pi, a visible completion list belongs to Pi's own editor, so
clicking one of its suggestions applies it the way accepting the selected item
from the keyboard does: the field's text changes and the list closes, but the
field is not submitted, no chat message is sent, and no question is answered. A
sidebar field takes clicks only on its editable text rows, so a click on a
visible completion row never applies a suggestion; choose suggestions there with
the keyboard.

Pointer ownership is unchanged too. A sidebar click is honored only against the
frame the host actually wrote, with its existing pane, geometry, and ownership
checks, and a sidebar-target click is never forwarded to a child session. Only a
field's drawn text is a caret target: a click elsewhere keeps whatever it does
today — focusing a label, activating a drawn row, or nothing. The fields hosted
inside Pi receive pointer input only in Pi's fullscreen mode; in ordinary mode
the terminal keeps mouse ownership over its own scrollback and selection, so the
keyboard remains the way in there, exactly as before. Android's separate native
UI and the provider-owned Pi, Claude Code, and Codex controls are outside this
behavior.

### Per-session content geometry

Each session's content area is sized for the surfaces that actually display it.
Every host surface that can display a session registers as a viewer of one
session and reports its own content size, and a session's canonical size is the
independent minimum of those widths and the independent minimum of those heights
across the surfaces displaying it: a 100x40 surface and an 80x50 surface showing
the same session give that session 80 columns and 40 rows. Only sessions whose
viewer set actually changed are recomputed, and only that session's own child is
resized, so a sibling nobody is viewing keeps its size. A surface that displays
no session, or one with no content size yet, contributes no dimensions. When the
last surface stops displaying a session, that session keeps its last canonical
size instead of resetting, and a later viewer can change it again. A session
nobody has ever viewed keeps the existing initial-sizing rule and is created at
the host's current pane size.

These viewer facts live once on the host's single session manager, and the host
reads them back instead of keeping a second copy. Retiring a surface — closing a
pane, displaying no session, or a row whose child exited or was removed — ends
its participation immediately, and a completion carrying an older viewer state
is refused instead of resurrecting a detached view, retargeting a finished row,
or overwriting a later selection.

Because a child's size can change while a frame is in flight, native input is
translated only against what was actually committed to the screen: the content
rectangle the session's frame drew, together with the canonical size and
revision that frame was drawn from. A resize still queued behind a blocked
writer authorizes nothing — neither the padding it will expose nor the size
nobody has drawn yet. The same written snapshot governs native clipboard copies,
so a copy is transported only for content the user actually saw. When the
manager reports no usable canonical size for the displayed session, a positional
packet is dropped: a missing or malformed size is never taken as permission to
treat padded pane cells as the child's. Keyboard and paste input claim no cell
of the content area and keep their ordinary path.

A session smaller than its pane is drawn at the pane's top-left corner and
padded. That padding is host space: a click there is neither forwarded to the
child nor treated as a focus gesture. A fully drawn padded session keeps what a
drawn session has — native clipboard copying, click-to-focus on its own content,
and its images, whose layer is bounded by the drawn content rectangle rather
than by the containing pane, with the ordinary text fallback where the terminal
cannot render them.

This is display sizing on the host's single session manager. The one selected
remote viewport described above registers as one more independent viewer of that
same manager, so its pane size participates in the ordinary per-session minima
for the selected row only; sessions nobody has selected are not watched,
resized, or given a viewer. It adds no control channel, permission, stored
state, or second manager, and no session becomes exclusive to one surface:
registering or closing a viewer never grants, leases, or revokes input or output
participation.

### Clipboard copying over SSH

Native Pi already sends SSH clipboard copies to the connecting terminal with OSC 52.
The sidebar previously discarded that request while still displaying Pi's
ordinary **Copied!** flash; a successful clipboard helper on the remote machine
did not mean the connecting client's clipboard changed.

The host captures that request on the row that emitted it. Pi's Main and visible
question/notice selections, copy-on-select, configured copy shortcut, and
clipboard helper remain native. Nothing patches Pi, changes its settings, or
adds a second selection engine. Every hosted Pi child is started
with Pi's own static `PI_CLIPBOARD_OSC52=1` capture setting, so Pi emits its
standard OSC 52 request, and that row's own terminal surface captures it through
the same closed OSC 52 parser used for hosted Claude and Codex rows — described
once, for every hosted row, under **Hosted provider text copy** in the next
section, which states the parse rules, payload bounds, and refusals. Raw OSC 52
from any row is never passed through to the outer terminal, and every surface
that did not opt into that per-row capture keeps raw OSC 52 denied.

What the host trusts is the owned PTY, not a proven producer: a request that
appeared inside the PTY this host owns and opened for that child is accepted
alike whether Pi's own selection path, a tool it ran, or a program it started
wrote it. The recipient is decided host-side from the last input surface on that
exact row — the owner's own local Main input, or one paired viewer's admitted
input. An owner-routed copy additionally requires the current row, a live child,
and the live, actually displayed Main input owner, so a stale, hidden, covered,
sibling, or shutting-down owner cannot write the client clipboard. A
viewer-routed copy goes only to that viewer's own copy sink, never to another
viewer and never to the owner. A row nobody has typed into copies nowhere.
Ordinary local helper-only copying is unchanged. This is not a sandbox against
trusted executable extensions running with the user's operating-system
authority. Clipboard payloads are transient transport, not encrypted storage or
a sync service.

Copy feedback stays native: Pi's own **Copied!** flash is the only per-copy
status, and the host adds no header notice, dialog, or setting for a copy.
Ordinary safety refusals (stale, sibling, hidden, unfocused, covered, form,
changed-geometry, or shutting-down owners, and a row with no prior input) stay
quiet. Only an actual routing failure for the current, displayed Main owner is
recorded, through the
existing [terminal diagnostics](#terminal-parser-diagnostics) warning and
private log: a failed write of the host's OSC 52 request to the outer terminal.
That record carries only the `host-clipboard` category and the fixed message
identifier `clipboard-terminal-write-failed`, with no stack or invented cause.
No clipboard text or encoding, source stack, exception message, environment
value, or path is recorded, and malformed, raw, or over-bound controls never
produce a record.

A successful copy records nothing. It means only that bytes were submitted, not
that Ghostty or another terminal acknowledged an OS clipboard write; only a
paste on the client verifies delivery. Existing terminal permissions,
multiplexers, and size limits still apply (the capture accepts at most 100,000
encoded OSC 52 characters, the bound stated under **Hosted provider text
copy**). No
terminal/SSH configuration or multiplexer passthrough is forced. A terminal or
multiplexer that disables/does not implement clipboard writes may discard the
request. There is no clipboard read, paste, synchronization, image transfer, or
remote-host backend here, and this copy path adds no Pi version requirement
beyond the launcher and session-SDK floors. The local routing follows the
actually displayed owner: while a remote viewport is displayed, this host has
no displayed local owner to copy for. A viewer-routed copy goes only to the
viewer whose accepted input was last on that row when the host captured the
copy, and only if that viewer remains eligible and its Remote input/copy setting
is on.

#### Native input and copy

The content lane carries native keyboard, canonical mouse, whole text paste, and
text-copy results between one remote viewer and the exact native child that
viewer displays. In normal production Main this bridge is **on by default**: the
host writes raw bytes to the PTY of every child it owns — the owner's own
keystrokes, its own terminal-protocol replies, and admitted paired-viewer input
alike — and Main always supplies its native I/O callbacks to the one coordinator.
That bridge support is fixed for the host's lifetime. There is no CLI,
environment, or configuration flag, and no standalone or live-child retrofit.

Two separate, remembered **Network** menu settings sit on top of that bridge:

- **Remote input/copy** is a VIEWER-side setting for this sidebar's own
  displayed remote pane (on by default). Turning it off stops only THIS viewer
  from forwarding keyboard, mouse, paste, and copy for the remote pane it
  displays: input there gets one brief fixed notice and nothing is sent, and a
  completed copy is not written to this terminal's clipboard while it is off. It
  does not disconnect, revoke, reconnect, change Hosting or Auto, stop children,
  cancel owner work that was already accepted, re-negotiate the content lane, or
  touch the owner's own local input and copying, other viewers,
  or the sidebar's New, Close, and Saved host actions. Every protected write and
  every completed copy re-reads the current setting. An actual change starts a
  new setting generation, so an input admitted before it cannot complete, and
  turning it back on needs a fresh, actually written, uncovered, Main-focused
  frame for the current source and modes even when the pixels did not change. An
  explicit Off is remembered across restarts; a new installation, or a valid
  settings document written before this setting existed, is on.
- **Allow remote history deletion** is an OWNER-side policy for this host (on by
  default): whether this host exposes remote saved-history deletion to its
  paired viewers. It is not a viewer-side delete toggle, it does not gate
  this host's own local Saved deletion, and it changes no viewer's input, grant,
  Hosting, Auto, or connection. An explicit Off is remembered across restarts.
  The owner reads the live value at every remote delete decision, as described
  under
  [Saved conversations on a connected owner](#saved-conversations-on-a-connected-owner).

Both settings are saved like the other Network settings: written before they
take effect, with no identity, key, or listener created, and an unsaved change
reports the existing "could not be saved" notice instead of taking effect.
Unavailable, unsafe, or malformed settings are never treated as the default-on
values: remote input/copy is then off and the history-deletion policy reports
off.

Negotiation is explicit: `native-input-copy-v1` is offered only when Main
supplied the callbacks, and knowing or acknowledging the identifier grants no
authority. The separate optional `native-input-startup-v1` capability depends on
it and is never negotiated without it (see **Startup input** below). The separate
optional `native-input-cli-v1` capability depends on it the same way and covers
rows the owner hosts as a native CLI child (see **Hosted provider input**
below). The owner
side binds one viewer to one existing content subscription and states a
host-written source; the viewer side only describes and submits against that
exact source. Admission is decided entirely on the owner: before one byte
reaches a child the host re-proves its own current facts for that row, then
writes the caller's bytes to that row's PTY unchanged. Terminal-protocol replies
the host generates itself (device attributes, cursor-position reports, and Kitty
keyboard queries) are ordinary host writes on the same PTY and are never
recorded as input, so a reply cannot authorize a copy.

**Input authority.** Every protected write is measured against the frame the
writer actually committed: one uncovered, Main-focused remote viewer frame, with
the exact host-written source (owner run and row, native session id and epoch,
viewer revision, canonical geometry and revision, and source commitment) and
observed input modes, or the explicitly fenced startup source described below.
The owner independently compares those expected facts with its current source
and binds the commitment to its current private registration identity and
generation; those private registration facts are not exported. Current
TLS-proved peer key, remembered pin, directional receiving grant, endpoint,
subscription, selection, and this viewer's current Remote input/copy setting are
also required. The same dynamic proof runs before every protected write and is
re-checked after the caller's callback returns, so reentrant code cannot leave a
write admitted, including code that turns the setting off and on again. The
source token is a descriptive commitment, not a grant; no registry, second
manager, permission kind, or controller lease is added. The owner's own Main
pane need not display or focus the controlled row.

With semantic source and modes unchanged, ordinary terminal output, a new
snapshot object, or a new publish sequence does not stall input. A semantic
native-source or mode-only change requires a real writer boundary even when the
visible bytes are identical. Keyboard packets, canonical content-coordinate SGR
mouse reports, and whole text pastes are the only input kinds; images and files
are not expressible. A paste is validated whole as decoded UTF-8 at up to
exactly 1,048,576 bytes before one PTY handoff, never truncated; bracketed-paste
markers are added only when the child's current native mode asks for them. The
owner re-checks, immediately before that handoff, that the addressed row is
still current, its child process is live, the canonical geometry and revision
still match, and the submission's scope token still verifies against the row's
CURRENT Pi conversation tuple — or, while the startup phase is open, against the
separate startup token domain. A conversation change therefore drops a pending
submission at that check instead of delivering stale input. Mouse bytes,
including high-bit bytes, are handed over exactly. There is no raw fallback and
no downgrade of viewer input to local input: an admitted submission reaches that
exact child's PTY as the same bytes the owner's own keystrokes produce. Atomic
admission is a protocol boundary, not an operating-system delivery guarantee.

**Native chat editing.** Local and remote panes preserve Pi's native editor
keybindings: with the defaults, Ctrl+J and Shift+Enter insert a draft newline
without submitting, and ordinary Enter submits. Legacy LF input retains Ctrl+J
identity instead of being converted to Enter; source Kitty-protocol newline
aliases retain their native Shift+Enter meaning. The child editor still decides
the action from its configured bindings; the sidebar adds no keyboard mode or
binding override.

For manual acceptance on Windows, use an isolated profile and synthetic draft.
Compare standalone Pi, a local sidebar pane, and a selected remote pane
separately: type `first line`, press Ctrl+J, and confirm a newline appears
without submission. Type `second line`, then press ordinary Enter and confirm
exactly one intact `first line`/`second line` multiline message is submitted.
Repeat using Shift+Enter, and confirm unselected sessions receive no text.
Record the Windows, terminal, Node/Pi and application build versions; headless
editor or protocol tests do not establish which bytes a physical terminal emits
or certify the complete pane route.

**External editing.** Ctrl+G still opens Pi's configured external editor; it
does not open a host replacement editor or change the editor setting. Pi's own
editor runs in that row's PTY exactly as it does in standalone Pi: the host adds
no editor relay, no enablement filter, and no Pi version requirement for the
handoff. Ordinary commands, text, and supported paste reach the editor as
terminal input — the same raw bytes the owner's own Main types. Pi and the
external editor never share an active input consumer.
Saving returns Pi's edited draft once; quitting without saving or an editor
failure preserves the draft under Pi's existing rules. After the owned editor
exits, Pi resumes its normal input and terminal modes. The local or selected
remote pane follows the native cursor's position and visibility, including when
a smaller session viewport is padded inside a larger pane. It does not draw an
editor-specific substitute or force a cursor the editor has hidden. Windows
retains Pi's shell-based configured-editor launch through the pinned ConPTY
surface; other platforms retain their native command/argument launch. Nothing
about an edit changes a viewer's existing authorization or source fences.

For manual acceptance in an isolated profile with a synthetic draft, configure
your chosen editor through Pi's existing editor setting and open a native
session in Main. Type a recognizable draft, press Ctrl+G, make a small edit
(including Unicode/paste supported by the terminal), and save/exit. Confirm the
exact edited draft returns and ordinary Pi
typing still works. Repeat with the editor's quit-without-save action and a
deliberately failing editor command: the prior draft must remain and input must
recover without restarting the host. Compare standalone Pi, local Main, Windows,
and SSH to Linux separately; a same-host PTY test is not physical-terminal or
SSH certification. If using a remote viewer, repeat through that selected remote
pane with its existing Remote input/copy setting enabled; no new grant is needed
or implied. For the macOS-owner/Windows-viewer cursor check, record both
application builds, Node/Pi and editor versions, Windows version and terminal
identity. Use unequal pane sizes so the selected viewport is padded in the
larger viewer. During Ctrl+G, confirm the native cursor marks the actual edit
position and follows horizontal and vertical navigation; if the editor
deliberately hides it, confirm that intent is preserved. Save/exit and confirm
the exact draft and ordinary chat cursor behavior return. Repeat with equal pane
sizes and the standalone/local controls; protocol or same-host PTY results alone
do not verify this paired setup.

**Startup input.** A child the owner has just started can show a native prompt
before it has a conversation, such as Pi's `Trust project folder?` selector.
When both sides negotiated `native-input-startup-v1`, an authorized viewer can
answer that prompt with ordinary keys. Startup authority is explicit, never
inferred from a missing conversation tuple. The host admits a startup
submission only under the separate startup token domain, and only while that row
still has no conversation tuple. On
the owner, the registration's first accepted status, a disconnect, an exit, or a
similar event closes the phase for good. A startup source states phase `startup`
and carries no native session field, not even a fake or null one, under a source
token domain separate from conversation sources. All other fences above still
apply. Pi's native trust decision and its persistence are unchanged: there is no
automatic trust, no Pi patch, and no new API. A startup submission names no
conversation tuple, so it cannot complete as a viewer-routed copy: copy is
unsupported during startup.

**Hosted provider input.** A row the owner hosts as a native CLI child (`claude`
or `codex`) has no Pi registration and no Pi conversation, so when both sides
negotiated `native-input-cli-v1` an authorized viewer's keys, canonical mouse
packets, and whole pastes are handed to that row's PTY raw, exactly as on a Pi
row and exactly as the owner's own Main types them. The source states
phase `native-cli` and the recorded backend, and carries no native session field
and no registration field, under a source token domain separate from both Pi
families. Its commitment key is private to the current process incarnation, so a
replaced child invalidates every identical public fact rather than accepting a
re-labelled handle; an exit, a stop, a removed row, or a retired viewer yields no
source at all. This is terminal-process control only: it is never a claim about
provider conversation state. A hosted provider row's own text copy uses the same
host capture and the same last-input routing as a Pi row, on the separate wire
family described under **Hosted provider text copy** below, whose frames name
that row's recorded backend rather than a Pi conversation. All other fences
above still apply, including the per-viewer Remote input/copy setting. A channel
that never negotiated the capability publishes no hosted source, and hosted input
sent without negotiating it is a protocol violation that writes zero bytes. Older
and unnegotiated peers keep their existing display-only behavior.

**Text copy (Pi conversations).** A Pi row's copy reaches the host as a standard
OSC 52 request emitted by Pi itself, captured on that row's own surface by the
closed parser described under **Hosted provider text copy** below; the trust is
the owned PTY, not a proven producer. The recipient is the origin of the most
recent **actual accepted** nonempty input this host forwarded to that exact row —
the owner's own local Main input, or one viewer's admitted input — never a
currently selected form, a refused or rejected request, a received copy request,
or a terminal protocol query/reply. It is frozen when the host accepts the copy,
so input arriving afterwards never retargets a copy already in flight. Viewer A
types, then viewer B types, then Pi copies: **B** receives it. A copy accepted
for A before B's input arrives stays **A**, and is dropped rather than retargeted
if A is no longer eligible; there is no sibling viewer and no owner fallback. A
row nobody has typed into delivers nothing.

Viewer-routed copies travel in copy-emission order, not input-dispatch order. A
newer input alone does not invalidate a copy the host already captured, and copy
ordering does not establish which input caused it. The full native producer
payload is retained: up to 100,000 canonical base64 characters,
representing at most 75,000 decoded text bytes. Small copies may fit inline;
paging preserves the complete encoded string as ASCII bytes, and the pages are
joined before the text is decoded, without reducing the producer bound to a
single message. Copy delivery is a terminal-write submission on the viewer, not
proof of a physical OS clipboard write. The native producer and OS clipboard
writer are unchanged. Each hosted Pi child tree receives
the static `PI_CLIPBOARD_OSC52=1` capture setting, and it inherits only inside
that tree; standalone launches and the system environment stay unchanged, and no
clipboard image push, read, or synchronization is added. While this viewer's
Remote input/copy is off, a completed remote copy is dropped without a clipboard
write; nothing is cancelled on the owner, and an older copy is not fenced out by
a newer input. The existing 64 MiB whole-viewport assembly bound is unchanged.

**Hosted provider text copy.** A hosted provider row has no Pi producer, so its text
copy is a separate family on the same lane, negotiated as the optional
`native-copy-cli-v1` capability. The owner offers and acknowledges it only beside
native IO and `native-input-cli-v1`; an acknowledgement naming it without them is a
protocol violation, and a peer that never negotiated it gains nothing and refuses
such a source outright. Capture is a closed, opt-in sink on that row's own surface
and nowhere else: exactly one standard clipboard-selection field (empty is the
standard spelling of the default selection) and exactly one payload; a clipboard
query (`?`) is refused outright, because this host never answers one and never sends
clipboard content back toward a child; and the payload must be canonical base64
decoding to non-empty strict UTF-8 text inside the unchanged 100,000-character
producer bound (at most 75,000 decoded bytes). Binary, empty, malformed, or
over-bound payloads are refused whole and never truncated, and no control sequence is
re-emitted. No other surface opts in, and raw OSC 52 from any row is never
passed through to the outer terminal. This same capture and the same last-input
routing serve a hosted Pi row too, as described under **Text copy (Pi
conversations)** above; the two families stay separate only on the wire, where a
Pi copy names its conversation tuple and a hosted provider copy names that row's
recorded backend instead. The trust is the owned PTY, not a proven
producer gesture: a copy request written by the provider's own UI, by a tool it ran,
or by a program it started is accepted alike, and only text crosses that fence.

The recipient is the origin of the most recent **actual accepted** nonempty input the
owner forwarded to that exact child incarnation — its own local Main input, or one
viewer's verified input — never a currently selected form, a refused or rejected
request, a received copy request, or a terminal protocol query/reply. It is frozen
when the owner accepts the copy, so input arriving afterwards never retargets a copy
already in flight, and the ordinal that travels with the copy is that routing
convention rather than causal proof. Viewer A types, then viewer B types, then the
provider copies: **B** receives it. A copy accepted for A before B's input arrives
stays **A**, and is dropped rather than retargeted if A is no longer eligible.
Ineligibility delivers nothing at all — a retired viewer, a viewer now displaying
another row, a viewer-revision, geometry, or backend change, a replacement child, a
released row, an unnegotiated channel, or an owner-local route whose own live-row,
Main-focus, uncovered, and current-geometry proof refuses — with no fallback to the
other peer, no broadcast, no retry, no queue, and no global clipboard monitor; a row
nobody has typed into copies nowhere. The frame carries the tuple-less `native-cli`
source and an event naming that same recorded backend, so the two producer families
never mix on one frame and no Pi conversation identity is invented, and the
inline-or-paged transfer and its bound are the unchanged ones.

This is text only: no image, file, clipboard read, paste, or right-click behavior
changes, and no new sidebar status, notice, dialog, or count is added — the existing
bounded private diagnostics are the only record. The providers' own emission is a
source-level finding rather than observed behavior — the reviewed Claude Code build
emits its OSC 52 request alongside its own
OS clipboard helper on the normal macOS, Windows, and non-VTE Linux paths, while its
Linux VTE helper-only path may emit nothing capturable, and a hosted Codex child
carrying `HERDR_ENV=1` additionally emits one while its own native OS copy continues.
That marker is the single addition to a hosted Codex child environment, applied after
the ordinary composition and overlay merge so the host-owned mode wins for that one
key; it goes to no Claude or Pi child, never to the host process, and no `SSH_TTY`,
`SSH_CONNECTION`, `TMUX`, `TMUX_PANE`, or `STY` value is ever faked. Pretending to be
an SSH session would also switch off Codex's own clipboard-text read, right-click
paste, and local image links; multiplexer markers have other unrelated effects.
A provider's own write to the owner's OS clipboard still happens: the
host's forwarding is additional to the one controller it routes to, never a guarantee
that the owner's clipboard was untouched. tmux/screen DCS-wrapped requests are **not**
captured, so a provider the operator puts inside their own multiplexer, or a provider
path that talks to a clipboard helper directly, can bypass the owned PTY emission
entirely, and nothing polls a clipboard in compensation. The evidence is focused
synthetic capture and wire tests whose children are synthetic PTY programs: no real
provider conversation, real OS clipboard read or write, physical terminal, or
two-machine copy is certified, and "captured" means only that the owner accepted the
request and wrote the outer one. See
[Copying text out of a hosted row](native-sidebar-agents.md#copying-text-out-of-a-hosted-row).

**Outcomes.** `not-sent` is possible only before any transport-write invocation;
`submitted` means only that local transport writes returned, never that the
owner or child executed anything. If a transport write may have been invoked,
loss, rejection, malformed results, or source changes leave the handoff
`unknown`, with no replay, retry, or cancellation claim. Refusals and an
oversize paste use one brief non-modal notice; they never open a dialog, steal
focus, or truncate input. The one quiet refusal is this viewer's own
pending-operation bound — the viewer's finite queue of outstanding logical input
operations, a local backpressure limit and not a server limit or a rate limit:
an over-bound operation stays unsent, is never retried or replayed, claims no
success, and raises no notice, while an earlier refusal or uncertainty notice
stays exactly as drawn. Every other `not-sent` reason, an unrecognized reason,
and an unknown outcome keep their existing notice. The same pending-operation
bound covers operations waiting for an unfinished owner redraw, and a refusal
because that bound is full behaves exactly like any other: zero bytes written,
nothing already waiting is replayed, and no success is claimed.

Close, Disconnect, Remove, Revoke, and stream loss keep their existing
boundaries. Close is authorized only by the highlighted host/run/row plus its
actual written receipt or confirmation, independently of the native tuple,
epoch, modes, selected stream, or viewer lease. Disconnect, Remove, Revoke, or a
lost stream does not stop work the owner already accepted; a local
receiving-side Revoke does not block this side's outbound view; and retiring a
viewer may legitimately recompute a row's minimum size, with the last canonical
size retained at zero viewers. Several viewers may display and control the same
owner row at once, each with its own geometry contribution and setting, and the
owner's own Main need not display or focus that row. This bridge is not a
platform, physical clipboard, or native-Windows certification, and it cannot
retrofit an already-running child. Remote saved conversations are described
under
[Saved conversations on a connected owner](#saved-conversations-on-a-connected-owner).

#### Isolated manual SSH clipboard comparison

Run these source-checkout steps **on the SSH host**, from the checkout root, in
the same client terminal for both controls. Set `PI_AGENT` to the installed Pi 1.12.0
package directory, not its launcher shim. This creates a disposable home, agent
directory, workspaces, and an inactive candidate build; it does not use the live
roster, credentials, or installation. Dependencies must already be installed in
the checkout: the prepared candidate links to the checkout's own `node_modules`
and `scripts`, so no `NODE_PATH` or global module fallback is needed. The
fixture uses a scripted local faux provider, never an external model or API key,
and never copies automatically.

Every Node command below, including preparation and the compiler, runs through
`clipboard_proof`, a subshell-scoped wrapper for this POSIX-only proof. It
removes inherited `PI_REVIEW_GATE_*`, `PRG_FIXTURE_*`, and `PIP_*` variables
plus `NODE_OPTIONS`, `NODE_PATH`, `PI_CODING_AGENT_SESSION_DIR`, and
`XDG_CACHE_HOME`, then sets the disposable `HOME` and `PI_CODING_AGENT_DIR`, the
fixture's provider values, and `PIP_CONFIG_FILE=/dev/null` (which makes pip skip
every configuration file). An inherited review-gate config, scheduler, DDGS
environment, or cache location therefore cannot retarget the proof at live
configuration or a live DDGS environment, and ambient pip target, prefix, index,
or configuration settings cannot redirect the disposable DDGS install. `PATH`,
`TERM`, SSH and multiplexer markers, and the native clipboard environment pass
through unchanged, so standalone and hosted runs see the same terminal. The
calling shell's environment is not changed. If any removal or assignment fails
(for example, a read-only `HOME` or `NODE_OPTIONS`), the wrapper exits nonzero
before running the command; start a fresh shell without that setting rather than
retrying without the wrapper. This isolates the proof harness only; it is not a
product setting.

The hosted control (step 3) prepares its own generation under the disposable
agent directory and provisions DDGS under the disposable home's cache: it runs a
locked `npm ci` against the public npm registry, then creates a virtual
environment and downloads the pinned DDGS wheel from the default Python package
index. That requires network access to both registries and Python 3.9 or newer
with its `venv` module (some distributions package it separately, for example
`python3-venv`). A failure there is a setup prerequisite, not a clipboard
result.

```sh
PI_AGENT=/absolute/path/to/pi-coding-agent
PI_CLI="$PI_AGENT/dist/bundle/cli.js"
checkout="$(pwd)"
fixture="$checkout/tests/fixtures/pi-host-clipboard-proof.cjs"
proof=$(mktemp -d "${TMPDIR:-/tmp}/pi-host-clipboard-proof.XXXXXX")
clipboard_proof() (
  for name in $(env | sed -n -E 's/^((PI_REVIEW_GATE|PRG_FIXTURE|PIP)_[A-Za-z0-9_]*)=.*/\1/p'); do
    unset "$name" || exit 1
  done
  unset NODE_OPTIONS NODE_PATH PI_CODING_AGENT_SESSION_DIR XDG_CACHE_HOME || exit 1
  export HOME="$proof/home" PI_CODING_AGENT_DIR="$proof/agent" PIP_CONFIG_FILE=/dev/null \
    PRG_FIXTURE_AGENT_DIR="$PI_AGENT" PRG_FIXTURE_STATE_DIR="$proof/provider" || exit 1
  exec "$@"
)
clipboard_proof node "$fixture" --prepare "$proof"
clipboard_proof node node_modules/typescript/bin/tsc -p tsconfig.json \
  --outDir "$proof/candidate/dist"
clipboard_proof node "$PI_CLI" --offline --no-context-files --no-skills --no-extensions \
  --extension "$proof/candidate/dist/src/index.js" --extension "$fixture" \
  --provider prg-native-question --model driven --tui-mode fullscreen
```

1. Record the client terminal/version, host OS/Node/Pi versions, terminal size, and
   whether tmux/screen is present. Run `/clipboard-proof`, drag across the distinctive
   Unicode/multiline text, release, and **paste on the client into a controlled local
   text target**. Inspect the actual destination and exact content. This is the
   standalone positive control; do not proceed as though it passed when it did not.
2. Run `/clipboard-proof-popups`. Open the shared list with Ctrl+Alt+Up and inspect
   both the synthetic question and notice. Copy visible body text, not a menu action,
   and paste on the client. Close standalone Pi normally before the hosted control.
3. Start the candidate from the same terminal/environment:

   ```sh
   clipboard_proof node scripts/pi-review-sessions.cjs --pi-executable "$PI_CLI" \
     --sidebar-key f8 -- --offline --no-context-files --no-skills --no-extensions \
     --extension "$fixture" --provider prg-native-question --model driven \
     --tui-mode fullscreen
   ```

   Use New session to select `$proof/a`. Repeat both commands and client-side pastes.
   The selected text must match standalone, including Unicode and line breaks. Pi's
   native **Copied!** flash alone is not success evidence; the host adds no per-copy
   notice, and an absent Terminal diagnostics warning is not client-paste evidence.
4. Create a sibling in `$proof/b`; switch focus, show/hide the sidebar, and open/cancel
   a host form. Copy only from the visible foreground owner, and confirm the client
   clipboard receives the copy attributed to the row you last typed into. No
   old/sibling selection
   may overwrite the client clipboard, and ordinary typing/mouse behavior must remain.
5. Quit normally. In **only the disposable agent's** `settings.json`, change
   `fullscreenCopyOnSelect` to `false`. Repeat standalone/hosted: releasing a
   selection must not copy; Pi's configured copy shortcut (Ctrl+X by default)
   must copy the live selection. Select background text before opening a popup:
   the popup must clear that inherited selection and never copy hidden
   conversation rows. Repeat with a shortcut remap in only the disposable
   `keybindings.json` if needed.
6. Repeat the local, non-SSH control in a fresh disposable context: a new proof
   directory, prepared and run through the same wrapper. Keep existing
   terminal/multiplexer permissions unchanged; where clipboard writes are
   disabled, verify the limitation rather than treating helper success or
   emitted bytes as a client-side paste result. Confirm normal
   terminal restoration and owned-child exit.

Keep fixtures for inspection if shutdown is uncertain. Do not delete unknown files,
kill other sessions, modify the active runtime, or change terminal security to obtain a
passing result. Synthetic PTY tests do not replace these operator-driven paste checks.

### Inline images and compatibility

Ghostty is the concrete image-display target, not a blanket terminal-graphics
compatibility promise. The native protocol fixture uses Pi and pi-tui **1.12.0**.
The hosted Kitty path requires `TERM_PROGRAM=ghostty` and `TERM=xterm-ghostty`,
with no `TMUX`, `TMUX_PANE`, or `STY` marker. A customized terminal environment
that does not meet this narrow gate uses text fallback, even if standalone Pi's
broader heuristic detects images. Explicit `PI_IMAGE_PROTOCOL=none`/`0` disables
the host renderer; `iterm2` is not rendered through this Kitty path. Native
image-disable preferences remain native choices. No new host setting or image
tool is introduced.

The host accepts a narrow typed subset of native PNG uploads, cached placements,
vertical crops, and deletions. It generates its own outer-terminal commands,
remaps child image identities, and confines graphics to the actual visible Main
owner's pane. Child-wide deletion affects that child's graphics state only,
never sibling images or arbitrary outer-terminal graphics. Switching sessions,
covering Main with a form or overlay, and changing geometry remove old visible
placements before drawing replacements. Images do not authorize input, activate
a sidebar selection, or change session/workspace ownership. A selected remote
viewport carries that same typed image subset and is drawn through the same
compositor, graphics layer, and bounded writer with the same fallbacks and
cleanup; that lane transfers no images outside an accepted viewport.

Unsupported display uses Pi's image-text convention, not a host warning or a new
configuration prompt. Native unsupported-terminal rendering retains its own
image metadata. When the host must substitute text for a Kitty placement, it can
report only the PNG metadata available in that terminal stream; original
filenames and pre-conversion formats are not reconstructed. Unknown graphics
protocols, file or shared-memory transfers, and arbitrary graphics controls are
not passed through. Forcing an unsupported protocol is not a compatibility
guarantee. Child window and cell-pixel queries remain suppressed, so native
image sizing uses the child's cell-pixel defaults rather than measured
outer-terminal pixels; exact physical size/aspect parity with direct Pi is not
certified.

Image transfers, retained data, decoded-size estimates, pixel dimensions, image
counts, and placement counts have fixed internal bounds. A shared graphics
budget also covers the manager's sessions, rather than multiplying an unbounded
cache by the number of children. These are bounds on the host's retained
graphics state, not an operating-system or terminal-emulator memory guarantee.
Graphics output uses the existing bounded writer and its coalescing/backpressure
boundary; cleanup must settle before the writer can report successful
terminal restoration.

Retained immutable PNG metadata is validated and hashed once, not on every text
redraw. Moving or cropping an unchanged image for the same Main owner reuses its
resident outer image data: the writer removes/replaces only the scoped placements,
rather than deleting and retransmitting the PNG. Owner changes, hidden/covered
Main panes, changed content, and shutdown still remove obsolete owned graphics.
Mutable or accessor-backed image values do not receive that validation-cache trust.

Queued text-only output is parsed in bounded batches again, avoiding one xterm
parse cycle and snapshot per child chunk. Potential graphics commands remain
parse-order barriers. Native synchronized redraws publish text, cursor, and
graphics as a completed frame, rather than exposing a temporary image deletion
before its replacement. New alternate-screen image anchors are captured against
the completed covered rows; older anchors are validated, not moved onto
unrelated text. Unframed output retains its ordinary overwrite and
destructive-control checks.

A synchronized-frame hold has fixed internal limits of 1 second, 8 MiB, and 8192
child chunks; an exceeded limit ends the hold and resumes unframed processing.
Resize, buffer changes, reset, parser failure, and disposal cannot retain stale
geometry or strand a hold. Snapshot-held image data and placements remain
charged to the shared graphics budget until released. Keyboard encoding follows
the child's live modes; native mouse packets are withheld while a frame is
incomplete to avoid authorizing clicks against stale contents. Outer terminal
mouse capture follows the last committed reporting request during the hold,
avoiding off/on churn or stuck reporting after a no-change commit. No setting or
redraw-rate cap is added. These changes preserve row-diff/coalescing; they do
not promise a physical frame rate.

The input-mode facts published with a frame are that frame's committed facts, so
the brief mouse withholding above is never presented as a mode of the frame you
are looking at. A completed remote input that arrives during an incomplete
redraw waits on the owner until that redraw settles and is then handed over in
arrival order, once, instead of being written into a half-drawn screen. A redraw
counts as unfinished until the whole chunk that ended it has been parsed and
observed, so input arriving in the middle of that chunk waits with it; waiting
work whose scope, modes, geometry, or subscription moved meanwhile is discarded
rather than retargeted. Every completed operation takes its place in line, and
its retained bytes, before the owner is consulted about it, so input admitted
from inside an authorization or a scope read still arrives later and crosses
later. Ownership is proved again after the owner's readiness answer, because
that answer is owner code too: a callback that ends the subscription, replaces
the owner run, or moves the observed facts and puts them back while reporting
readiness releases nothing. A source with no such redraw observation keeps the
previous direct handoff. An observation that cannot answer — a retired watch, a
surface or a pipeline that cannot be looked up or read, a parse pipeline that
has failed, a surface being disposed — is never treated as readiness: waiting
input is freed as `input_refused` with zero provider invocations, and later
input is refused on the same ground instead of written into a pipeline that can
no longer be trusted.

Source, unit, and controlled-PTY tests establish parsing, placement commands,
identity fences, and cleanup ordering; they do **not** prove pixels appeared in
a physical terminal. Actual same-content direct/hosted Ghostty display and
visual cleanup require the manual comparison below.

### Manual Ghostty image comparison

Run this from the PR checkout in a physical Ghostty terminal, without
tmux/screen. Use a disposable native agent directory so a second host cannot
contend with an existing sidebar host's ownership record or change its roster.
The test-only extension adds an explicit image command; it makes no
model/provider request. It is not shipped as a product tool.

```sh
proof=$(mktemp -d "${TMPDIR:-/tmp}/pi-host-image-proof.XXXXXX")
(umask 077; mkdir "$proof/agent" "$proof/a" "$proof/b")
fixture="$(pwd)/tests/fixtures/pi-host-image-proof.cjs"
printf 'Workspace A: %s\nWorkspace B: %s\n' "$proof/a" "$proof/b"
# Unset this override if present: the host deliberately rejects inherited
# native session-directory overrides.
unset PI_CODING_AGENT_SESSION_DIR
PI_CODING_AGENT_DIR="$proof/agent" pi --offline --no-extensions --extension "$fixture"
```

1. In direct Pi, run `/host-image-proof red`. Verify the actual colored image,
   not just the text label, appears. Exit normally; record the Ghostty and Pi
   versions, terminal size, and whether Pi is in regular or fullscreen mode.
2. Start the candidate host from the same checkout and terminal:

   ```sh
   PI_CODING_AGENT_DIR="$proof/agent" node scripts/pi-review-sessions.cjs \
     --sidebar-key f8 -- --offline --no-extensions --extension "$fixture"
   ```

3. Use New session to select the printed `$proof/a` directory, then run
   `/host-image-proof red`. Compare the actual image with the direct baseline.
4. Create a second session in `$proof/b` and run `/host-image-proof blue`.
   Switch repeatedly between A and B. Their images must stay with their own Main
   panes even though the fixture deliberately reuses the same child image ID.
5. Show/hide the sidebar with F8, resize the terminal, and cross the 56-column
   overlay boundary. Open and cancel New while an image is visible. No old image
   may remain over the sidebar, form, overlay, or the other session. When Main
   is visible again, its own image should return at its current placement.
6. Quit through the public host confirmation. Check that graphics disappear, the
   ordinary terminal returns, and the original host/owned children settle.
   Repeat the comparison with `--tui-mode regular` and `--tui-mode fullscreen`
   on direct Pi and after the host's `--` separator, using fresh sandboxes.

Also test native image disabling and an unsupported terminal: image text should
remain usable without a new host notice. A passing protocol trace or text
snapshot cannot substitute for these visual observations. Retain the disposable
sandbox for inspection if shutdown is uncertain; do not delete unknown files or
use forced termination as proof that normal cleanup passed.

For scrolling performance, also compare the same existing image-bearing
conversation in direct Pi and the candidate host. The small red/blue fixture
proves identity and cleanup behavior, not representative large-PNG throughput.
Exercise ordinary text scrolling with and without an image visible; confirm
ownership and visual cleanup still hold while comparing responsiveness.

### Generated frames and input

Generated frames are drawn through a bounded outer writer whose default minimum
redraw interval is 16 ms (about 60 fps), matching Pi's native minimum redraw
cadence; there is no user-facing frame-rate option. Each submitted frame is
sanitized and clipped synchronously and validated against the complete-frame
byte bound before it can be drawn. At the next allowed redraw only rows that
changed since the last frame actually written are emitted: the first frame after
start, any geometry change, and any actual terminal resize notification (even
one that returns to the previous dimensions) redraw fully, cursor-only changes
emit only the cursor sequence, and an unchanged frame emits nothing. Rapid
invalidations coalesce so that only the newest composed frame is drawn at the
next allowed redraw, and when the terminal refuses a write (backpressure) only
the newest bounded frame is retained until drain. After a just-forwarded local key,
paste, or click, or input just submitted by this remote viewer, the next frame is
not held behind that interval for a short bounded window, so the echo — drawn on
the terminal that sent the input — is not delayed behind a stream of child output.
This changes only when a retained frame is taken: in-flight, backpressure, start,
and close safeguards are unchanged, a full-repaint invalidation does not
itself advance an already scheduled redraw, and outside that window the ordinary minimum interval and
coalescing apply unchanged. Changes that only update
displayed content (parsed child output, roster and status changes, and an arriving
remote viewport) are not composed while the writer still retains an undrawn frame:
they are composed once, immediately before the writer takes its next frame, so
continuous output costs about one composition per drawn frame rather than one per
output chunk, without delaying that frame. Each session's virtual-terminal
snapshot is likewise built once per parse and reused until the next write, and
rows that did not change are not recomposed or reserialized. Main-focus input
that leaves the child screen unchanged no longer reconciles host layout or prepares/submits
a speculative frame for that unchanged screen. The child's existing output
`onChange` path still updates the display; host UI, focus, layout, and resize
actions remain immediate. This changes only redundant redraw work and that
bounded input window: it does not
filter terminal output or ANSI sequences or alter wheel, keyboard, paste, or
click forwarding, and apart from that window it does not change redraw cadence,
coalescing, or backpressure. This bounds
output volume; it does not promise a particular on-screen smoothness or physical
paint timing. Normal and alternate child buffers, terminal query replies, and
resize state are kept per instance and routed only to that same child. Cell
widths use the pinned Unicode 11 behavior for CJK, combining marks, and basic
emoji; newer emoji and complex ZWJ sequences are not guaranteed to match Pi's
standalone layout.

With the sidebar visible at 56 columns or wider, it uses a fixed 35 columns plus a
divider and leaves at least 20 columns for the native frame. That width keeps
the complete `bg tasks unknown | shells unknown` count row visible without
truncation, including when an overflowing roster's scrollbar lane reserves one
column: the row yields a leading blank cell so both labels and values remain
whole. The New/Edit form
temporarily replaces that right (native) pane while the roster remains on the
left; below that width the form is a full-content overlay instead. While the
form is open, the underlying child keeps running unpaused with its geometry and
input ownership unchanged; cancelling the form restores the same child frame,
while completing a Local New or Local Saved open activates the new child as the
Main input owner (completing Edit restores the same child frame; a remote New or
Resume only selects the owner's returned row for display). Below 56 columns the
sidebar is a frontend overlay while it has focus; native geometry remains
full-width and unchanged across focus switches, and returning to native focus
only removes the overlay. Sidebar hint text wraps across reserved footer rows
instead of being ellipsized; when the geometry cannot show the hints plus a
usable pane, that pane shows a truthful too-small message rather than
half-hints. Very small terminals show bounded text, not a promise that every
native Pi menu will remain readable.

The native Main mouse path is cell-based and applies only to the active
native frame; events outside that frame are dropped before coordinate
translation, never clamped to the pane edge. Sidebar-target clicks are handled
by the host and are not forwarded to a native child. For a local owner or a
selected remote viewport alike, the first left click on the drawn Main content
while the roster owns focus is consumed to return focus to that same Main owner;
subsequent mouse input follows that owner's ordinary path. A deliberately
selected remote viewport never feeds a local child. Its canonical mouse packets
reach the remote owner only through the [native I/O bridge](#native-input-and-copy),
under that bridge's written-frame and Remote input/copy fences, and are
otherwise dropped.
Only the frame the writer actually committed decides whether the drawn source is
remote. This does not add conversation wheel/trackpad scrolling (#332). On
Windows, bundled-ConPTY protocol observations do not certify physical mouse
behavior: manual validation has observed clicks working, but pane-confined
selection and native conversation wheel scrolling still require interactive
validation, as described in the Windows runtime limitation above.
Pixel-coordinate mouse reporting and terminal-focus forwarding are not
supported. Keyboard negotiation is designed around independent Kitty keyboard
flags 1, 2, and 4, preserves modified Enter through Pi's `modifyOtherKeys`
fallback, and drops key-release events when the child has no event reporting
support. These input paths are still being integrated and verified; do not treat
the design description as proof that every terminal/input combination works.

### Terminal parser diagnostics

Each child's virtual terminal hands the pinned xterm parser its own private logger, so
xterm diagnostics never go to the host's console. Before this change, a malformed
child control sequence (for example an unterminated CSI immediately followed by a
non-ASCII character) could make xterm print a `Parsing error` dump onto the real
terminal's stderr, outside the composed frame. Later redraws could leave that text on
screen until a full repaint. The parser's own recovery is unchanged: it returns to
ground and later valid text, styling, graphics, and clipping render as before. Valid
sequences, including ones split across child output chunks, produce no diagnostic.
The xterm log level is not changed, escape sequences are not newly accepted or
stripped, redraw is not disabled, and the host console is not intercepted. A few
internal xterm messages (for example listener-leak or invalid-option warnings) call
the console directly rather than through the logger, and are outside this per-terminal
containment.

When xterm reports a warning or error, or an actual host clipboard routing
failure occurs (see [Clipboard copying over SSH](#clipboard-copying-over-ssh)),
the host shows a clearable warning in its own UI:

- a right-aligned header notice, for example
  `! Terminal diagnostics: 3 (clear in sidebar)`, visible even while the sidebar
  is hidden;
- a three-row **Terminal diagnostics** entry in the roster, below the session
  cards, showing the count since the last clear, `details: diagnostics log` (or
  a `NOT saved: ...` reason once a persistence failure is known), and
  `enter clears warning`. Records are written asynchronously, so the pointer
  means only that no failure is known yet, not that a write has completed.

To clear the warning, highlight that roster entry and press Enter while the
roster has focus, or single-left-click the drawn entry. Only a fully drawn entry
can be cleared. The clear covers exactly the count that was drawn, so an error
that arrives later warns again. Clearing never deletes, rotates, truncates, or
resets the log. It does not change focus, the active Main owner, sidebar
visibility, the selection of any session, or any child's input. Keys typed while
a native Main frame has focus, including Enter, remain native input. There is no
new host key binding or setting.

Records are saved under the canonical native agent directory (Pi's
`PI_CODING_AGENT_DIR` override when set, otherwise `~/.pi/agent`) at
`<agentDir>/session-host/terminal-diagnostics.jsonl`. The file is created only
when the first diagnostic of a run is recorded. Retention is exactly three
files: the active file plus `terminal-diagnostics.jsonl.1` and
`terminal-diagnostics.jsonl.2`, each at most 5 MiB (15 MiB total). Before a line
would push the active file past 5 MiB, `.2` is removed, `.1` becomes `.2`, and
the active file becomes `.1`. Each line is a JSON record whose first key is the
schema marker `pi-review-gate.session-host.terminal-diagnostics.v1`:

- a `host-run` record at the start of every file a run writes, including each
  file after rotation (numbered by `segment`), so retained records keep their
  run's identities. It carries the identities that are actually available:
  package name and version, Node.js version, platform and architecture, the
  resolved Pi version, and the installed `@xterm/headless`,
  `@xterm/addon-unicode11`, and pinned pi-tui versions. Missing values are
  omitted, never guessed;
- `diagnostic` records with time, run and session-row identifiers, level, category,
  a fixed message identifier, and pane geometry, buffer, and synchronized-frame
  state. For parser errors they add the parser state, the rejected code point, its
  offset, the collected intermediates, and only the active parameters (bounded);
- a bounded stack labelled `logger-call-site`: the host call stack at the moment
  xterm called the logger. xterm parser errors are state reports, not
  exceptions, so records state `not-applicable-parser-state-report` and never
  invent an originating child stack or cause. A genuine Error passed to the
  logger keeps only its own frames, labelled `logged-error`;
- `diagnostic` records in the `host-clipboard` category for actual native
  clipboard routing failures. They carry only time, run and session-row
  identifiers, level, the fixed message identifier, the suppressed count, and
  `not-captured` in place of a stack: no geometry, parser state, stack, error
  name, or exception text;
- `diagnostic` records in the `callback-delivery` category for native subtask
  callbacks: when an episode of lost callback delivery starts
  (`callback-degraded`) or ends (`callback-restored`), when callbacks pause
  because the user interrupted a Codex conversation (`callback-paused`, reason
  `user-interrupted`), and when one task or
  Watch event is not delivered (`callback-undelivered`) or has an uncertain
  outcome (`callback-uncertain`). They carry only time, session-row identifier,
  level, the fixed message identifier, the backend, a fixed reason code, the
  event type, the miss count, and the episode's times. They never include event
  content, task text, endpoints, or credentials, and they don't raise the
  terminal warning; the sidebar's own callback notice covers that (see
  [Native sidebar agents](native-sidebar-agents.md));
- `diagnostic` records in the `background-counts` category when a hosted Claude
  Code session's background task or shell count becomes `unknown`
  (`counts-unknown`). They carry only time, session-row identifier, level, the
  fixed message identifier, the backend, which counts changed, and one fixed
  reason code such as `transcript-malformed`, `hook-delivery-refused`, or
  `snapshot-rejected`. They never include paths, task identifiers,
  commands, or output, and they don't raise the terminal warning;
- `dropped`, `diagnostic-omitted`, and `host-run-end` summary records.

Logger message text, arbitrary logger arguments, raw terminal bytes,
conversation or tool text, credentials, and environment values are never
retained. Per session pane, at most 16 detailed records are kept in a burst,
then one every 2 seconds; host clipboard routing failures share one host-wide
bound of the same size. Further calls are counted, and the next detailed record
carries that count. Unwritten lines are held in a bounded queue (256 lines, 1
MiB); overflow is recorded as a dropped count, not as growing memory. Nothing is
transmitted, and there is no polling, daemon, or new setting.

Persistence is ownership-safe and fails closed:

- The state directory must be a real directory, not a symlink. On POSIX it must
  also be owned by the current user with mode `0700`.
- Log files must be regular, single-link files owned by the current user, opened
  without following symlinks. New files are created exclusively with mode
  `0600`. On POSIX, an existing active or rotation file with any group or other
  permission is refused (`unsafe log file`). Its contents, mode, and path are
  left unchanged; the host never changes its mode. On Windows the agent
  directory's OS access control applies; the host sets no custom ACL.
- A rotation slot or an existing active file is moved, removed, or appended to
  only when its first line carries the schema marker. Any other file, including
  an empty one, is left untouched.

When persistence fails or is unavailable, the warning says so with a fixed
phrase, for example `NOT saved: unsafe log file` or `unknown file at log path`.
No path or payload is printed to the terminal, nothing falls back to the
console, and child sessions keep running. A failed log stays disabled for the
rest of that run. At shutdown the host flushes each pane's pending diagnostics,
appends the end record, syncs, and closes the log within a bounded wait. Each
file is also synced before it rotates; a failed sync stops persistence
(`log sync failed`) before any file is moved, and the file is still closed. Some
write errors only surface at a sync. The host reports a cleanup failure, and
never success, when:

- the log cannot settle in time;
- the final sync fails (`log sync failed`; the file is still closed);
- any other persistence failure is first seen after shutdown began.

None of these by itself keeps the host ownership record. Focused tests drive
constructed malformed input through the production parser, compositor, writer,
and host. They do not identify the cause of any earlier on-screen corruption and
do not certify physical terminal behavior.

## Quitting and cleanup

Quitting the host stops its owned children and **preserves the global roster**: closing
the host is not an explicit removal, so the remembered rows stay exactly as they were and
the next host restores them. Only an explicit row removal forgets an entry — the settled
exited/error row removal above, or an explicit removal of a remembered-but-unavailable
error entry. Quit never rewrites the roster to an empty or differently ordered one.

Quitting the host asks for confirmation whenever it still owns a live
child-process handle, including a row marked error; the row's lifecycle badge
alone does not determine whether a handle is live. It then asks each active
authenticated status registration to request native shutdown, when that public
control is available, and waits only within the existing bounded grace window. A
native Claude Code or Codex row has no such registration, so no request is attempted
there: the host signals the handle it owns and waits for that handle's actual exit. A
`requested` acknowledgement means the request was accepted; it is not proof of
PTY exit or successful graceful termination. The host therefore treats only the
owned PTY's actual exit event as confirmation. On POSIX, unavailable or failed
public control falls back to SIGTERM for that owned handle immediately. A public
request still pending after the first half of the shared grace window also falls
back to SIGTERM, leaving the remainder for an owned exit; without a confirmed
exit by the deadline, the manager escalates with SIGKILL against that same
handle. On Windows no POSIX signal is sent: forced escalation calls the same
public PTY handle's no-argument `kill()` and still waits for its actual exit
event; a shutdown acknowledgement is never exit proof. The host does not scan
for processes or promise to stop arbitrary detached descendants. A forced stop
or a child whose exit could not be confirmed is reported truthfully; do not
assume such a handle has exited. The optional network coordinator closes only
this host's owned local listener, client connections, viewers, and timers that
it actually owns. An unconfirmed local settlement is reported and keeps
agent-directory ownership; shutdown never waits for a remote receipt and never
stops a remote session or remote work. Native Pi configuration, credentials,
conversations, and unknown files are preserved, not removed as part of host
shutdown. Apart from deliberate Saved-file deletion, host settings and sidebar
theme saves, the [host application log](#host-application-log), explicit
network actions that save settings or trust, and the
bounded terminal diagnostics log (written only after a diagnostic, see
[Terminal parser diagnostics](#terminal-parser-diagnostics)), the persistent
roster and ownership record are the only session-host files changed by a normal
run: the roster is republished atomically when rows are created, removed,
renamed, reactivated, or change their native conversation, and this host's
ownership record is removed only after its owned children settled. Unconfirmed
child exit or unavailable settlement evidence keeps the ownership record so a
later host refuses to start until the situation is resolved; forced termination
alone does not retain ownership once exit is confirmed.
