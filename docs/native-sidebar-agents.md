# Native Claude Code and Codex sessions

Guide and reference for the session host's native hosting: real, top-level
interactive **Claude Code** and **Codex CLI** sessions started as sidebar rows
beside the Pi sessions, in the same owning sidebar, over the same owned PTY and
terminal surfaces. It is the published deliverable of
[#277](https://github.com/rfairburn/pi-review-gate/issues/277): how a native row
starts, what the host can honestly display about it, and what stays unknown.
[#903](https://github.com/rfairburn/pi-review-gate/issues/903) makes native sidebar
names follow the provider's current conversation, not the host's row.

Pi stays the default everywhere. Every New-session form still opens on Pi, a
`SessionSpawn` call without `kind` still starts Pi, every existing Pi path is
unchanged, and a native row is always an explicit choice. A hosted row is the operator's own CLI as an ordinary child: the host
owns its process, its input, its size, and its exit, and everything else is what
the provider's own surfaces state. The provider's own startup, authentication,
model behavior, in-pane approvals and resume, and physical-terminal rendering
belong to the provider and are not certified here.

What a hosted row can honestly say about its own provider — busy or at rest, the
current tool type, an observed question request, that provider harness's own
background counts — is observed through the provider's own documented surfaces,
and each field shows an observed value or `unknown`
([Native status observation](#native-status-observation)).

The [Claude Code capabilities](#claude-code-capabilities) and
[Codex CLI capabilities](#codex-cli-capabilities) tables use **Documented** for
what the provider's own official documentation states — a source review at the
pinned versions listed in [Sources](#sources), never observed running —
**Partially documented** where those pages cover only part of it, and **Unknown**
where this host has no documented surface to rely on and infers nothing. Provider
documentation moves quickly, so version-specific detail is a dated snapshot.

Cross-ownership: [Session host](session-host-alpha.md) owns the host contract,
roster, sidebar status rules, and stop ladder;
[Configuration](configuration.md#the-externalagents-catalog) owns the
external-agent catalog; [Security model](security-model.md) owns trust
boundaries; [Development](development.md) owns verification commands.

## What shipped

- One native row is **one real full native interactive session**: the operator's
  own CLI as an ordinary PTY child of the existing host, under the same ownership
  model as a Pi row — one row, one interactive child, one workspace, one frame. A
  hosted Codex row additionally owns one private backend child of its own, created for
  that row and stopped and settled with it
  ([Native status observation](#native-status-observation)). No
  new host-side detector, daemon, service, renderer, SDK client, or headless
  substitute was added: a provider's print or `exec` path drives *its own* thread,
  so running it beside a hosted TUI would be a second conversation rather than
  the same session, and it is never used that way. A hosted Codex row's backend is
  the same provider's own app-server mode started for that row and driven by that
  row's own interactive client — one conversation, not a second client with a thread
  of its own.
- Provider selection is the New-session form's **Provider** line, and it
  **defaults to Pi every time the form opens**; choosing a native provider is
  explicit. The only choices are the three session kinds **Pi**, **Claude Code**, and
  **Codex CLI** — on the terminal sidebar and in the Android application alike — and
  a native kind always means the destination's normal native setup, never a
  configured `externalAgents` worker profile. The offered choices belong to the
  destination on the **Host** line and are filtered by its current availability: the
  kinds this host's own launch probe finds startable when it names **Local**, and
  only what a connected owner's freshly probed catalog reports when it names that
  owner. An offered choice is an observation, not a grant; the destination
  revalidates it at submission. The terminal form opens on **Path**. Lines are drawn
  in the order **Host**, **Provider**, the **Workspace** selector, the workspace
  fields, then **Create session**, and the keyboard ring follows that drawn order:
  `Shift+Tab` from **Path** reaches **Workspace** and **Provider** when drawn, then
  **Host**. By default, `Tab` advances or completes a local path and `Enter` in a
  field moves on; `Enter` on **Create session**, or a click on it, creates the session.
  `Up`/`Down` cycle the focused selector (see [Starting and owning sessions](session-host-alpha.md#starting-and-owning-sessions)).
  Click the **Provider** label to focus it or click its value to cycle.
  The line appears when the host offers native targets, or while the selection
  is anything but a confirmed **Pi**, and the pane has room
  above the path editor. Hidden choices cannot be changed by keyboard or mouse.
- Choosing a native provider for a connected destination needs that owner to advertise
  native kinds, to hold the native owner-create provider, and to describe its catalog as
  freshly probed under `roster-native-availability-v1`. If it does, the form offers
  only its own catalog and one request starts the row there; if it does not — including
  a legacy owner whose configuration-only catalog has unknown availability — no native
  choice is offered for that destination. Whenever what the chosen host offers changes,
  the selection stays if it is still offered, otherwise becomes **Pi** if that host can
  start Pi, and otherwise has to be chosen; the form says so. The product description is
  [Remote native create and provider names](session-host-alpha.md#remote-native-create-and-provider-names).
- The native **Path** field accepts exactly the spellings the Pi workspace path
  already accepts, because both go through the host's one existing resolver: a bare
  `~` or a `~/…` path is the host's own home directory, a relative spelling resolves
  against the process working directory the host was started in, and an absolute
  spelling is used as given. Whatever the spelling, the row and the child are anchored
  at the single canonical real directory. A path that is not a directory, or that
  is missing in **Use existing directory** mode, is refused before anything spawns. No shell is involved, so a `~otheruser`
  form and a `$VAR` form are not expanded here for either backend — that expansion
  stays the invoking shell's job.
- **The provider owns the sidebar name.** A native row shows the observed name of
  its exact current conversation, or `Claude` or `Codex` when no usable name has
  been proved. A saved Claude slot privately remembers the last name its owner
  verified for that exact conversation. Once the resumed row proves the same
  conversation, the owner and authorized paired viewers see that label even if
  no fresh name is observed (see
  [Restart restoration of native rows](#restart-restoration-of-native-rows)).
  There is no host caption, other name history, or fallback to a prompt,
  transcript title, summary, or screen text.

  - **Claude Code:** the only name source for a managed row is
    [`statusLine.session_name`](#native-status-observation) from that run, matched
    to a separately proved root conversation. The host neither rereads transcript
    titles at startup nor watches them for rename updates.
  - **Codex:** the row's own private App Server supplies the thread's user-facing
    name through the same exact-root read that corroborates its workspace. A rename
    notification can trigger a read; it does not supply the label.

  The host accepts an exact, terminal-safe provider name up to 1024 UTF-8 bytes.
  It does not trim or rewrite the provider's name. The published label is a
  display-only projection of at most 256 Unicode code points. It may omit edge
  whitespace that the provider preserves and adds an ellipsis where clipped.
  The sidebar still clips to the space available, and the current
  width recommendation is advisory. A conversation switch or loss of its proof
  clears the previous name. Returning to a conversation reads only fresh provider
  evidence, never a name remembered from the previous visit.
- **`E` follows the provider**, for both local and paired rows. For Claude it opens
  a read-only view of the current name and directs you to use `/rename` inside
  Claude. Escape dismisses the guide like an ordinary sidebar form; there is no
  submit action, SDK rename, or input injection. For an eligible Codex row, `E`
  opens an editor pinned to the current thread on that row's private backend. The
  owner sends one exact-thread rename and confirms it only after a matching
  provider read-back. A changed selection cannot retarget the edit. A possibly
  applied but unconfirmed rename is not automatically retried, and the displayed
  name comes from ordinary provider observation, not the requested text. An
  unavailable placeholder offers neither a rename nor a caption. Pi naming is
  unchanged. See [paired naming](session-host-alpha.md#remote-native-create-and-provider-names)
  for the peer checks.
- A native session — from the New form, a paired owner, `SessionSpawn`, or restart
  restoration — always uses the built-in default target for its backend: the
  `claude` or `codex` command with no host-configured arguments or environment, so
  the provider runs with its own normal configuration. A configured
  [`externalAgents`](configuration.md#the-externalagents-catalog) entry is a
  delegated review/execution worker definition, not a session choice: its adapter,
  `command`, `args`, `env`, role overlays, models, and reasoning settings are
  **never** used for a top-level native session, and they keep configuring delegated
  workers exactly as before. Each new session selects its native kind again: the
  chosen kind's executable, arguments, and environment are never persisted, so a
  later form cannot silently reuse them. The argument guards and the named-profile
  refusal described below remain part of the launcher contract.
- Command discovery is the shared application-command resolver the settings
  availability probe already uses — one filesystem/`PATH`/`PATHEXT`/case contract,
  so neither surface keeps a second detector. One shared resolver is not an
  equivalence guarantee: the probe resolves against the settings process and the
  environment that layer assembles, while a launch anchors a relative spelling
  (`./wrapper`) and relative `PATH` entries to the selected workspace and searches
  only the composed child environment, which never carries the `review` or
  `execution` role overlays. The same configured command can therefore be reported
  available and still resolve to a different file, or to nothing, for the child.
  Within one surface the rules are identical: an explicit path is used exactly as
  given, a bare name is searched in `PATH` order, on Windows a bare name tries
  only native `PATHEXT` suffixes (so the extensionless npm shell shim installed
  beside `codex.cmd` is never selected), and a `.cmd`/`.bat` shim runs through the trusted
  `SystemRoot\System32\cmd.exe` resolved from the **parent** environment only.
  Availability is also not a start: the launch below can still refuse a located
  executable — on its shared-argument guard, a target belonging to the other
  backend, a platform other than macOS, Linux, or Windows, or a `cmd.exe` it
  cannot resolve as trusted.
  **No caller-provided shell command string is ever accepted:**
  the operator supplies an executable and argv, never a complete shell command
  line. Windows batch execution does necessarily go through `cmd.exe`, so one
  command string exists on that path — the host generates it from the resolved
  executable plus the exact argv it would otherwise have spawned, and that
  host-generated string is the only command text `cmd.exe` is ever handed.
- **On Windows a `.cmd`/`.bat` shim is launched as one batch command line, and a
  direct executable never goes through `cmd.exe`.** The batch child is the trusted
  `SystemRoot\System32\cmd.exe` resolved from the **parent** environment, invoked
  as `/d /s /v:off /c "<quoted command text>"`. The pinned PTY spawn has exactly
  two public forms — an argv array it escapes itself per the MSDN command-line
  rules, or one pre-escaped command-line string appended verbatim after the
  program path — and the batch invocation travels **only** in the string form,
  with argv left empty: cmd.exe does not treat a backslash as an escape, so the
  same invocation passed as argv would reach it as `\"` and re-tokenize the line
  against the operator's own arguments. `/v:off` names delayed expansion off
  explicitly, because a machine can turn it on for every `cmd.exe` through its
  Command Processor settings, and then a `!name!` in the operator's own argument
  would expand while the shim forwards `%*`; naming the switch keeps literal
  bangs literal here instead of depending on whose machine this is. A literal `%`
  cannot be *typed* into a `cmd.exe /c` line at all: cmd expands `%NAME%` while it
  **reads** the line, before quoting and tokenization, and neither quoting nor a
  caret suppresses that. Each percent in the batch text is therefore delivered as
  one expansion of an internal carrier variable whose value is exactly `%`, under
  a name already checked free in the environment the child starts with so an
  existing operator variable is never overwritten, and the same line clears that
  carrier with a leading `set "NAME=" &` before the shim runs — and so before the
  CLI process inherits the environment. Percent expansion is a single pass per
  line, which is what makes the quoted text identical to what the shared quoting
  produces for an argument whose percent cmd left alone. No argument is refused,
  expanded, or reclassified to make the batch path work, and
  the shipped launcher's own Pi batch path keeps its previous `/d /s /c` invocation
  unchanged.
  A resolved executable that is not a `.cmd` or `.bat` shim — a direct `.exe`,
  including one configured with a `node wrapper.js` argument prefix — keeps its
  argv array, carries no command line, and the owned PTY handle **is** the CLI
  process, with no batch wrapper between them. POSIX launches are unchanged.
- **A missing binary is a refusal, and so is a shared argument this cannot host**
  — a documented headless or service mode, a permission, tool, sandbox, or
  hook-trust **override** flag, an existing-session attach or startup
  session/resume switch, or a workspace-scope change. The guard matches the
  documented option **name**, so an override flag is refused whatever value it
  carries: a restrictive spelling such as `--permission-mode plan`,
  `--sandbox read-only`, or `--ask-for-approval always` is refused just as a
  bypass is, because the host declines to be the thing that sets or replaces an
  approval posture rather than deciding which posture is safer. Nothing is
  silently stripped, translated, retried without the argument, or replaced with
  another target.
- **A hosted Codex row's interactive client attaches to a private app-server
  backend this host started for that row**, so no host-added `--no-daemon` is
  needed on that route: the client and its backend are the same resolved target,
  and neither one joins or starts the shared background server. A Codex launch this
  host does not front with its own backend keeps `--no-daemon` as its one host-added
  argument, and an operator who configured that flag themselves keeps it either way.
  `--no-alt-screen` is never added, and no approval, sandbox, or headless flag is
  ever added. A New-form Claude row needs no startup title or resume option; a
  restored Claude row gets an exact `--resume` UUID.
  The per-launch [status-observer setup](#native-status-observation) does not edit
  saved configuration. A fresh `SessionSpawn` child also gets that request's
  provider-owned startup title and one generated prompt-file instruction after
  `--`. Claude receives an attached `--name=<title>` option; Codex instead resumes
  the exact new thread that this launch's private backend has created, named, and
  read back. See [Starting and owning sessions](session-host-alpha.md#starting-and-owning-sessions).
- **A configured Codex target whose arguments choose one of the operator's named
  provider profiles is refused clearly, before any process, socket, or file is
  created.** This host does not route profile-scoped provider configuration into the
  separate backend process it owns, so forwarding the choice would leave the
  interactive client on one profile and the process that actually runs hooks and MCP
  servers on another, while dropping it would run the default profile when the
  operator asked for a named one. The refusal carries no profile name, path, or
  argument, and the built-in default target and every explicit target that names no
  profile start normally.
- **The CLI's own configuration and authentication are preserved.** The child
  inherits `HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and provider
  authentication as-is, and nothing is written into the operator's stored Claude or
  Codex settings, hooks, plugins, or trust stores. The status observer reaches the
  provider only through per-session flags — a private temporary file this host
  creates, owns, and cleans up for that one launch, or one added per-session
  configuration entry — and never by editing anything the operator owns; a hosted
  Codex row needs no flag of ours at all, because its observer reads the private
  backend this host started beside that row
  ([Native status observation](#native-status-observation)). The deliberate
  additions to a child environment are `HERDR_ENV=1` on a hosted Codex interactive
  child only, for
  terminal text copy, plus — when status observation is armed for a
  launch — the one provider hook-bootstrap marker described in
  [Native status observation](#native-status-observation). Both are child-only
  ([Launch and ownership rules](#launch-and-ownership-rules)). This is deliberately
  *not* a blanket ban on settings, plugin, or MCP arguments: choosing a settings
  file, an MCP configuration, a plugin directory, or an agent definition is the
  operator configuring the very target they selected, and those arguments are
  forwarded untouched. Only the narrow categories listed above are refused, and they are
  refused by option name — so a permission, tool, or sandbox override flag is
  refused even when its value would make the provider stricter. The inherited
  native configuration stays native: the host neither reads it nor rewrites it.
- **Native state stays in the provider's own state directories.** The host's Pi
  agent directory continues to hold only Pi data plus this host's roster and
  ownership record; a native row contributes no Pi conversation, and the host
  never reads or migrates provider history.
- A native row **does not carry this project's review gate, tool protection, or
  subtask capture/review/landing guarantees**, and is never presented as a
  review-gate-managed worker.
- **A hosted row can report its own foreground status.**
  Where the provider's own documented surface states a fact this host can read —
  through that provider's per-session observer hooks, or through the read-only
  connection to the private backend beside a Codex CLI row — the row's card shows
  it: the agent working or at rest, the current or last
  **tool type**, an observed pending **question request**, and that provider
  harness's own background task and shell counts. A field shows an observed value —
  a `0` only when the source positively reported an empty set — or `unknown`.
  None of it is scraped from the terminal, none of it is this host's own subtask or
  background-shell registry, and none of it weakens a stop confirmation
  ([Native status observation](#native-status-observation)).
- Native rows are created by this host, over the paired owner lanes by a connected
  owner that advertises native kinds, and by a hosted Pi child's `SessionSpawn` with
  `kind` `claude` or `codex` on its own host or an exact paired `host` (see
  [Starting and owning sessions](session-host-alpha.md#starting-and-owning-sessions)
  for its file-backed initial request and title handling). The Saved picker and the
  standalone launchers keep creating Pi sessions and behave exactly as before. A
  native row has no Pi status registration and no Pi conversation, so the Pi
  conversation source families do not apply to it. When both sides negotiated
  the optional `native-input-cli-v1` capability, an authorized and consented viewer's
  keys, canonical mouse packets, and whole pastes are handed to that row's PTY raw,
  exactly as on a Pi row and exactly as the owner's own Main types them, under a
  source-token domain separate
  from both Pi families and the same per-viewer Remote input/copy setting. That is
  terminal-process control only: it is never a claim about provider conversation
  state and no provider-tool behavior is claimed for a native row. Copying text
  **out** uses the same host-side OSC 52 capture and last-input routing as Pi.
  Viewer delivery uses the separate `native-copy-cli-v1` capability on the same
  content lane; see
  [Copying text out of a hosted row](#copying-text-out-of-a-hosted-row).
- A remembered native row keeps its backend and workspace across a host restart
  and is **restored automatically** when its exact conversation can be verified —
  see [Restart restoration of native rows](#restart-restoration-of-native-rows).
  A row that cannot be restored comes back as `<Provider> (unavailable)`. It is never
  restarted as a Pi row or bound to an arbitrary recent provider conversation.

### Restart restoration of native rows

A host restart restores **every** remembered native row automatically, the same way
it restores a remembered Pi conversation: in the remembered mixed order beside Pi rows
and remote cards, with the remembered active row selected unless you already
acted during startup. Each restored row is a **new** process this
host owns, asked to resume exactly one conversation:

- **What is remembered.** For a native row the roster keeps the exact provider
  conversation UUID the row's own run last proved, and the id of the launch target it
  was started with. No executable, argument, environment, or credential is stored. The UUID is the host's private restart identity: it is never a
  Pi conversation id, never shown on a card, and never sent to a paired viewer.
  A prepared Claude row can also keep an opaque launch id; its private bridge
  credentials are stored separately, never in the roster.
  Valid legacy roster slots still open; their `displayName` is ignored and is not
  written back. There is no stored native sidebar name, with one private Claude
  exception: the roster keeps the last title this host verified from a Claude row's
  own `statusLine.session_name`, only beside that slot's exact conversation UUID.
  A restored row starts with the provider label. Once the restored run proves that
  same conversation, a Claude row shows that remembered title until a fresh verified
  title replaces it. Authorized paired viewers receive only the bounded row label
  through the existing roster, without activating the row. The stored title field
  and conversation proof stay private; the title is never a launch argument or a
  diagnostic. It is forgotten when the slot's conversation, target, or workspace
  changes. It cannot recover a
  title that was never verified. Claude gives no distinct deletion signal, so a
  missing or nameless title sample does not erase it. Bounded Claude titles have
  their own byte allowance and do not count against the 1 MiB roster budget.
- **Which target restores it.** A row restores with its backend's built-in default
  target — the same normal native setup a New session uses. A row remembered with
  that default restores with it unchanged. A row remembered with a legacy configured
  worker target (`external:<id>`) is deliberately restored with its **backend's**
  default: a Claude row as base Claude Code and a Codex row as base Codex CLI. This is
  a deliberate compatibility change, not a fallback: the old entry's command,
  arguments, and environment are not looked up or reproduced, and the row is not
  unavailable merely because that worker entry was since removed. Everything that
  identifies the row is still exact — the same provider conversation UUID, recorded
  workspace, roster order, and restoration proof below — and the provider's own
  native permissions apply. A row is never resumed as a fresh conversation or as
  a different kind. No bulk deletion or migration of settings is performed; normal
  row persistence records the selected base target. Worker configuration is not
  rewritten. Any other remembered id stays refused.
- **What is checked before anything starts.** The remembered UUID and target id are
  both present; the backend default it maps to is currently offered by this host;
  the recorded workspace still exists; and this host can start native rows at all.
  The launch then goes through the same launcher as New, with the target named
  explicitly, so a launcher that cannot resume that target exactly (for example a
  Codex row whose backend this host does not own) refuses instead of starting a
  fresh conversation.
- **What proves it.** The resumed run's own provider must still prove the
  conversation: for Claude Code, that run's own root `SessionStart` resuming exactly
  that UUID in the recorded workspace, or the exact live job and managed route
  described below; for an owned Codex row, a read-only check of
  exactly that thread before the interactive TUI starts and then that TUI's own
  resume of the same thread. Until then the row is an ordinary live row whose status
  stays `unknown`. A later conversation change that the same run's own provider
  positively proves replaces the remembered UUID; a positive loss of the proved
  identity, or a loss of the observer that could follow it, forgets it. An ordinary
  exit or stop keeps the last proved UUID.
- **Status after a restore.** A newly resumed Claude Code process gets the same launch
  baseline as a fresh row — agent idle, input `none`, `Ready`, and 0 background
  tasks and 0 shells — once, before any new prompt, as soon as **both** of two facts
  hold, in either order: this host activated the new process it launched for the row,
  and that run's own root `SessionStart` proved the exact conversation as described
  above. No prompt is sent to obtain it. Before that proof, or when the proof is
  missing, names another conversation or workspace, or comes from a child, every
  field stays `unknown`. The baseline describes the new process, not the resumed
  history: earlier transcript rows, summaries, and task records are never read as
  current state. Anything the run reports itself — a prompt, a question, a tool or
  background launch, a membership snapshot, newer root transcript rows, a session
  end, or a hook-lane loss — replaces or withdraws the baseline exactly as on a fresh
  row. The baseline is forfeited, rather than idling the row over something unseen,
  by a hook-lane loss before the proof, by a hook naming the resumed conversation
  that arrives before the proof (it is still not admitted as status), and — when the
  proof comes first — by any hook of the run or any new transcript row between the
  proof and activation. A repeated activation or start notice never re-mints it.
  Each restored row is judged on its own run's evidence only, so two restored Claude
  rows in the same workspace never affect each other. These counts are display
  only: they never become ownership counts or stop/idle authority. A restored owned Codex row
  starts with a fresh native question queue: without contrary live evidence it can
  show `none` before the first prompt; live questions or gaps still mean `pending`
  or `unknown`. Its counts and `Ready` come only from that thread's current complete
  census, exactly as for a fresh row. No input is replayed into a restored
  conversation, and this host does not answer provider authentication, trust, or
  approval prompts. While initial restoration proof is pending, the row stays live,
  selectable, and `unknown`, with no deadline; later status follows the provider's
  actual observations rather than the presence of a prompt alone.
- **What stays unavailable.** A remembered row with no proved UUID — including every
  row remembered before this restoration existed, which is never retrofitted from
  provider history, file times, or names — or with a missing or unmappable target
  id, a backend default this host does not currently offer, a vanished workspace, or
  no native hosting, comes back as the unavailable
  placeholder with a bounded reason, and nothing is started for it. A resume refused
  before it started, or one whose provider exited before proving the conversation,
  stays on its real row as `<Provider> (unavailable)`; that row still owns its resources
  until they settle and is removed only by your deliberate Delete. The remembered
  UUID and target, when present, are kept, so the next restart can try again;
  Delete is the only way to forget the row.
- **Waiting for a conversation Claude still has open.** On Linux, macOS, and
  Windows, an automatic startup restoration whose fresh trusted inventory finds
  its exact remembered conversation still open as an interactive Claude session
  in the same recorded workspace waits instead of failing. The fresh trusted read
  is each platform's own — the POSIX background-job inventory, or the Windows
  same-profile job read — and everything else about the wait is shared: one
  notice, one cadence, one bound, one cancellation. The card keeps its own row,
  id, position, and title and says `waiting to restore` on its status line — not
  `error`, not `<Provider> (unavailable)`, and no claim that the old process is
  gone — with the fixed line `Claude still reports it open` as its own row
  directly under it, drawn collapsed or expanded. This is presentation only: the
  row is still the same manager-owned row with the same launch owner, and nothing
  has been started. The host re-runs its own fresh, trusted inventory read about
  every 5 seconds, one check at a time, for at most about 45 seconds for that row.
  A check that positively reports the conversation closed gives the row the same
  exact `--resume <UUID>` it would otherwise have composed; a check that finds the
  exact attachable job instead goes through the live-attachment admission above,
  with every current route, ownership, and review check still applied — on
  Windows that is the same protected-binding rearm and direct attach a live job
  always gets, and a closed conversation still re-checks its exact saved slot
  before the resume is written. Any other answer — an unavailable, unreadable, or
  unverified inventory, a different workspace, an ambiguity, or the conversation
  still open when the bound is reached — ends the wait with the bounded
  unavailable row and its normal **Retry** below, and never with a resume this
  host cannot prove. Each check re-runs that platform's whole trusted read — the
  exact executable, environment, workspace, and session, and on POSIX the
  executable's observed identity — rather than reusing a cached selection. The
  bound is measured on a monotonic clock: no check is ever started past it, a
  check still running when it is reached is ended, and a check that cannot be
  interrupted still cannot hold the row past the bound — its late answer is not
  acted on. And a delayed answer is admitted as
  freshly as a first one: the exact executable is re-admitted and, on POSIX, the
  saved route the attachment would reuse is read again, so a binding that changed
  while the row waited is refused with nothing written. Only automatic startup
  restoration waits: a deliberate New, a manual **Retry**, a blocked or ambiguous
  restore, Codex, and Pi do not use this Claude inventory wait. Other rows and the whole sidebar keep
  responding while a row waits, and that row's eventual answer changes only its
  own card, never your selection. Quitting the host cancels an outstanding wait
  immediately, and an answer that arrives afterwards starts nothing.
- **Automatic Retry after startup failure.** A saved Pi, Claude, or Codex row
  tries immediately on Linux, macOS, and Windows. If it cannot start and a manual
  **Retry** could safely try that row, the host retries it in the background about
  every 5 seconds inside the same 45-second startup window. It holds up no other
  row and never takes focus or opens the row. The automatic attempts end once the
  session proves its saved conversation, when your own **Retry** starts one, when
  you stop or remove the row, when you typed into the restored session before it
  exited, and at Quit. A conversation that two rows remember is never retried
  automatically. If it cannot recover, manual **Retry** remains.
  Each startup read is judged against what the host observed immediately before
  that read's own spawn, so ordinary churn no longer refuses a saved row: Claude's
  one-time config normalization during the first POSIX inventory is answered by an
  immediate reread. On automatic startup, further changes to the same profile's
  config file alone allow up to three more reads after 0.5, 1, and 2 seconds,
  inside the original deadline and without holding up other rows. A same-profile
  write landing between those commands becomes that read's baseline, and a file written
  beside the executable's path or inside its config directory is not a change —
  only a watched directory's identity, type, both owners, and permissions are
  compared, never its size or timestamps. On macOS the extended ACLs of the
  executable's path are proved once per attempt, each accepted verdict bound to the
  exact object that assessment observed. Accepted residual: an ACL-only change that
  leaves all compared metadata unchanged may wait for the next attempt, and the
  controlled reread refreshes the config file alone. The executable's full
  fingerprint is still checked, the listing is pathname-based rather than an atomic
  binding through exec, and anything else that moves — image, chain, a profile's
  authority, another watched object, or the config during a read — discards it.
- **Resume and Retry.** **Resume** on a stopped Pi, Claude, or Codex card and
  **Retry** on an unavailable one reopen only that card's saved conversation, in
  its original slot and workspace. Another failure keeps the slot and its saved
  conversation and shows the reason on the card. A card whose conversation cannot
  be identified exactly offers neither. Leaving Pi with **Ctrl+D** stops that
  session and keeps its card; it is never restarted automatically. A genuinely
  stopped Claude conversation uses the provider's exact `--resume <UUID>`. The
  same actions are available on a [paired host's card](session-host-alpha.md#resume-and-retry-on-a-paired-hosts-card).
- **Claude Agents-view continuity and live attachment.** These paths are enabled
  on Linux and macOS and for the default direct Claude executable on native
  Windows when the managed lane is active. Press **plain Left in Claude Code**
  to open its Agents view; this is not the Pi sidebar shortcut. Review Gate
  follows only a provider-verified continuation in the same workspace, keeping
  the managed owner without retrying work of uncertain outcome. After a host
  restart, the host can reopen a live Agents-view job only when the provider
  inventory verifies the exact UUID and workspace, the Claude executable is
  trusted, and the original launch's Review Gate bridge is verifiable. Exiting
  the new sidebar attachment does not stop the job. Status comes from the job's
  foreground observations, not a fresh-launch baseline or inferred background
  counts. An already-running job with no verifiable bridge is left alone.
  Ctrl+Z is not forwarded from hosted panes, including on Windows. You can quit
  Review Gate with a live Windows attachment and reopen it later. Quit may report
  that it had to close the owned terminal client forcibly; that does not stop
  the background daemon.
- **Windows validation tradeoff.** Windows relays read the current route from
  the host's private state directory using the seed path in the generated hook
  arguments, without a PowerShell read on each hook. The host uses ordinary
  Claude inventory and the exact saved slot for reattach. It trusts Claude's
  authenticated, session-bound local named-pipe announcement for callbacks; it
  does not independently attest the pipe peer's PID or OS identity. A missing
  or invalid route never falls back to credentials from a previous launch.
- **What this does not add.** In-pane `/resume` remains the provider's own
  feature. An owned Codex row does follow its own in-pane `/new`, `/resume`, or
  `/fork` on the same connection (see
  the owned route below), and a later restart restores the thread it switched to.
- **Runtime qualification.** Linux native-client probes exercised Claude
  Agents-view continuation (2.1.334), live daemon attachment and bridge recovery
  (2.1.335), and Codex startup recovery with a delayed broker or full connection
  slots (0.171.0). On Windows, a live hosted Codex 0.173.0 kept the same thread
  and MCP relay in both startup cases, dispatched no tool call before broker
  readiness, and dispatched one authorized call afterward. A captured callback
  sender declined delivery while the provider was waiting for that approval.
  After a TUI disconnect, a separate probe recovered the exact thread and
  workspace and showed Ready only after fresh provider evidence. A reconnect
  does not clear an approval if its closure was never observed. In the real
  Windows sidebar with Claude Code 2.1.337, an Agents-view continuation retained
  its slot, received one callback and reply in the successor, and reattached to
  the same daemon after restart. Quit closed the attach client without stopping
  that daemon. After the daemon was stopped, Retry following a controlled
  pre-launch refusal resumed the same UUID without replaying the callback.
  These targeted checks do not qualify the full Windows suite or validate macOS
  runtime behavior.

## What the host owns, and what it never infers

- **Supported:** process spawn, addressed keyboard input, resize, the owned stop
  ladder, and the child's exit — and, for a hosted Codex row, that row's own private
  backend child beside it. These are host-owned process facts.
- **Observed where this host armed a provider-side observer and that observer
  reached its source:** the agent's working/rest state, the current or last tool
  **type**, an observed pending question request, and that provider harness's own
  background task and shell counts. Everything the host has
  not observed stays unknown. See
  [Native status observation](#native-status-observation) for what each provider
  documents and for the two answers a field can hold.
- **Never this host's own doing, whatever an observer reports:** a pending native
  **approval** is never answered, resolved, requested, or inferred here — the only
  approval fact a card can ever show is one the provider itself positively stated
  about its own root — and this host's own conservative ownership pair
  (`backgroundTasks` / `backgroundShells`) that gates an idle-only stop or
  removal stays unknown for a hosted provider child. A provider's own task and shell numbers are activity facts about that
  provider's harness; they never enter the ownership channel, so no provider
  reading — including a displayed rest — ever authorizes stopping a
  row that would otherwise require confirmation.
  `Unknown` records that this host observed nothing usable for the field — not
  that the provider has nothing to report. The capability tables below say what
  each provider documents, and where a genuine gap remains.
- The host **never scrapes the terminal** to guess a provider's state, and never
  infers idle from a missing PID, a quiet period, or an output gap. That row's own exit
  event is the settlement witness for its interactive child; a hosted Codex row stays
  unsettled additionally until that row's own private backend and relay have each
  proved their own actual end
  ([Launch and ownership rules](#launch-and-ownership-rules)).
- Stop is an **explicit, confirmed owned stop**: an idle-only stop or removal of a
  native row always requires confirmation, exactly as an unobserved Pi row does.
  A displayed rest on a native card is a foreground display fact about the
  provider's own turn, never the complete-idle proof the stop gate reads; that
  gate keeps requiring this host's own ownership counts to be positively observed
  zeros, which a hosted provider child never reports.
- Within a running host, resume is **in-pane only**, through whatever the provider
  itself offers (for example `/resume` in a running Claude Code session). Pi's
  rename, Saved conversation open, and exited-row resume are unavailable for a native
  row, because they are Pi APIs. The host uses exact native resume only for
  [restart restoration](#restart-restoration-of-native-rows) and to attach the
  Codex TUI to its own newly named `SessionSpawn` thread.

## Claude Code capabilities

| Capability | Evidence | Documented surface |
| --- | --- | --- |
| Startup | Documented | [`claude`](https://code.claude.com/docs/en/cli-reference) in the target directory starts the interactive session, optionally with a first prompt; `--add-dir` extends the working set |
| Workspace and config inheritance | Documented | User, project, project-local, and managed [settings layers](https://code.claude.com/docs/en/settings); [`CLAUDE_CONFIG_DIR`](https://code.claude.com/docs/en/env-vars) relocates the whole configuration directory (default `~/.claude`), so an inherited environment selects the config directory and its stored account state |
| Auth inheritance | Documented | First-launch browser login, `/login`, `claude auth login` and `claude auth logout`, `ANTHROPIC_API_KEY`, and `claude setup-token` for a long-lived token ([Authentication](https://code.claude.com/docs/en/authentication)) |
| Native permissions | Documented | [Permission modes](https://code.claude.com/docs/en/permissions) (Manual default, `acceptEdits`, `plan`, bypass) selectable with `--permission-mode`, evaluated in deny → ask → allow order; administrators can disable the permissive modes. A hosted row never adds one of these: an approval posture is the operator's own choice, not a host default, and a configured target that names the flag is refused whatever value it carries |
| Native questions | Documented | [`AskUserQuestion`](https://code.claude.com/docs/en/tools-reference) multiple-choice questions **stay open until answered** unless `askUserQuestionTimeout` (`60s`, `5m`, `10m`) is set; permission prompts, including plan approval, never auto-resolve on idle |
| Cancel | Documented | [`Esc` interrupts the running turn](https://code.claude.com/docs/en/interactive-mode) and keeps a queued draft; `Ctrl+C` interrupts a running operation or clears input |
| Shutdown | Documented, non-interactive only | `/exit` closes an interactive session. The documented SIGTERM contract (Bash process tree terminated, exit 143) is described for non-interactive runs, so interactive stop and settlement semantics are unverified |
| Resume | Documented | [`claude -c`, `claude -r` with a session id or name, `/resume`, `--fork-session`, `--session-id <UUID>`](https://code.claude.com/docs/en/sessions); not everything is restored — plan mode only under conditions, and a forked process starts without the earlier session's permission grants. A hosted row resumes its own remembered conversation with `--resume <UUID>` or attaches to that conversation's verified live job; it never uses `-c`, a name, or `--fork-session` to choose it |
| Native tasks and subagents | Documented in-client and in-process; **Unknown** as an external read | [`--agents` definitions and the `SubagentStart`, `SubagentStop`, `TaskCreated`, `TaskCompleted` hook events](https://code.claude.com/docs/en/hooks) report transitions. Inside a running session a [mod](https://code.claude.com/docs/en/plugins/mods/reference) can take a live census: `$.agent.list()` "returns this session's subagents and teammates, each with a status of `pending`, `running`, `waiting`, `idle`, `completed`, `failed`, or `killed`", where `waiting` and `idle` need Claude Code v2.1.289 or later. [Agent view](https://code.claude.com/docs/en/agent-view) documents that those subagents and teammates are **not** listed as separate rows there, and no read from outside the running provider process is documented |
| Background shells | Documented in-client; **Unknown** as an external read | [`Ctrl+B`](https://code.claude.com/docs/en/interactive-mode) moves a running Bash command to the background (tmux users press twice); `!` shell mode runs a command directly; `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` turns backgrounding off. A tool hook can see a `Bash` call with `run_in_background: true`, but the running set is listed only in-client with `/tasks`, no completion event is documented, no per-change notification is documented, and no external per-session shell count is documented ([Tools reference](https://code.claude.com/docs/en/tools-reference#background-commands), [PreToolUse input](https://code.claude.com/docs/en/hooks#pretooluse-input)) |
| External current-state read | Used for an exact attached background job; **unverified** for a foreground PTY | [`claude agents --json [--all]`](https://code.claude.com/docs/en/agent-view) is documented as the way to read session state from outside Claude Code — "every live session, plus background sessions that are still working or blocked even when their process has exited" — where entries carry `cwd`, `kind`, and `startedAt`, and a live entry carries `pid`, `status` (`busy`, `waiting`, `idle`) and, while waiting, `waitingFor` naming the cause (permission prompt, question or MCP input request, sandbox request, open dialog). The same page's agent-view list also says an interactive session open in another terminal does not appear until it is backgrounded, and the documented `state` values cover background sessions, so whether a session this host started in its own PTY is listed at all is **unverified** — not documented as impossible |
| Hooks | Documented; **session-scoped observer hooks are armed per launch** | A large [lifecycle event set](https://code.claude.com/docs/en/hooks) (session, prompt, tool, permission, subagent, task, model switch, compaction, session end) with command, HTTP, MCP-tool, prompt, and subagent handlers, restrictable by managed settings. This host arms a read-only subset of those hooks **for one launch of one row**, through that provider's own per-session configuration channel, and it installs nothing into the operator's settings, plugins, or trust store ([Native status observation](#native-status-observation)). With automatic review of Claude Code rows On, a launch also gets blocking `UserPromptSubmit` and `Stop` hooks in one more review-only `--plugin-dir` ([Automatic review of hosted native sessions](review-workflow.md#automatic-review-of-hosted-native-sessions)) |
| Mods (in-process observers) | Documented; **not installed or integrated by this host** | [A mod runs inside Claude Code](https://code.claude.com/docs/en/plugins/mods/reference) and follows its own conversation through [events](https://code.claude.com/docs/en/plugins/mods/events) including `turn.start`, `turn.step`, and `turn.complete`, with API namespaces such as `$.agent.list()`, `$.session` (`id`, `cwd`, `model`, `version`, …), and `$.env.get` / `set`. Running in the provider's own process, it needs no second client, which makes it the closest documented native-UI-preserving bridge; `--plugin-dir` and `--settings` are documented as applying to one session only. This project installs no mod and claims nothing about what any operator's own mod reports; the only things it ever passes through `--plugin-dir` are throwaway hooks-only plugins for one launch — the status observer's and, with automatic review On, a review-only one — with no JavaScript mod, MCP server, tool, command, or skill in them |
| Headless and SDK | Documented, refused for a hosted row | `claude -p` and the Agent SDK drive their own conversation, and a project folder that was never trusted is treated differently there ([permissions](https://code.claude.com/docs/en/permissions)); they are never a substitute for the hosted interactive session, and a configured target that names them is refused |

## Codex CLI capabilities

| Capability | Evidence | Documented surface |
| --- | --- | --- |
| Startup | Documented | [`codex`](https://learn.chatgpt.com/docs/cli/reference) opens the interactive TUI; `--cd`/`-C`, `--add-dir`, `--model`, `--profile`; `--no-daemon` runs the interactive CLI without the shared background server and cannot combine with `--remote` or `codex agents` |
| Config inheritance | Documented | [Documented precedence](https://learn.chatgpt.com/docs/config-file/config-basic) with command-line flags above the project and user `config.toml` layers; an untrusted project skips its project-local configuration layer |
| Auth inheritance | Documented | `codex login` (ChatGPT OAuth, device auth, API key, or an access token piped over stdin), `codex login status` (exit `0` when credentials exist), and `codex logout` ([CLI reference](https://learn.chatgpt.com/docs/cli/reference)) |
| Native permissions | Documented | Two layers — [sandbox mode and approval policy](https://learn.chatgpt.com/docs/agent-approvals-security) (`--sandbox`, `--ask-for-approval`); the Auto preset is workspace write plus `on-request`; destructive app and MCP tool annotations always require approval ([app-server](https://learn.chatgpt.com/docs/app-server)). A hosted row adds neither flag |
| Native questions | **Unknown** in the TUI; Documented for app-server | No TUI multiple-choice question tool is documented. [app-server](https://learn.chatgpt.com/docs/app-server) exposes `item/tool/requestUserInput` (experimental: 1–3 short questions, optional free-form option) and MCP elicitation |
| Cancel | Partially documented | `interrupt_turn` is a configurable [`tui.keymap` chat action](https://learn.chatgpt.com/docs/config-file/config-basic); its default binding was not confirmed in the reviewed pages |
| Shutdown | Documented | `Ctrl+C` or `/exit` closes the session ([CLI reference](https://learn.chatgpt.com/docs/cli/reference)); an `Interrupt` hook event fires when a turn is interrupted ([hooks](https://learn.chatgpt.com/docs/hooks)) |
| Resume | Documented | [`codex resume` (by id or name, `--last`, `--all`) and `codex fork`](https://learn.chatgpt.com/docs/cli/reference); `--worktree` cannot combine with resume. A hosted row uses `resume` with an exact thread id for [restart restoration](#restart-restoration-of-native-rows) or to attach to the new thread named for `SessionSpawn`. The host never uses a name, `--last`, `--all`, or `fork` to select a thread |
| Native tasks and subagents | Documented in-client; **Unknown** as an external read | [Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents): `agents.enabled` defaults to `true`, built-ins are `default`, `worker`, and `explorer`, and custom agents are TOML files under `~/.codex/agents/` or project `.codex/agents/`; `SubagentStart` and `SubagentStop` [hook events](https://learn.chatgpt.com/docs/hooks) exist. No programmatic current-state census for an ordinary hosted TUI session was established by this source review; on the owned route the backend beside the row is this host's own, and that provider's documented descendant-thread listing is what the task figure reads |
| Background shells | Documented in-client; observed through the **owned** app-server census | [`/ps` lists background terminals, and `/stop` (alias `/clean`) stops them](https://learn.chatgpt.com/docs/cli/slash-commands). For unified-exec commands, `write_stdin` may collect a result and deliver the original command's `PostToolUse` after exit ([hooks](https://learn.chatgpt.com/docs/hooks)). An outstanding command ID or result is not evidence of a live terminal. App-server `thread/backgroundTerminals/list`, `/terminate`, and `/clean` are experimental and require the `experimentalApi` capability. The host uses only the list method against its own backend for this count; an incomplete or refused census is `unknown`, never a zero. The host does not use `thread/shellCommand` and has no count source for commands outside the owned census |
| External current-state read | Documented for an app-server client; **Unknown** for a session this host does not own the backend of | [`thread/read` and `thread/list` report runtime status, and `thread/status/changed` notifies with e.g. `status.type: "active"` and `activeFlags: ["waitingOnApproval"]`](https://learn.chatgpt.com/docs/app-server). On the owned route this host holds the backend and reads those methods read-only against its own endpoint; whether a second app-server client could observe a thread owned by some other, provider-started session is unverified and never relied on |
| Hooks | Documented; **on the owned Codex route this host arms only the opt-in review hooks** | [Lifecycle events](https://learn.chatgpt.com/docs/hooks) covering session start and end, prompt submit, tool pre and post, permission request, subagent start and stop, compaction, model request, stop, and interrupt. Hooks belong to the CLI itself, so they apply to an interactive row with no app-server connection — real transition signals, and still no current-state census; non-managed hooks must be reviewed and trusted by hash before running (`/hooks`). For a hosted Codex row this host prepares no observer hook of its own, because the read-only connection to the backend it owns is that row's metadata channel; every hook, override, and flag the operator wrote is still composed unchanged for both children. With automatic review of Codex rows On, the backend alone also gets `-c hooks.UserPromptSubmit` and `-c hooks.Stop` entries that run a stable script in this host's state directory; Codex's own one-time hook trust stays in front of them, and an operator override of the same paths means no review for that row ([Automatic review of hosted native sessions](review-workflow.md#automatic-review-of-hosted-native-sessions)). On a Codex launch this host does not front with its own backend it adds at most one per-launch `hooks.SessionStart` entry and only where it conflicts with nothing the operator wrote; it writes no hook file, no `hooks.state` trust record, and no bypass, and the provider's own review-and-trust step stays in front of it ([Native status observation](#native-status-observation)) |
| app-server | Documented, experimental | JSON-RPC over stdio by default; the WebSocket transport is documented as experimental and unsupported, and status-reading methods can be gated behind the `experimentalApi` capability. The owned Codex route uses that WebSocket transport against the backend this host owns, and a method the backend declines simply leaves that field `unknown` |

## Native status observation

A hosted row can say more than "I own this process". This section states exactly
what this host observes, how it reaches the host, and what each answer means.
Everything here is source-derived: the host reads the provider's own documented
hook, status-line, persisted-record, and App Server surfaces and states nothing
it did not observe.

**One shared card.** The same shared sidebar components
draw a native row locally and a native row the operator sees through a paired
owner: the agent state, the current or last tool **type**, the existing
`Working` / `Ready` activity wording, a
pending-**question-request** indication where the host actually observed one —
never an invented counter of something else — and that provider harness's own
background task and shell numbers. Every
field holds one of two answers:

- a **real observation** — and a `0` only when the source positively reported an
  empty set for that category;
- **`unknown`** — a value that failed, was
  unverified, was never observed, or was withdrawn after a gap.

`unknown` is never rendered as a zero or as rest, and a value that simply went
missing stays `unknown` rather than being relabelled.

**Native harness jobs are not this host's jobs.** A provider's own subtasks and
background shells are that provider's harness work. They are never this host's
subtask registry or its background-shell registry, and a provider number never
enters the conservative `backgroundTasks` / `backgroundShells` ownership channel
that gates a stop. A displayed `Ready` never
becomes idle-only stop authority: the stop and remove gate keeps requiring this
host's own ownership counts to be positively observed zeros, which a hosted
provider child never reports. A displayed foreground rest is a display fact about
the provider's turn, not complete idle proof.

**How an observation reaches the host (the hook lane).** The provider's own
command hook runs a short-lived bounded relay: it connects to the **existing**
authenticated local status broker, authenticates with a token issued for that one
owned launch, sends exactly one bounded event — or one closed failure reason —
reads one fixed-size acknowledgement, and closes. That native family owns its own
registration keys, lifetime, and bounds; it never becomes a Pi reporter, never
mints or impersonates a Pi bootstrap, broker namespace, or native conversation
tuple, and it carries no Pi command authority. Each observation is bound to one
exact row and one exact child-process incarnation. A retired capture generation
can write nothing further; recoverable source gaps withdraw observations to unknown
under the source's own stale-read fences.

The observer is armed **per launch**. A fresh child-only
`PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP` environment entry carries that launch's
bootstrap, so no token ever appears in provider hook command text — which is also
what lets one host's generated hook command stay byte-identical from row to row.
Only selected event metadata and one validated native count projection cross the
wire: no question text, answers, prompt text, tool arguments, tool results,
transcript lines, or terminal output are relayed, logged, or broadcast. Separately,
the owner **does** read bounded bytes from the exact provider-named JSONL file:
Claude's native transcript or Codex's root-thread rollout. It parses status metadata
without keeping a transcript history or logging or broadcasting record text;
this is not a claim that no transcript is read.
There is no `HOME` or history scan, no session-directory search, no global
clipboard watch, no raw recording, no extra service, and no replacement
conversation; the hook lane itself adds no listener and no port.

**Claude's name and model are display-only observations.** The per-launch
[`statusLine` command](https://code.claude.com/docs/en/statusline) relays only the
callback's `session_id` and optional `session_name` and `model.id` over the same
local authenticated broker. The launch and root lifecycle proof bind a sample to
that exact row, process, and conversation visit; the sample cannot prove a
conversation, alter activity, or grant input authority. A matching callback
without `session_name` clears the live observed name. An unusable name leaves
an already displayed title unchanged and still lets the model update or clear.
Before the host proves the conversation, it retains only the newest sample,
so an unusable name can replace an earlier pending name. Stale or foreign
samples do not supply a name. With no live name, the owner's card and an
authorized paired viewer's card show the saved slot's last verified display
label only once the row proves that same conversation, if one was recorded,
else `Claude`. If the provider does not deliver a
usable callback, there is no transcript or screen fallback.

**How an owned Codex row's observations reach the host.** A hosted Codex row gets a
private app-server backend of its own. This host starts one backend child for that
row on numeric IPv4 loopback with an operating-system-chosen ephemeral port,
authenticated by one fresh capability token of which only the SHA-256 digest ever
reaches that child's generated arguments, and the interactive client is launched
with the provider's own remote-connection arguments pointed at a private relay this
host owns in front of that backend. The relay is an opaque byte forwarder with a
read-only frame tap: the genuine client's handshake and frames are copied unchanged
in both directions under real backpressure — the one rewrite is the `Host` header,
which has to name the backend it dials — and the relay originates no
application-layer byte ever, so it never subscribes, starts, resumes, forks, retries,
answers, or approves anything, and a second concurrent client is refused. Its tap
emits only a closed set of metadata projections — opaque ids, closed enums,
booleans, and counts — never a prompt, command, output, question, option, answer,
path, model text, or error message. It separately keeps the selected thread's
model ID for authorized peer discovery. The row's five sidebar categories come from
one read-only connection to that same backend, which reads status and the provider's
own censuses and never replies to a provider request; a pending approval or question
stays in the provider's own UI. The backend child inherits the same native
configuration, `CODEX_HOME`, and authentication the interactive client does, and
nothing is written into provider settings, trust stores, or credential files. Two
loopback sockets exist for such a row — the backend's listener and the relay's — and
both are private, ephemeral, and owned by that row alone.

The status connection stays read-only, and the relay only forwards the TUI's
traffic. `SessionSpawn` uses a separate bounded connector to create, name, and
read back its new thread before the TUI attaches. The Codex `E` editor uses a
separate exact-thread write transport, with verification on the ordinary read lane.
Neither path sends a turn or answers a provider request.

On [restart restoration](#restart-restoration-of-native-rows) and on named
`SessionSpawn`, the TUI's exact resume of the thread verified before launch stands
in for the thread start below. An ordinary fresh start from New is proved
in order: the backend's loaded-thread census was empty before anything attached, one
genuine provider-client `initialize` established the connection, and exactly one
initial non-helper, parentless, non-ephemeral thread start named the candidate. Those
three facts are the fresh candidate: the read-only observer starts on that one thread
before any prompt, so a freshly launched, still unprompted row can show `idle`,
`input none`, `0` tasks, `0` shells, and `Ready` — but only once the provider's own
complete read of that thread reports it idle, its sub-agent census is complete and
empty, its background-terminal census is complete and empty, and no question of its
own is waiting. A launch default, a quiet period, or the empty-backend census alone
never produces any of those values, and a failed or unfinished read leaves its own
field `unknown`. That same connection's own first successful turn start must then
name the same thread, which binds it as the root on the same read-only connection
with no new dial; a status read that may predate that turn is discarded and re-read
rather than allowed to show a stale `Ready` over the new work. Until the fresh
candidate holds, the row publishes `unknown` — not rest, not a zero, and not a
declaration that Codex cannot report it — and the interactive session stays fully
usable, because this route never waits on a provider session-start hook that itself
only fires on a first turn. A consumer that attaches later is handed the current
closed state, never a replay of the frames that produced it. A root the operator
moves to with the TUI's own `/new`, an exact `/resume`, or `/fork` on the same
connection is followed instead: the row shows `unknown` at once, then the new thread
gets the same proof the first one got — its own read-only census and workspace
match, and its first own turn to bind it. A side thread, a resume the source cannot
match exactly, or a new connection sits outside that proof, so the source withdraws
to `unknown` rather than carrying a stale scope or guessing a replacement; the
provider's own UI and transport keep working exactly as before, and nothing here
needs a provider patch. Retiring that observer closes only its own read-only
connection, its watcher, and its timers: the relay keeps forwarding, and the owner's
stop of the row's own resources stays exactly as truthful as it was.

**There is no liveness proof.** If the provider never runs the hook, or the relay
never reaches the broker, nothing is reported to the row: no heartbeat, no queue,
no retry, no replay. Fields stay unknown until observed and are withdrawn when their own
source fails; a transcript-only failure does not erase a hook-reported count.
No promise is made that every missed hook is detected.

**A cancelled hook that never delivers changes nothing.** Claude Code cancels
in-flight command hooks when the operator presses Escape, or when a hook outlives
its own timeout, by terminating the hook process. If termination prevents a
complete frame from reaching the broker, the relay makes no status update of its
own: the background task and shell counts keep their last published values. If
the relay already wrote a complete frame, the broker can still process it after
the relay exits, and a later kill cannot undo an update already made. If the
interrupted turn delivers no list, the next admitted `Stop` or `SubagentStop`
with a complete, valid `background_tasks` list refreshes the counts under the
rules below. Reported delivery losses remain fail-closed:

- a closed failure reason the relay reported without a refused boundary, or the
  broker's own `delivery-refused`, withdraws the whole hook lane to `unknown`;
- a `background-snapshot-rejected` that carries its refused boundary withdraws
  only what that boundary covered, as described below.

Genuine holes in the ledger withdraw exactly as described below.

**Claude Code: what the observer states.** The armed event set is `SessionStart`,
`SessionEnd`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
`PostToolUseFailure`, `PreCompact`, `Stop`, `StopFailure`, `SubagentStart`, and
`SubagentStop`, plus `Interrupt` on Claude Code 2.1.335 or later.

- A question is a **request lifecycle**: a `PreToolUse` for the question tool
  opens a request and a matching `Post*` closes it. `Pre` means a question was
  *requested* — it is not proof that a human-visible dialog was painted or that
  anything was answered. `input pending` reflects open observed requests; a
  genuine root `SessionStart` establishes the empty request baseline, so input is
  `none` before the first question and remains so through ordinary work. A matching
  close (including a persisted result for the root request) settles that request
  alone. A confirmed root turn end or the next accepted root prompt can repair a
  gap in root question coverage without resetting the conversation. Neither event
  settles a subagent's question or certifies an unreadable subagent census. A gap
  attributable to a named child clears on that child's definitively established
  execution end, not on `SubagentStop` alone or on another child's end. A gap that
  cannot be attributed to a child is not cleared by any one child's end.
  Claude records the message that asked a root question after the request's hook,
  one row per block. While that question is open, those rows leave the status
  alone, so a close returns the row to running. Model output after a confirmed
  blocked `Stop` still ends the wait, because that turn is going on. A new root
  prompt in the transcript that no hook reported makes the foreground `unknown`.
- Tool activity is **type-only**: the current or last tool TYPE label, or
  `Working` / `Ready`. Arguments, results, and question content never enter state.
- A turn is **at rest** only from the positively bound, persisted **root**
  `stop_hook_summary` record, which the provider writes after every `Stop` hook
  has answered. This host's own `Stop` callback is never sufficient, because
  another operator's `Stop` hook can block and continue the same turn. That is why
  a `Stop` this host cannot prove final also never forces an observed foreground
  away: where a root turn was positively observed running, that running state and
  its tool type stand through the unproven boundary. A persisted summary that
  positively reports a block without a failed hook (including an automatic review
  that sent a verdict back to the model) confirms continuation, not completion:
  the observed foreground and input stay known. The next clean, bound Stop can
  show `Ready`, and the card shows `Claude idle` and `input none` once input is
  definitively clear. A failed or inconclusive root summary withdraws only the
  root facts it calls into question. A non-root summary makes no claim about the
  root. Trailing assistant and tool-result rows before a terminal summary belong
  to the finishing turn; newer work after that terminal boundary can withdraw
  its Ready claim.
- **`/resume` or `/branch` typed in a live row** ends one conversation and starts
  another in the same Claude process. If the agent was `idle` with input `none`,
  both stay that way across the switch, before any new prompt. If it was running,
  waiting, or `unknown`, the switch does not make it idle, and the agent stays
  `unknown` until the next prompt or turn end proves otherwise. The earlier history
  is never read as current activity, and neither is the placeholder reply Claude
  adds when it reopens a conversation that was interrupted. If Claude's start notice
  for the new conversation is lost, the next prompt, root tool use, turn end, or
  question the host sees ends the claim. Agent and input both become `unknown` and
  stay so until Claude reports another start.
- A transcript row belongs to the conversation its `sessionId` names. Claude also
  writes `session_id`, which keeps naming the session the process was launched with
  after `/resume`, `/clear`, or `/branch`. The host uses it only on a row that has no
  `sessionId`.
- An **interrupted turn** sends `Interrupt` instead of `Stop`. The event must name
  this run's root session and the interrupted prompt. The observer checks the
  bound transcript for newer work. With none, the card shows `Claude idle`; when a
  message the host saw being queued starts instead, it shows running (Claude may
  write that message just after the event, so `idle` can appear briefly first); if
  the newer work is unexplained or the file cannot be read, the foreground is
  `unknown`. A
  delayed event cannot clear a newer turn, and late hooks of the interrupted
  prompt cannot revive it. Background counts and a subagent's pending question
  are unchanged. Interrupting an automatic review is never a pass: the review
  stays pending for the next `Stop`.

  Two cases still have no usable evidence. Claude sends nothing when Escape
  cancels a prompt while its `UserPromptSubmit` hooks are still running, so the
  row can show running until the next prompt. Builds before 2.1.335 never send
  `Interrupt`, so an interrupted row there keeps its last state, or shows
  `unknown` after an interrupted `Stop`, until the next turn. Neither is guessed
  from the keystroke or from silence.
- **A local command** such as `/effort`, `/model`, or `/mcp` runs inside Claude
  Code without starting a turn. Claude sends no hook for it but still records it as
  user rows in the transcript. The observer recognizes those rows by their markers,
  never by their text: a harness notice, then rows marked `local` with the same
  prompt id and no turn origin. They leave the status as it was, so an idle row
  stays idle, and an `unknown` one is not made idle. `/clear` starts a new
  conversation and records itself there the same way, with no prompt id on any of
  its rows. A `!` shell command has no such notice and can start a turn, so it still
  counts as new work, as does any row whose markers do not match. If observation
  starts partway through a command's rows, the status can become `unknown`, never
  `idle`.
- **Automatic compaction** can carry an already-known idle or running foreground
  (and its activity label) through the same root session's `SessionStart(source:
  compact)`. This needs a matching `PreCompact(trigger: auto)` on the same bound
  transcript with unchanged file identity and no observed truncation. The observer
  recognizes the transcript-only summary only after that pair and the matching
  automatic compact boundary; it still reads intervening records, including any
  genuine newer prompt. Manual, missing, or unmatched proof does not preserve the
  claim, and a source gap cannot restore it. This is observation only: `PreCompact`
  carries only the existing bounded metadata and the `auto`/`manual` trigger.
  Compaction neither proves a turn ended nor carries a stopped-on-input claim.
  Claude also compacts an idle conversation shortly before its prompt cache expires,
  under a prompt id no prompt hook reported. The finished turn's id does not have to
  match it, so the row stays idle. A running turn's compaction must not name another
  prompt.
  If the transcript shows a newer prompt that the hook observer missed, an
  ordered `Stop` summary alone cannot identify the turn that ended. The next
  accepted prompt re-establishes the binding for terminal confirmation.
- `bg tasks` and `shells` count the background work this Claude process is known to
  be running, whoever started it: the main conversation, a subagent, or an agent's
  own agent. The host keeps one set of that work, and three things change it:
  - **A start.** A successful Bash or PowerShell result with a background ID adds a
    shell. A Monitor adds **one task**, not another shell. An agent adds one task when
    it starts. A Monitor's first output, or a recorded agent launch, counts even if it
    arrives before its launch hook.
  - **An end.** Claude records in the transcript when a task completes, fails, or is
    stopped, and when a Monitor expires, is stopped, or loses the WebSocket it
    watched. A successful `TaskStop`, by the main conversation or a subagent, ends the
    local work it names. That reflects Claude's task list, not proof that the process
    or its descendants have exited. An end for work the host never saw start changes
    nothing, since that work was never counted.
  - **A complete list.** Claude sends a list of all running work in the session each
    time a turn ends, the main conversation's (`Stop`) or a subagent's
    (`SubagentStop`). The list replaces everything the host recorded before it. This
    corrects whatever was missed. An empty list is a real zero.
- Hooks from different agents can arrive out of order. The host therefore lets a list
  end only work it had recorded by that agent's previous hook. Newer work stays until
  the next list. A list from an agent the host never heard from, such as one of
  Claude's own helpers, can add work and end an `unknown`, but it ends no work.
- Claude's list leaves out an agent that has finished its turn and waits for its own
  background work, and an agent running in the foreground. The host keeps counting
  both. An agent leaves the count when its own completion is recorded after a turn
  that left nothing running, or when Claude records that it failed or was stopped. It
  also leaves when a list shows that neither the agent nor anything it could be waiting
  for is running. An agent that was waiting stays for the first such list, since the end
  of its work is about to wake it, and leaves at the next. If an agent continues after
  all, its next hook counts it again. An agent does not wait for its own agent once that
  one is waiting too, because Claude tells it at once. An agent that appears in both
  places is one task, and a shell it started stays a shell.
- A Monitor's output and Claude's own notice that the Monitor ended arrive in the same
  kind of record. The host takes a last line in the exact form of Claude's notice as
  the end, and anything else as output. A command that prints such a line itself makes
  the task count one too low until a later list.
- Work belongs to the process, not to one conversation. `/clear`, `/resume`, `/branch`,
  and compaction leave it running, so the counts carry over. They end with the process.
- A count shows `unknown` only when work may have been missed and no complete list has
  arrived since. This happens:
  - in a session the host did not start, until its first list;
  - after a lost or refused hook, or a list the host could not read;
  - after part of the transcript could not be read while work was running;
  - when there is more work than the host tracks, or work it cannot identify;
  - when the process exits with work still running.

  The next complete list ends all of these, for both counts. A late update, ordinary
  foreground work, and an open question with its follow-ups are not losses, and the
  counts stay as they are. A loss that concerns only one count leaves the other alone,
  and nothing running means there was no end to miss, so a transcript loss leaves
  exact zeros in place. An agent that started while hooks were being lost, and that is
  waiting for its own work when the list arrives, is missing until it continues.
- If a root `Stop` carries totals but no list the host can use, the totals stand as
  **last reported** until something starts or ends. A count whose totals disagree with
  the known set becomes `unknown` instead.
- The counts are **advisory display only**. They are never this host's
  `backgroundTasks` / `backgroundShells`, never ownership, and never stop or idle
  authority. The host never works them out from process counts, activity, or
  quietness.
- When Claude is creating a workspace, the observer can wait for the project
  directory as well as the file. It reads complete records up to the existing
  1 MiB window, including large foreground tool results. Unread bytes are still
  a gap. A matched automatic compaction on the same file keeps nonempty
  membership under observation from the last scanned position; it does not
  carry old question answers into the new scope.
- When Claude's transcript watcher fails, the host has missed an update, not lost
  records. If the same file still holds everything already read, the host watches it
  again and reads on from the same position, keeping the counts meanwhile. A
  replaced, truncated, or unreadable transcript is still a loss, and so is a watcher
  that fails again before any new record was read, while Claude is compacting
  automatically, or after an earlier loss until new root work or a confirmed turn
  end. The host does not guess counts or skip records to recover.
- When a published count becomes `unknown`, the host records why in its private
  [diagnostics log](session-host-alpha.md#terminal-parser-diagnostics): which counts, and
  one fixed reason code.
- Arming uses Claude's per-session settings. When the launch arguments carry no
  `--settings` option, the host adds one private `--settings` file for observer
  hooks. On macOS and Linux that file also contains the managed `statusLine`
  command for name observation. The Windows candidate stages it only when the
  resolved Node and relay paths can be represented literally for both of Claude's
  documented shell modes (Git Bash and Windows PowerShell). It invokes the
  absolute Node executable directly, with no PowerShell text pipeline; otherwise
  the file contains hooks only. Native shell qualification (including exact UTF-8
  stdin in System32 Windows PowerShell 5.1 and Git Bash) and real Windows Claude
  validation of the startup title and manual `/rename` are still pending.
  When staged, the command can replace the **effective status line for that
  process**; it does not merge, run, or rewrite an existing status-line command.
  `Interrupt` is armed beside that file through a session-scoped, hooks-only
  `--plugin-dir`, because Claude Code 2.1.334 stops at a startup warning for an
  event it does not know in a settings file but ignores one in a plugin.
  When the operator already supplies a `--settings` option, the host adds no
  second one. That same `--plugin-dir` then carries every hook — no status
  line and no name observation from that route. A token after `--` is prompt
  text, not a settings conflict. Nothing is installed or written into
  global or project settings, no folder is auto-trusted, and no permission
  posture is overridden. Provider policy and trust still apply, including
  workspace trust, plugin restrictions, and `disableAllHooks` for the hooks.
  A missing callback leaves the provider label in place, or the saved slot's
  last verified name once root proof matches that exact conversation; missing
  root proof always leaves the provider label.

**Codex: what the observer states.** A hosted Codex row on the shipped route is
observed through the read-only connection to its own private backend described
above, and for such a launch this host prepares **no** observer hook of its own:
neither child's real arguments or environment carry an observer hook instruction,
marker, or staged artifact from us, while every hook, configuration override, and
flag the operator wrote is composed unchanged for both children. The opt-in
automatic review hooks are separate: when they are armed they reach the backend
child only, with their own marker
([Automatic review of hosted native sessions](review-workflow.md#automatic-review-of-hosted-native-sessions)). The arming below is what a
Codex launch this host does not front with its own backend uses: one
`-c hooks.SessionStart=[…]` entry, and only when the operator writes no
conflicting `hooks` or `hooks.SessionStart` override in real option position —
same-layer paths are last-wins, so adding one there would replace theirs. An
existing override is preserved untouched and that row's fields
simply stay unknown. File-based hook layers from other sources stay additive; this
host writes no hook file, no `hooks.state` trust record, no self-trust, and no
bypass, so the provider's own review-and-trust step still runs in front of it.
The generated command is stable across rows of one host; a changed package path
or command can need the operator's approval again. Nothing here edits the
operator's trust store.

On the hook and rollout lane:

- Agent turn state and tool activity come from the **exact owned root thread's**
  durable rollout records — `task_started`, `task_complete`, `turn_aborted`, and
  persisted tool items — read together with that run's own hook metadata.
  Descendant-scoped events and nested turns never act as root authority.
- Activity is likewise **type-only**, from a closed label set — an exec, an edit, an
  MCP tool, a web search, an image view, a read, a sub-agent, or a plain tool.
  A question or permission tool contributes **no line at all**, so nothing in the
  activity row can imply pending input — while that scoped tool attempt still counts
  as processing evidence for the foreground. After a gap, a fresh, bound root
  tool hook that proves a tool type restores its line without waiting for another
  rollout record.
- A raw hook `Stop` (or a notification) is **never** a terminal: a blocking
  `Stop` hook continues the same turn, so the durable terminal in the rollout is
  the only rest witness, and it grants rest once, for the held turn only.
- Questions and approvals stay in Codex's own UI, and nothing on the card stands
  in for them.

On the owned lane, once that row's own fresh candidate is proved, all five categories come
from the read-only connection to the backend this host owns. The two lanes never
blend: a row switches at most once, when its own owned-backend capability arrives,
and a later observation loss publishes `unknown` rather than restoring the retired
lane or guessing a value.

- **Agent and activity** come from that root's live provider status — an idle root is
  a real rest, an active root with no flags is real work — with the current or last
  tool TYPE attributed only to the bound root's current turn, so a helper or child
  thread is never labelled as the root's tool and an older turn's completion is
  rejected. A tool completion is never presented as rest.
- **Input** is `pending` when the provider's own waiting-for-approval or
  waiting-for-user-input flag is set on that root, or when one of that root's own
  asynchronous questions is still unanswered. It is `none` when both are
  positively known to be clear or the display-only exception below applies, and
  `unknown` otherwise. This host never answers or forwards either kind. A
  descendant's own pending prompt, or a helper thread's question, never changes
  the root's agent or input axes. Once the root
  facts needed for a status update are proved, an independent foreground or
  input update, including a fresh bound tool type or its clear, need not wait
  for another background census. Only the last committed counts accompany it.
- **Asynchronous questions** are not provider requests and raise no status flag, so
  the relay's tap tracks them. It records only the asking item's id, its thread and
  turn, and how many questions it asked; no question, option, or answer text is kept.
  A question counts from the moment the provider completes the message that asks it.
  It stays `pending` while the question queue is collapsed or expanded in the
  provider's UI, while focus moves, while tools complete, and while the root keeps
  working — the agent line can read running at the same time. It clears only when
  the backend commits that thread's native reply naming that exact question. In a
  multi-question set, each answer clears only its own question. The relay does not
  treat the provider client's own answer submission, or the backend acknowledging or
  rejecting it, as that commit. Sending an
  ordinary new prompt from that same provider client makes the provider's UI drop its
  unanswered questions. A question can still be on its way to the UI when that
  happens, though, so the row cannot prove which ones were dropped. When the relay
  sees that client's own ordinary prompt for the root, earlier questions become
  uncertain. For an ordinary reply sent into the same running turn, the sidebar
  assumes the client dismissed all that turn's earlier questions and shows
  `input none` when no other input is pending or uncertain. That assumption is
  neither a structured answer nor proof for sending messages or idle-only actions. A newer question or an approval still
  shows `pending`. A helper's prompt, a prompt on another thread or
  connection, or the backend echoing a user message clears nothing. The provider's
  UI drops its whole remaining queue when that thread's current live turn ends. A
  confirmed current turn end clears the row's queue. If the provider started the
  turn on a bound fresh thread without a TUI start response, observing its live
  start and matching end retires that turn's questions only. Neither case answers
  a question or clears an approval. Repeated or late copies of a question never
  bring it back. If a user message could not be read in full, or a reply naming a
  question carried no thread, the
  questions it might have answered become uncertain in the same way. Input reads
  `unknown`, not `none`, and the other fields keep their values. This uncertainty is
  limited to the named questions and can be recovered: as soon as the backend commits
  replies naming all of them, input returns to `none` without waiting for the turn to
  end. If a question message itself could not be read in full, the row cannot see
  which questions it asked, so no reply to a different question can prove `none`. A
  reply to that whole message resolves it, and so does a later complete copy of the
  same message while its turn is still current. Otherwise the gap stays until the
  current live turn ends. A turn end is one way to recover, not the only one. A fresh
  question or the provider's current waiting flag can independently prove `pending`
  in the meantime. Whether a reply is visible before the backend commits it depends
  on the provider's own queueing, so the row waits for the committed reply.
- **Tasks** count this row's own currently-active native sub-agents, and **shells**
  come from the provider's complete background-terminal census for the bound root and
  every proven descendant, deduplicated across pages and threads. A census publishes
  only when it finished collecting: a refused, truncated, contradictory, or unfinished
  walk withdraws its own axis to `unknown` rather than publishing a smaller number,
  while an authoritative empty page is a real `0`. Bounds on how much provider traffic
  one scheduling step may issue never shrink what a healthy row is allowed to report.

**What a paired viewer sees.** A paired viewer sees the same card. The owner's
observed status facts travel to an authorized viewer in the roster row fields the
roster already carried, under the existing pairing, consent, and per-viewer
settings, and nothing a viewer holds changes what the owner reports or how a
field is drawn.

**What is staged, and when it goes away.** The Claude routes stage their artifacts
in a freshly created private temporary directory this host owns (directories
`0700`, files `0600`, exclusive creation, never inside a workspace); the Codex
route stages no file at all. Cleanup removes only the exact entries that one
preparation created, and only where each is still the object it created — same device
and inode, of the expected kind, checked without following a link, under a recorded
root and ancestry that still carry the identities they were created with; an
unprovable or changed ancestor fails closed, a symlink standing where a recorded
directory was is another object so nothing below it is removed through it, and a
directory now holding an entry this preparation never created is not removed and
keeps it. Artifact cleanup does not read or digest contents, so an in-place edit of a created
file keeps its identity and goes with the rest, and nothing is swept or deleted
recursively. The lease is released only after the provider source and the row's
actual PTY have settled.

## What a sidebar row shows

The sidebar rules apply unchanged: an unobserved field stays `unknown`, never
idle and never zero, and that row's own exit is the settlement witness for its
interactive child — a hosted Codex row additionally waits on its own backend and
relay proving their actual end
([Sidebar status and activity](session-host-alpha.md#sidebar-status-and-activity)).
Where this host armed a provider-side observer for a row and that observer reached
its source, some of those fields are **observed**; an observer that armed but never
reached the provider, or that lost its source, leaves the field `unknown`. Every
`unknown` below still means this host observed nothing usable — not that the
provider documents nothing. The capability tables above say what each provider
does document, and the "Current state versus events, and freshness" paragraph
below names the gaps that survive any observer.

| Sidebar field | Claude Code row | Codex CLI row |
| --- | --- | --- |
| Lifecycle and exit code | Real: the host owns the child process | Real: the host owns the child process |
| Conversation name | Exact `statusLine.session_name` for the row's proved current conversation; otherwise the slot's last verified title for that same saved conversation, if one was recorded, else `Claude` | Exact user-facing name from the row's private backend read of the proved current thread; otherwise `Codex` when no usable name is observed |
| Agent busy or idle | Observed when the observer reached its source: running from an accepted prompt or root tool work, rest only from the persisted root turn-end summary, and a positively observed running turn stands through an unproven `Stop` boundary; `unknown` before any observation and after any gap or ambiguous boundary | Observed when the observer reached its source: on the owned lane, that backend's own live status for the row's thread once its fresh candidate is proved; on the hook and rollout lane, running from durable turn start or persisted root tool activity, rest only from that thread's own durable terminal for the held turn; `unknown` before any observation and after any gap, replay ambiguity, or source failure |
| Pending input | Observed question requests: `pending` while a request is open and `none` when both root and subagent coverage prove no request remains. A confirmed root turn end or the next accepted root prompt can recover missing root coverage; subagent uncertainty needs its own evidence. | `unknown` until this host observes it; on the owned lane, `pending` from the provider's own waiting-for-approval or waiting-for-user-input flag on the row's thread or from that thread's own unanswered asynchronous question, `none` only when both are positively clear, and `unknown` after an input-metadata gap or an own ordinary prompt that may have dropped a held question, until fresh evidence resolves it — this host never answers it, and it is never an inferred value |
| Background task count | The agents, Monitors, and other non-shell work this Claude process is known to be running, whoever started it. Each start and end changes the number, and each complete list from Claude corrects it. An agent that waits for its own work still counts, so an empty list beside one waiting agent displays `1`, not `0`. `unknown` only from a loss that may have hidden work until the next complete list | `unknown` before the row's own fresh candidate or root is proved and after any gap — never an inferred zero and never a claim that Codex cannot report it; on the owned lane, the provider's census of this row's own active native sub-agents, while a positively observed empty census displays `0` |
| Background shell count | The background shells of the same process, with the same updates, the same corrections, and the same meaning of `unknown` | `unknown` before the row's own fresh candidate or root is proved and after any gap — never an inferred zero and never a claim that Codex cannot report it; on the owned lane, the provider's complete background-terminal census for the bound root and its proven descendants, while a positively observed empty census displays `0` |
| Activity lines | Observed: the current or last tool TYPE, or `Working` / `Ready`; empty when nothing was observed or after a withdrawal | Observed: the current or last tool TYPE for the held turn, attributed only to the bound root; empty when nothing was observed or after a withdrawal |
| Sidebar `E` | Read-only current name and in-pane `/rename` guidance | Rename the exact current owned thread with provider read-back; peer edits need the negotiated Codex rename capability |
| Roster title after a host restart | `Claude` until the restored run proves its conversation, then its last verified title for that exact saved conversation (if recorded) until a fresh name replaces it; `Claude (unavailable)` if not restorable | `Codex` until the restored run proves its current name; `Codex (unavailable)` if not restorable |
| Idle-only stop | Confirmation required, always | Confirmation required, always |
| Pi rename, Saved picker, exited-row resume | Unavailable for native rows | Unavailable for native rows |

**Card structure.** A native card is drawn with the same rows as a Pi card, by the same
shared card formatter, and a paired owner's native row is drawn by that same
formatter. The background row always names both categories independently
(`bg tasks 2 | shells 0`), even when neither is observed
(`bg tasks unknown | shells unknown`). The task figure combines the provider's
native tasks with managed work for that exact conversation when the managed lane
has a census (for example, two native tasks plus one managed task is `bg tasks 3`).
If either applicable count is unknown, the total is unknown. While a
conversation's first managed subtask is being set up, the row keeps the count it
already showed until the managed count is read, and shows `unknown` only if that
count cannot be read or an earlier run of the row has not handed its work back.
Shell counts and stop authority are unchanged. An unobserved field is never rendered as a zero
or as rest, and a displayed foreground rest never grants idle-only stop authority.
The one automatic Claude restoration that is waiting for Claude to close its
conversation replaces that card's status line with `waiting to restore` and adds
exactly one fixed row directly under it (`Claude still reports it open`),
collapsed or expanded, and the card is exactly that one row taller; every other
card keeps the rows above unchanged.

**Current state versus events, and freshness.** The host's status model is
event-driven with no periodic polling, and the shipped observer keeps that rule: the
hook lane reacts to that run's own hook events and to one watched transcript file and
starts no polling loop, and the owned Codex lane refreshes on the provider's own
status and membership edges plus one provider-scoped refresh armed only while work is
known to be in flight. The Claude Code external read is a poll, so using it at
all would be a per-provider adapter exception with its own staleness-to-unknown
transition rather than a global polling loop, and the host's event-driven
resynchronization points are not provider events. Codex's `thread/status/changed`
is a genuine event for a client of that app-server connection; on the owned route
this host is such a client of the backend it started for that row, while whether it
describes a thread owned by some other, provider-started session stays unverified and
is never relied on. What both providers document for these fields is a
*transition* notification: `SubagentStart` and `SubagentStop` on both, plus
`TaskCreated` and `TaskCompleted` on Claude Code. A transition stream is not a
census, and the two providers are not alike here. Claude Code documents one live
census **inside a running session**: a mod's `$.agent.list()` returns that
session's subagents and teammates with their current statuses, and `turn.start` /
`turn.complete` mark the busy edges
([Mods reference](https://code.claude.com/docs/en/plugins/mods/reference),
[Mods events](https://code.claude.com/docs/en/plugins/mods/events)). It is a
read of one session by code running in that session, not an external read of a
hosted TUI, and this host installs no mod — the shipped route reads the persisted
records and hook payloads instead, and treats them the same honest way. Codex
documents no equivalent in-session census; the owned route's task figure comes from
that provider's own documented descendant-thread census instead.
The background-shell gap stands on **both** providers: neither documents any
notification that a background shell count changed inside a live interactive
session. Claude Code's `Stop` and `SubagentStop` payloads carry a
[`background_tasks`](https://code.claude.com/docs/en/hooks#stop-input) array of the
in-flight tasks known at that instant, which is a turn-end snapshot rather than a
live count, and no completion event for one shell is documented. Codex's `/ps` list
is an in-client view, not a subscription or a status source for the host.
The shipped route therefore does not pretend to answer "what exists
right now" from notifications alone: on a Claude row a count is a live set, seeded by
this host's own launch or a complete list, moved by each start and end the host sees,
and corrected by each complete list. It is `unknown` only between a loss that may have
hidden work and the next complete list. On an owned Codex row a count is the provider's own census, re-read on
its own edges and withdrawn to `unknown` whenever a census
cannot be finished. Missing observations are never turned into fabricated zeros.
If a read fails on a proven root with no known work, the observer retries after
2 seconds, doubling the delay up to 30 seconds. A complete idle census stops
those retries. A listed terminal counts even if the command is still in the
foreground: Codex can list it without identifying whether it has yielded.
A result awaiting collection does not by itself count as a running terminal.

An owned Linux PTY check with Codex CLI 0.177.3 and a scripted loopback model
confirmed that two overlapping unified-exec commands counted as two in `/ps`,
on the exact-thread RPC, and in the sidebar while a turn was active, while idle,
and during a `write_stdin` poll. All three counts dropped to one and then zero
as the processes exited, before their results were collected. This verifies the
owned census for that execution path and version, not process liveness from
command IDs, coverage for other execution paths, or the cause of the original
report in [#1028](https://github.com/rfairburn/pi-review-gate/issues/1028).

## Copying text out of a hosted row

A hosted Claude or Codex row can copy **text** out through the same closed
capture a hosted Pi row uses: that row's own terminal surface parses one standard
OSC 52 text request and no other surface opts in. Raw OSC 52 from any row is
never passed through to the outer terminal, and nothing here adds clipboard
**read**, paste, image or file
transfer, synchronization, a right-click change, or any new status, notice, or
count.

**What is captured.** Only that row's terminal surface opts in. What crosses is
parsed, never relayed: exactly one standard clipboard-selection field (empty is the
standard spelling of the default selection) and exactly one payload; a clipboard
**query** (`?`) is refused outright, because this host never answers one and never
sends clipboard content back toward a child; and the payload must be canonical
base64 decoding to non-empty strict UTF-8 text inside the unchanged
100,000-encoded-character producer bound (at most 75,000 decoded bytes). Binary,
empty, malformed, or over-bound payloads are refused whole — nothing is ever
truncated to fit, and no control sequence is re-emitted. Capture is bound to one row
and one child-process incarnation, and the sink is installed on no other surface.

**What the trust is, and what it is not.** The fence is the owned PTY, not a
producer proof: the
request is accepted because it appeared inside a PTY this host owns and opened for
that provider — which means a copy request written by the provider's own UI, by a
tool it ran, or by a program it started is accepted alike. A hosted Pi row is
trusted the same way. Only text crosses that
fence: no query, no binary, no clipboard direction back toward the child.

**Who receives it.** The recipient is the origin of the most recent **actual
accepted** nonempty input this host forwarded to that exact child — the owner's own
local Main input, or one viewer's verified input. Never a currently selected form, a
refused or rejected request, a received copy request, or a terminal protocol
query/reply. The recipient is frozen when the owner accepts the copy, so input that
arrives afterwards never retargets a copy already in flight, and the routing is a
convention, never proof that the input caused the copy:

- viewer A types, then viewer B types, then the provider copies — **B** receives it;
- a copy accepted for A before B's input arrives stays **A**, and is **dropped**,
  not retargeted, if A is no longer eligible by the time it is delivered.

An ineligible recipient delivers nothing: a retired viewer, a viewer now
displaying another row, a viewer-revision, geometry, or backend change, a replacement
child, a released row, a channel that never negotiated the copy capability, or an
owner-local route whose own live-row, focus, actual-coverage, and geometry proof
refuses. There is no fallback to the other peer, no broadcast, no automatic retry,
no queue, and no global clipboard monitor — and a row nobody has ever typed into
copies nowhere at all. On the owner's own machine the host writes its outer-terminal
OSC 52 request only under the same live-row and actual-display guards every
hosted row's owner route uses; a
hosted provider child has no Pi conversation, so no conversation tuple is compared
and none is invented: the copy names that row's recorded backend and nothing else.

**What crosses the network.** A viewer-routed copy rides that viewer's existing
authenticated, consented content lane under a new optional `native-copy-cli-v1`
capability, negotiated only beside native IO and hosted native CLI input; an
acknowledgement naming it without them is a protocol violation, and a peer that
never negotiated it gains nothing and refuses such a source outright. The frame
carries the tuple-less hosted source and an event naming the same recorded backend,
so the two producer families never mix on one frame, and the unchanged inline-or-paged
transfer preserves the whole payload. Delivery still requires this viewer's own
current written, uncovered, Main-focused frame and its **Remote input/copy** setting
to be on, and the copy is written to that viewer's own terminal — a terminal-write
submission, not proof that an OS clipboard changed.

“Optional” here refers to protocol negotiation, not a new clipboard-only setting.
The existing **Remote input/copy** switch controls both remote input and writes to
the viewer's clipboard; turning it off does not cancel the provider's own OS copy.

**What was actually read in the providers, and what was not run.** These are
source-level findings from reviewing the shipped clipboard paths, not observed
provider behavior: the reviewed Claude Code build (the 2.1.325 line) emits its
OSC 52 request alongside its own OS clipboard helper on the normal macOS, Windows,
and non-VTE Linux paths, while its Linux VTE helper-only path may emit no capturable
request at all; a Codex child carrying the marker below additionally emits one OSC
52 request while its own native OS copy continues. No extra helper wrapper and no
provider flag is needed for the common Claude path. **tmux/screen DCS-wrapped** OSC
52 capture is **not** implemented, so a provider the operator puts inside their own
multiplexer, or a provider path that talks to a clipboard helper directly, can
bypass the owned PTY emission entirely. Nothing here falls back to polling a
clipboard.

**One Codex child environment marker.** A hosted Codex child is given `HERDR_ENV=1`, the one value of an
undocumented upstream branch (reviewed at the pinned `rust-v0.167.2` tag) under which
Codex writes that extra terminal copy request to its own controlling terminal, which
under this host is the row's PTY. It is applied to that one composed **child**
environment after every environment source has merged, so the host-owned mode
intentionally wins for this single key over any inherited or configured value while
every other entry keeps what the ordinary composition gave it; the host process, the
launcher options, a caller's request object, a Claude child, and a native Pi child
receive nothing. This is a narrow compatibility use, not an integration: no HERDR
code, repository, or dependency is involved, upstream owns the semantics and they can
change in a future release, and no other provider argument, permission,
authentication, or session setting is added. `SSH_TTY`, `SSH_CONNECTION`, `TMUX`,
`TMUX_PANE`, and `STY` stay exactly as inherited. Pretending to be an SSH session
would also switch off Codex's own clipboard-text read, right-click paste, and local
image links; multiplexer markers have other unrelated effects. A hosted Codex row's
own write to the owner's OS clipboard is still its
own: the host's forwarding is **additional** to the single controller it routes to,
never a guarantee that the owner's clipboard was untouched.

## Launch and ownership rules

- The child inherits the host environment as-is, which is what makes each CLI's own
  `PATH`, home, and configuration-directory resolution work with zero
  provider-side change. Two treatments apply to the clone (and to any configured
  environment overlay), and they differ on purpose. A delegated worker's runtime
  role authorization and executor tool catalog are **refused fail-closed**: the
  launch is rejected outright rather than sanitized, because quietly deleting them
  would launder a worker context into a top-level session. Stale host-only markers
  — session-host bootstrap, startup-request, title, `NODE_OPTIONS`-restore, and
  settlement/quiescence — are stripped, so a native child never inherits a
  capability it did not already own. One addition applies to a **Codex** child only:
  after the ordinary composition and overlay merge, the cloned child environment
  carries `HERDR_ENV=1` so the provider additionally emits a terminal text-copy
  request the host can capture
  ([Copying text out of a hosted row](#copying-text-out-of-a-hosted-row)). It wins
  for that one key over an inherited or configured value, and no other entry, no
  Claude or Pi child, and no multiplexer or SSH marker is touched. On a hosted Codex
  row it goes to the interactive client only; that row's private backend child starts
  from the same sanitized operator environment without this host-imposed key.
- **When status observation is armed for a launch, one more child-environment entry and
  that provider's own per-launch observer flags are added, distinct from the
  opt-in automatic review family described in this bullet.** For a
  hosted Codex row this host prepares no observer hook of its own at all, because that
  row's metadata channel is the read-only connection to the private backend beside it:
  no observer marker, generated flag, or staged artifact from us reaches either child,
  while every hook, configuration override, and flag the operator wrote is composed
  unchanged. The opt-in automatic review lane is the one exception, and it is a
  separate family with its own marker, `PI_REVIEW_GATE_NATIVE_REVIEW_BOOTSTRAP`, and
  its own token: one more review-only `--plugin-dir` for Claude Code, or two
  `-c hooks.*` entries plus the marker on a hosted Codex row's backend child only —
  never the interactive client
  ([Automatic review of hosted native sessions](review-workflow.md#automatic-review-of-hosted-native-sessions)).
  A review lane that cannot be prepared is likewise declined, never a failed launch. The
  two marker families stay distinct: the observer marker is the fresh
  `PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP` value carrying that launch's broker
  endpoint, generation, instance id, backend, and one-shot token, while the review
  marker above carries only that row's review bootstrap. Each is stripped from any
  inherited environment before the fresh one is set, and no token ever enters
  provider hook command text or an artifact. The added flags are
  the per-launch routes described above: a `--settings` file for Claude hooks
  and, when eligible, the managed `statusLine` command as described under
  [Native status observation](#native-status-observation), and one extra
  `--plugin-dir` holding a hooks-only plugin (the only added flag if `--settings`
  was already supplied); or one
  `-c hooks.SessionStart=[…]` entry on the non-owned Codex route —
  and where they would conflict with the operator's own configuration they are
  skipped and the row stays unknown. Any refusal here is a **declined observer**,
  never a failed launch: the child is then composed exactly as it would be with no
  observer at all. The Claude routes stage their files in a freshly created
  private temporary root this host owns (`0700` directories, `0600` files,
  exclusive creation, never inside a workspace), and cleanup removes only the exact
  entries that one preparation created, deepest first, and only where each is still
  the object it created — same device and inode, of the expected kind, checked
  without following a link, under a recorded root and ancestry that still carry the
  identities they were created with. An unprovable or changed ancestor fails closed;
  a symlink standing where a recorded directory was is another object, so nothing
  below it is removed through it; a directory now holding an entry this preparation
  never created is not removed and keeps it. Artifact cleanup does not read or digest contents, so
  an in-place edit of a created file keeps its identity and is removed with the rest.
  Nothing is swept or deleted recursively; the lease is released only after that row's
  provider source and PTY have settled. Nothing is written to global or project
  provider settings, hooks, plugin lists, no trust record is written, and no
  permission or hook-trust posture
  is overridden
  ([Native status observation](#native-status-observation)).
- The provider command is always the built-in default for the backend, with no
  host-configured base arguments or environment. An
  [`externalAgents` catalog](configuration.md#the-externalagents-catalog) entry is
  never a native session target, and neither its shared settings nor its
  `execution` and `review` role overlays are inherited: a top-level native session
  is not a delegated execution or review role.
- A hosted Codex row's interactive client carries no host-added `--no-daemon`, because
  it attaches to the private app-server backend this host started for that row; a Codex
  launch this host does not front with its own backend keeps `--no-daemon` as its one
  host-added argument, and an operator who configured the flag themselves keeps it
  either way. Per-launch observer flags are skipped wherever they would conflict.
  A Codex build that cannot start the backend, rejects a required flag, or cannot
  verify a named startup fails rather than being quietly redirected.
  `--no-alt-screen` and any headless or approval flag are not added. Apart from
  observer and opt-in review setup, a New-form Claude row takes no host-added
  flags and a restored one takes its exact `--resume` UUID. For `SessionSpawn`,
  Claude receives the unchanged title in `--name=<title>`, while Codex resumes
  its newly created and verified named thread. Both receive the generated
  prompt-file instruction after a trailing `--`.
- Configured arguments that override the provider's permission, tool, sandbox, or
  hook-trust posture, or that would start a headless/service mode or attach to an
  existing conversation, or that would change the workspace scope, are a **launch
  refusal**, never a silent strip. The refusal is on the documented option name,
  so it covers restrictive values too: `--sandbox read-only` is refused exactly
  like a permissive spelling, and the operator's own inherited native
  configuration — which the host neither reads nor rewrites — stays native.
  Past a `--` terminator the provider reads prompt text, so those tokens are
  forwarded exactly and are never re-read as options.
- Stop uses the host's existing owned-handle ladder, and that child's own exit is the
  settlement witness for that child; a PID disappearing is not proof of settlement.
  Because
  a native row has no Pi status registration — the status observer above is a
  separate native family, never a Pi reporter — no Pi shutdown request is attempted
  for it: the host signals the handle it owns and waits for that handle's exit. For a
  hosted Codex row the same owner also stops that row's own private backend and its
  private relay, and the row is not reported settled until each of them proves its own
  actual end — the backend child's genuine exit plus the natural end of both captured
  readers, and the relay's own listener and socket closures — never from a stop
  acknowledgement, a timer, or a stream being destroyed.
- A native launch descriptor may carry one Windows batch command line beside its
  file, argv, environment, and workspace. The manager validates it as one printable
  non-empty string and refuses a descriptor carrying an unusable one — it is never
  silently dropped and never spawned as a bare interpreter with no command — and
  the manager's default PTY factory hands that string to the pinned public
  `@lydell/node-pty` spawn in place of argv. On Windows that factory also selects
  the ConPTY DLL bundled with the pinned package (`useConptyDll: true`) instead of
  the system ConPTY, so the shipped source path uses the same ConPTY transport as
  the Windows runtime path; POSIX options are unchanged. On that same Windows
  request the factory captures the addon's own output reader for the handle it
  just created, releases it through the addon's own drain and dispose path only
  after that handle reports its genuine exit, revalidates the captured ownership
  chain before invoking anything, and requires the addon's reader Worker
  settlement to be positively observed — a release it cannot confirm stays a
  cleanup failure at host disposal instead of becoming success. A native row is
  spawned by that same factory, so its reader release is required on the same
  terms as a Pi row's.

## Managed tools in native conversations

On a supported Linux or macOS sidebar launch, Claude Code and Codex can discover
Review Gate's shared `Subtasks*` tools over MCP when the host can arm a managed
lane with valid saved settings. The provider still handles tool discovery and
approvals; the host does not grant preapproval. For example, Claude's
`--strict-mcp-config` can prevent the host from adding its server. A listed tool
still requires proof of the current conversation before it can act.

On Linux and macOS, pressing **Left** in Claude Code to enter its own Agents view does
not spend the hosted launch's Review Gate MCP connection. Claude can start a
new relay and move the conversation into the background under a new session ID.
Review Gate follows Claude's recorded continuation of that conversation, not
an unrelated Agent view session. It keeps the same managed work owner and sends
new completion and Watch messages to that conversation's current inbox when
available. Fresh tool calls can use a replacement relay; a call that may
already have run is not automatically replayed. A missing status update alone
does not close the MCP registration.

`SubtasksStart` and `SubtasksAdd` use the same managed worker queue, review
policy, and landing rules as Pi. Each call reads the saved settings again and makes
them current for the whole conversation, as saving `/review-settings` does in Pi.
Worker priority, concurrency limits, and review settings then apply to the new tasks,
to tasks still queued in any group, and to later steps of running tasks, such as
failover and review. A running worker is not moved. If the settings cannot be read,
the call is refused and the previous settings stay in effect. `SubtasksModels` reads
the saved settings in the same way, so it lists what the next call can choose (see
[Choosing a task's model](delegated-execution.md#choosing-a-tasks-model)). A saved
change has no effect on existing work until the next of these three calls. An
`execute` task uses a Git worktree; it can land unreviewed when subtask review is off. It does not switch to `inplace`.
`SubtasksInspect` can read an owned result even when no completion message
arrived. Recovery tools operate on work owned by that conversation;
reusing a sidebar row does not transfer old handles. On a supported, proved
Claude `/clear`, `/resume`, or `/branch`, the new conversation regains tool access
without inheriting the old one's work. If the host misses the hook that ends the old
conversation, or gets it late, a `/branch` has no tools until the next `/resume` or
`/clear`. On Linux and macOS a fresh tool call needs
its own matching hook from the current visit, including when you `/resume` back to a
previous conversation. On other platforms the existing revisit window still applies:
after 15 seconds, a tool call needs a hook that started after both the window
and the return, never a late-delivered one from the earlier visit.
On an owned Codex row, an in-session `/new`, `/resume`, or `/fork` keeps tool
access too: the new thread's tools work once the host has read that thread and
matched it to the row's workspace, the same check the row's first thread passed.
A lost TUI connection does not by itself end the managed owner. A fresh TUI
connection must prove that it resumed the same thread before tools and callbacks
can use it again. If the first workspace check times out or returns no readable
answer, the host checks again automatically, even while the thread is idle.
A missing answer grants nothing, and a different workspace is still refused.
Events not yet sent may wait briefly for that route; anything that might already
have been sent is not replayed.
Until then its tool list is available but its calls are refused. A restored row
follows its own switches the same way. Codex names the thread on every tool
call, so only the row's current thread is served. A previous thread, a subagent
thread, or a call that names no thread is refused, and a return to an earlier
thread needs no waiting period. A thread in another workspace (for example a
fork into a new worktree) gets no tool access.
Configured Pi workers and in-scope Pi reviewers use the Pi
executable the host admitted, not a different `pi` found on `PATH`.

Automatic completion delivery and one-shot `SubtasksWatch` depend on the exact
launch's verified callback support. The minimum versions are Claude Code 2.1.330
and Codex 0.171.0 for the owned Codex backend. Where callbacks are available is
a separate question, unchanged by these minimums. Claude callbacks are
available on Linux, macOS, and Windows. A macOS launch is eligible only
when it uses the default `claude` target resolved to a native executable (no
configured command, wrapper, arguments, or environment) with the host's hooks
and managed MCP prepared. The host runs `--version` at most once and compares
executable contents before and after the run. It checks the announced inbox
socket before enabling callbacks and again before and after connecting for
each send. A pending fork pauses binding until the host determines which
conversation owns the inbox. The host never retries a connection or resends
a message.

Neither macOS check uses filesystem timestamps. Saving another file in the
home or temporary directory does not invalidate a check. Instead, the host
checks object identity, ownership, permissions and ACLs directly. These are
point-in-time checks. A change can go undetected if it is reversed between
observations or happens after the last check of that property. For example,
the final content check does not detect a new ACL grant on a directory.
The deadlines still apply. If the launch check cannot establish
trust in time, callbacks remain unavailable for that launch even though other
managed tools can work.
macOS callback support is covered by synthetic tests only; it has not yet been
accepted against a live Claude session on a Mac. A Windows launch has the same
eligibility, with the default target resolved to a native `claude.exe` (never a
`.cmd` or `.bat` shim), and it also needs the sidebar row's managed Claude
route: the row's exact slot and the protected route the host stores privately
for that launch. The host checks the executable file's own permissions and
checks its version through the stock System32 Windows PowerShell 5.1, which
must be present. It does not inspect the ACLs of operator-managed directories
above the executable or credential artifacts. See the
[Windows credential-storage boundary](security-model.md#windows-native-credential-storage)
for the residual risk and unchanged Network protections. A version check that
cannot confirm its own check process has ended refuses that launch attempt
instead of starting Claude beside it. Claude then starts directly in the row's
terminal; no helper process runs it or relays its callbacks. Callbacks start
only after Claude's authenticated session start for the exact conversation
announces its inbox pipe, and each callback is written once, directly to that
pipe, with no replay. If an eligible launch's protected route cannot be
prepared, that launch is refused instead of starting with weaker routing.
A clean refusal from the executable permission or version check disables
callbacks but does not prevent an otherwise eligible managed route from
following a proved Agents-view continuation. A Windows row without the
managed route gets no callbacks and cannot transfer its managed work to an
Agents-view successor; its current conversation keeps its managed tools.
These checks assume
a same-user trust boundary: they do not identify the process behind the inbox
pipe, and they do not defend against another program running as the same
Windows user. A live Windows run with Claude Code 2.1.337 sent one callback to
an Agents-view continuation and reattached to the same daemon after host
restart. Codex
proves its owned backend's version through a bounded `--version` probe on Linux, or through that
backend's own handshake on macOS and Windows. Either way, the version must be a plain stable
`major.minor.patch` at or above the minimum. Prerelease, build-tagged,
malformed, and older versions get no callbacks. The minimums are the tested
releases; newer releases are accepted without separate testing, and every other
eligibility check still applies. A watch requires a current sender and requests
one progress notification if the work is still active. Earlier actionable
outcomes cancel it. Rearming for another check is fine whenever a cadence is
useful: the one-shot mechanics describe how a watch fires, not a limit on how
often you check in. When a conversation has no outcome delivery at all, or would
offer `SubtasksWatch` but has no current sender, `SubtasksStart`, `SubtasksAdd`,
and `SubtasksContinue` say that notification delivery is unavailable instead of
promising completion turns; the tasks continue under their usual rules, and
`SubtasksInspect` reports their progress. Sending is not proof that the conversation consumed the
message, and uncertain sends aren't retried automatically.

A sender that worked can stop working mid-session, and the conversation then
runs in a degraded mode: the tasks continue, but their outcomes and Watch
checkpoints no longer trigger turns. The host discloses this instead of failing
silently. The episode starts when a managed tool call finds the row's sender
missing, or when an event is positively not delivered. While it lasts, the
row's session card shows one extra line under its background counts:
`callbacks down`, then `callbacks down · N missed` as events are missed, with
the value in the same red as a busy activity count. The line is part of the
row, so a viewer on another host that supports it shows it on the remote card
too, and the Android client shows the same line, with the same red value, on
its session card, and its expanded details add a `Callback delivery` fact with
the exact missed-event count; an older viewer shows the card without it. Every
managed or session tool result in that conversation ends with a short notice
that callback delivery is degraded, when it stopped, its reason code, and how
many events were missed. A later send that reaches the conversation ends the
episode. A sender that was missing and is current again also ends it, unless a
send from a current sender failed during the episode: a current sender alone
never proves that a failed transport recovered. For Claude Code and Codex alike,
the host checks for a returned sender whenever the row changes as well as at each
managed tool call, so the line can clear without one. The card line then clears, and
the next tool result says once how many events were missed. Misses from
earlier outages that the model has not yet been told about are labelled
separately, with either that outage's own window or the range covering several
earlier outages. The card carries no reason code; it appears in the model's
notice and the diagnostics log. Missed events are
not resent or summarized, so check `SubtasksInspect` for the tasks you were
waiting on. An outcome that is only uncertain is never counted as missed. A
launch that never had a working sender keeps the "notification delivery is
unavailable" wording above, and its failures are only logged. Each undelivered
or uncertain event, and each episode's start and end, is recorded with its
reason code in the private
[diagnostics log](session-host-alpha.md#terminal-parser-diagnostics). `SessionHosts` and
`SessionSpawn` return direct results only; a successful spawn confirms launch,
not completion of the child's prompt.

Pressing Esc in a managed Codex conversation is not an outage. The host never
wakes a conversation you stopped, so outcomes and Watch checkpoints that arrive
after the interrupt are not delivered. When the host saw your own interrupt
request and nothing else is wrong, the card says `callbacks paused`, then
`callbacks paused · N missed`, in the same quiet color as an idle status instead
of red. The line appears with the first missed event, or when a managed tool
call finds the conversation stopped. It clears as soon as the host sees your next
prompt start a turn, without waiting for a tool call. The next managed or session
tool result then says once how many events were missed. Nothing is replayed:
ask the conversation to run `SubtasksInspect` to see results that finished while
it was stopped. The tasks themselves are not affected by the interrupt.

Every other cause stays `callbacks down`: a lost connection, a failed send, or a
stop the host cannot attribute to you, such as a turn that ended as interrupted
or failed without your request, or an interrupt followed by a reconnect. If you
press Esc just as a result is being sent and Codex itself refuses it, that also
counts as a failed send. A pause changes to `callbacks down`, keeping its count,
when the next missed event or managed tool call finds another cause, so a
connection lost while the conversation is stopped can still read as paused until
then. An outage never changes to a pause. Claude Code gives the host no such proof, so
its rows never show a pause.

A paired host's sidebar and the Android client show the same words, directly or
through a relay, and Android's `Callback delivery` fact says `paused` too. Both
the host that runs the conversation and the one viewing it need a version that
knows the paused state. If either is older, that viewer shows a pause as
`callbacks down` with the same count, or without the line if it is too old to
show callback state at all. The relay's own version doesn't matter.

Managed top-level Claude Code and Codex sessions can use `SessionPeers` and
`SessionSend` for [live messages between sessions](session-host-alpha.md#live-messages-between-sessions).
Inbound delivery uses the current root conversation's native callback channel.
The conversation shows the message, sender and reply address. A completed
write to Claude's inbox reports `claude_inbox_delivered`. Claude's inbox does
not acknowledge receipt, so this does not show that Claude has read the
message. A Codex steer, a started turn or a queued message that Codex
confirmed reports `accepted`. This also does not show that Codex has read the
message. After an `unknown` result, check the conversation before repeating a
send.
The host refuses delivery during an observed human wait. Claude's question
hooks do not report every permission dialog. In those cases the host relies
on Claude to queue inbox input behind the permission decision. A peer message
cannot answer that dialog. No message is typed into the terminal.

## Trying one in an owned inactive stage

The recipe below runs the host from a **private stage you own**, so nothing about
your live installation changes: no launcher run, no global install, no skill or
settings refresh, no live `dist/`, and no live settings, configuration, or
credential file. The host refuses to start unless its stdin and stdout are both a
real terminal, which is why the last step uses `node -e`: `node -` with a heredoc
would consume the very stdin the host needs.

Set the two placeholders once in your own shell: `CHECKOUT` is this repository's
source checkout, and `PI_CLI` is the **actual Node CLI entry** of a supported
installed Pi — not a shell wrapper, the same requirement as `--pi-executable` in
[Requirements and launch](session-host-alpha.md#requirements-and-launch).

```sh
CHECKOUT=/path/to/pi-review-gate
PI_CLI=/path/to/pi-coding-agent/dist/cli.js

# 1. A short-named private stage outside both the checkout and your live
#    installation, with a fresh Pi agent directory and host state root inside it.
STAGE=$(mktemp -d /tmp/prg-native.XXXXXX)
mkdir -p "$STAGE/pi-agent" "$STAGE/state"

# 2. Compile into the stage. The checkout's live dist/ is never created or changed.
cd "$CHECKOUT"
npx tsc -p tsconfig.json --outDir "$STAGE/dist"

# 3. Stage the runtime files the host resolves at run time.
cp package.json "$STAGE/package.json"
cp -R scripts "$STAGE/scripts"
ln -s "$CHECKOUT/node_modules" "$STAGE/node_modules"
cd -
```

Keep the stage path short and close to the filesystem root. The host's status broker
creates a private transport directory and its socket beneath the `stateRoot` you pass,
and it refuses to start when that socket pathname goes past the 103-byte POSIX
Unix-socket limit — macOS' default per-user temporary directory is already long enough
that a `$(mktemp -d)/native-tryout/state` root overflows it, so startup fails before
the sidebar ever appears. The template above canonicalizes to
`/private/tmp/prg-native.XXXXXX` (macOS resolves `/tmp` to `/private/tmp`), which puts
the broker socket at 57 bytes — room to spare. If you pick a different root, keep the
canonical `<stage>/state` pathname at 82 bytes or fewer, because the broker appends its
own 21-byte transport directory and socket name beneath it.

The staged `node_modules` link points at the checkout's existing install, so no
dependency is downloaded or reinstalled and nothing is written into the checkout. To
keep the stage fully independent instead, copy `package.json` and
`package-lock.json` into it and run `npm ci --omit=dev --ignore-scripts` there.

Then start the host in that same shell. `PI_CODING_AGENT_DIR` keeps the roster and
the host's ownership record inside the stage instead of your live Pi agent
directory; `packageRoot`, `piExecutable`, `stateRoot`, `args`, and `env` are the
exported `runSessionHost` options:

```sh
PI_CODING_AGENT_DIR="$STAGE/pi-agent" STAGE="$STAGE" PI_CLI="$PI_CLI" node -e '
  const stage = process.env.STAGE;
  const { runSessionHost } = require(stage + "/dist/src/session-host/main.js");
  runSessionHost({
    packageRoot: stage,
    piExecutable: process.env.PI_CLI,
    stateRoot: stage + "/state",
    args: [],
    env: process.env,
  }).then((status) => { process.exitCode = status; });
'
```

What to expect, and what this does and does not prove:

- The host opens its own sidebar in this terminal with an empty roster. The New
  session form opens focused on **Path** with **Provider** set to **Pi** —
  that is the unchanged default, and it is the first thing worth confirming. A pane
  too short to spare a row draws no **Provider** line and skips it in the focus
  ring; make the terminal taller.
- To create a native row: press `Shift+Tab` until **Provider** is focused
  (**Path** → **Workspace**, when drawn → **Provider**), use `Up`/`Down` to reach
  the provider you want, press `Esc` to return to **Path**, enter an existing
  directory, press `Enter` to reach **Create session**, and press `Enter` again. The Provider line offers
  only Pi plus the Claude Code and Codex CLI kinds this host's launch probe finds
  startable, so a provider CLI that is not installed is not offered. With a connected
  **Host** line it offers only that owner's freshly probed native kinds, or no native
  choice at all if that owner advertises none or its catalog availability is unknown;
  confirm which you get before submitting.
- The provider CLI inherits your normal `HOME`, configuration, and authentication,
  exactly as it would from your own shell. **You do not have to log in, select a
  model, or send a prompt to complete the tryout.** Opening the row, watching the
  provider's own startup, and exiting it with the provider's own quit control is a
  complete observation, and it is the recommended first run. If you *do* choose to
  interact, the CLI may write its own ordinary new state into its own state
  directory; the host neither copies nor migrates anything.
- If you did interact, then observe in this order: switch rows and come back and the
  session keeps its own frame and continues; answer a prompt while only its own pane
  receives the keystrokes; resize the terminal and both panes reflow; exit the provider
  and confirm the row settles on its own exit event; then quit the host and confirm it
  asks about any live child and leaves your live configuration untouched.
- If this host armed the row's status observer, the card is the other thing worth
  watching: the agent line moves between running and rest as the provider's own
  turns start and end, the activity line names the current or last tool type, and a
  Claude row can show an observed pending question request and its background
  membership counts; a Codex row's counts appear once that row's own fresh candidate is
  proved, before any prompt.
  Two outcomes are also correct behavior: a card whose fields
  stay `unknown` because the provider's own policy declined the observer's hooks or
  because that Codex row's fresh candidate is not yet proved, and — where the operator configured hooks
  of their own — the provider's own hook review-and-trust prompt, which this host never
  answers or bypasses for you.
- To check **provider names** in that stage:
  - On a Claude row, press `E` and verify the read-only guide dismisses with
    Escape without changing the name or sending input. Name the conversation
    with `/rename` in Claude itself. With the managed `statusLine` armed and a
    matching callback received, the sidebar should show the provider's name.
  - On a Codex row with a proved current thread, use `E` to rename it. Check
    that the confirmed name is visible in Codex and in the sidebar. On a paired
    owner, repeat from an authorized viewer with the Codex rename capability;
    an edit opened on one thread must not rename its replacement.
  - Switch from a named conversation A to B in the provider, then back to A.
    Neither visit should inherit the other conversation's name. A restored row
    starts with the provider label. A restored Claude row whose saved slot
    recorded a verified name shows that name once its run proves the same
    conversation, even with no callback. Check that an authorized remote viewer
    sees the name without activating the row. Without a remembered or freshly
    verified name, the provider label remains.
  - For `SessionSpawn`, check the startup title in the provider itself, not just
    on the sidebar. On Codex, the TUI should resume the new named thread and
    receive one prompt-file instruction on that thread, not create a second
    conversation. On Claude, compare the sidebar with the name Claude reports,
    which need not be the exact input to `--name`.
- **No automated approvals.** Never try a provider's permission-bypass or
  approval-disabling flag to make a tryout easier; the host adds none, and the
  provider's own approval prompts are part of what you observe.
- Restarting the host in the same stage restores a remembered native row whose own
  run proved its conversation, through its backend's built-in default target, and
  shows any other remembered native row as `<Provider> (unavailable)`
  ([Restart restoration of native rows](#restart-restoration-of-native-rows)). Only
  the target's id is remembered; no executable, argument, or environment is stored,
  and the next New session still asks you to choose a kind.
- If your terminal implements OSC 52 clipboard writes, select and copy text in the
  provider the provider's own way and see whether your connecting terminal's
  clipboard changed. For a hosted Codex row this is exactly what the `HERDR_ENV=1`
  marker exists to make possible. On this host's own machine either path can produce
  that change — the provider's own native OS clipboard write, or the host's guarded
  outer-terminal OSC 52 forwarding when this host's own Main was the last input this
  row accepted — so the clipboard change alone does not tell the two apart; a
  terminal, multiplexer, or permission that declines clipboard writes simply
  discards the request.
- This is a procedure for checking startup, row ownership, input routing, resize,
  exit, and naming in your setup, not a report of a completed run. The automated
  naming fixtures exercise synthetic Claude callbacks and Codex backend, UI,
  and transport controls. They do not certify live provider behavior, paired
  operation over a real network, a physical terminal, or Windows naming. See the
  [version-specific observations](#sources) for the separate provider probes.

To clean up, quit the host, then remove the stage: `rm -rf "$STAGE"`. Because
`PI_CODING_AGENT_DIR` names the stage, the host's own first-run files — its roster and
ownership record, and the ordinary zero-model review-gate default it creates when none
exists — are written inside the stage and never in your live Pi agent directory. If you
did interact with a real provider, its own state directory holds whatever you chose to
create.

## Sources

Provider documentation reviewed on 2026-11-12, with the Claude Code mods, hooks,
tools-reference, and agent-view pages and the Codex hooks and slash-commands pages
rechecked on 2026-11-13; the pages above link inline to the specific claim they
support.

- Claude Code: [CLI reference](https://code.claude.com/docs/en/cli-reference),
  [Settings](https://code.claude.com/docs/en/settings),
  [Environment variables](https://code.claude.com/docs/en/env-vars),
  [Authentication](https://code.claude.com/docs/en/authentication),
  [Permissions](https://code.claude.com/docs/en/permissions),
  [Tools reference](https://code.claude.com/docs/en/tools-reference),
  [Interactive mode](https://code.claude.com/docs/en/interactive-mode),
  [Manage sessions](https://code.claude.com/docs/en/sessions),
  [Hooks reference](https://code.claude.com/docs/en/hooks),
  [Agent view](https://code.claude.com/docs/en/agent-view),
  [Mods reference](https://code.claude.com/docs/en/plugins/mods/reference),
  [Mods events](https://code.claude.com/docs/en/plugins/mods/events).
- Codex CLI: [CLI reference](https://learn.chatgpt.com/docs/cli/reference),
  [Config basics](https://learn.chatgpt.com/docs/config-file/config-basic),
  [Agent approvals and security](https://learn.chatgpt.com/docs/agent-approvals-security),
  [App server](https://learn.chatgpt.com/docs/app-server),
  [Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents),
  [Hooks](https://learn.chatgpt.com/docs/hooks),
  [Slash commands](https://learn.chatgpt.com/docs/cli/slash-commands).
- Published package versions at review time:
  [`@anthropic-ai/claude-code`](https://registry.npmjs.org/@anthropic-ai/claude-code/latest)
  2.1.322 and [`@openai/codex`](https://registry.npmjs.org/@openai/codex/latest)
  0.167.2.
- The shipped clipboard paths behind
  [Copying text out of a hosted row](#copying-text-out-of-a-hosted-row) were read in
  a separate source review — a Claude Code 2.1.325 build and the Codex
  `rust-v0.167.2` tag (its `tui` clipboard-copy module) — and those findings are a
  code reading, not part of the dated documentation review above. Nothing in them was
  observed running, and upstream code moves independently of this host.
- The hook-payload and record shapes behind
  [Native status observation](#native-status-observation) come from the same kind of
  pinned source reading: the shipped Claude Code 2.1.325 hook envelope for the event
  names, scope fields, `tool_use_id` correlation, and the persisted root
  `stop_hook_summary` row, and the Codex `rust-v0.167.2` tag for the hook schema,
  the rollout record stream (`task_started`, `task_complete`, `turn_aborted`, and
  persisted tool items), and the `-c` / `hooks.SessionStart` configuration layer.
  Those are code readings against pinned versions, not observed provider behavior,
  and they carry the same moves-independently caveat as the clipboard findings above.
  One part was observed running: isolated Claude Code **2.1.358** sessions on Linux
  showed the `/resume` and `/branch` hook order and the `sessionId`/`session_id`
  difference on transcript rows. macOS and Windows builds were not observed.
- **Naming compatibility observations, separate from the source review above.**
  An isolated Claude Code **2.1.333** probe on Linux observed the native startup
  name before any input. Claude can normalize or truncate what `--name` receives;
  the sidebar reflects the name Claude reports, not necessarily the supplied title.
  For Codex **0.172.0**, isolated checks exercised the installed App Server's
  create/name/read API and separately captured the real TUI's exact resume. The
  startup read-back allows Codex's surrounding-whitespace normalization; the title
  sent to Codex is unchanged. These checks are not a live end-to-end run of the
  production `SessionSpawn` path. These probes
  do not establish behavior for other versions or platforms.
