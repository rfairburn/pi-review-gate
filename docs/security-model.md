# Security model

This page owns trust boundaries, network egress hardening, read-only
enforcement, isolation limits, and secrets handling. Operational behavior is
owned by the pages it links to.

## Trust boundaries

The following environment variables are trusted-user boundaries, not safe inputs
to accept from an untrusted repository, task, or process environment:

- `PI_REVIEW_GATE_CONFIG` — config file selection (the launcher re-resolves it
  so an inherited value from a parent pi session cannot redirect the gate).
- `PI_CODING_AGENT_DIR` — Pi's native override of the Pi agent directory, which
  also relocates implicitly discovered review-gate config
  ([Configuration](configuration.md#config-discovery)), the private non-Git
  review checkpoint records under `sessions/pi-review-gate/`
  ([Review workflow](review-workflow.md#non-git-checkpoint-storage)), and the
  optional `pi-review-sessions` host's global sidebar roster, single-host
  ownership record, protected network preferences, and peer identity/trust state
  under `session-host/`
  ([Session host](session-host-alpha.md#requirements-and-launch),
  [Session-host peer network](#session-host-peer-network-optional)).
- `PI_REVIEW_GATE_DISABLED` — the documented kill switch.
- `PI_REVIEW_GATE_DDGS_VENV`, `XDG_CACHE_HOME` / `HOME` — venv and cache
  locations for the web search bridge. The default venv lives in a user-writable
  cache by design. `PI_REVIEW_GATE_DDGS_PYTHON` is exported by the wrappers from
  that venv, but direct extension invocation may supply it as a trusted
  interpreter override. `PI_REVIEW_GATE_CACHE_ROOT` is derived from
  `XDG_CACHE_HOME` / `HOME` inside `scripts/ensure-ddgs.sh`; it is not read as
  an environment override.
- `PI_REVIEW_GATE_SKIP_PLAYWRIGHT_CHROMIUM` — install-time Chromium download skip.

The legacy `PI_REVIEW_GATE_DDGS_HELPER` variable is ignored, so an inherited value
cannot substitute an arbitrary helper; production always resolves the packaged
`scripts/ddgs-search.py` relative to the loaded extension ([Web tools](web-tools.md)).

### Launcher freshness and installed-code trust

The Pi, sidebar, and web launchers share a quick current-state check. Packaged
installations use their full exact package version; development preparation
records a bounded application-input index and checksum. A current launch uses
recorded state and cheap path/identity/readiness checks, not a recursive
integrity scan of installed code, Node/npm implementations, or dependencies.
DDGS imports and `pip check` run when setup or repair is needed, not on every
current launch.

These records describe completed local preparation, not cryptographic
attestation of every installed byte or a sandbox against another process of the
same user. Necessary installation/provisioning validation runs during updates.
Updates use inactive managed outputs, and consumer ownership protects code still
in use; malformed or incomplete state never authorizes loading an unsafe path or
publishing an incomplete installation. See
[Launcher behavior](development.md#launcher-behavior) and
[WebSearch setup](web-tools.md#websearch).

### Session-host status IPC

The session-host broker and its child reporter share one authenticated, bounded
protocol. POSIX uses a fresh private directory (mode `0700`) and broker-owned
Unix socket (mode `0600`). Windows uses a fresh random public-Node named pipe in
the local `\\.\pipe\prg-st-<32 lowercase hex characters>` namespace. Windows
named-pipe access is governed by operating-system ACLs, but the public Node API
used here does not expose a restrictive security-descriptor or local-only
option. The broker therefore relies on the default pipe ACL and does not
explicitly reject remote clients; remote reachability depends on the effective
ACL and system configuration. No custom/private ACL is installed or promised.
The generated name is routing information, not a replacement for the POSIX
filesystem-permission boundary.

Both transports retain the same per-child random token and host-generation
checks, authentication-before-status handling, strict sequence and
request/session fences, bounded newline framing, and connection limits: at most
32 unauthenticated pending connections with a 120-second authentication
deadline. These controls reduce but do not eliminate
connection/resource-exhaustion risk. The named pipe is not encrypted; token
authentication does not protect traffic from interception, and neither transport
claims confidentiality in transit.

A compatible broker advertises a separate `application_event` frame for the
[host application log](session-host-alpha.md#host-application-log). It is
one-way diagnostic metadata on the current authenticated Pi connection. The
host supplies the row identity and accepts only known event families, fixed
labels, numeric observations and opaque identifiers. These observations are
not proof of delivery, do not advance status sequences and never authorize
operations. They are not published to peers. A child that can speak the
protocol can misreport its own activity; the log is not an audit boundary.

Status snapshots still exclude tool arguments, prompts, question text,
transcripts, and credentials. The bounded native current-file path is
authenticated deletion-guard metadata; it is not copied into sidebar display,
diagnostics, or persisted roster state. The separate authenticated
`spawn_request` command carries the workspace, title, optional routing and
creation choices (including the URL and optional branch for a clone) and a
bounded reference to staged prompt data. Its launch reply contains an outcome
and, for a clone failure, a fixed reason. There is no fixed prompt-length ceiling. The complete
prompt travels automatically in private temporary payload files rather than
inside a status frame, command-line argument, or environment value. The host
owns the fresh temporary namespace (requested mode `0700`); payloads are created
exclusively (requested mode `0600`) and consumed through confined, no-follow
regular-file reads with exact size, identity, and digest checks. Native
device/inode identities remain exact big integers; the private JSON handoff
encodes them as canonical decimal strings, including NTFS identifiers beyond
JavaScript's safe-integer range. Missing, changed, unsafe, or unreadable data is
refused, never replaced with a partial prompt. Cleanup is ownership-checked
against the staged object's exact identity, which stays pinned for the transfer
lifetime (an open descriptor on POSIX, a private hard-link continuity pin where
a retained handle would leave a removed name unreplaceable), plus its unchanged
declared size and digest: unknown, replaced, or modified entries are preserved
rather than deleted. A pin that can neither be created nor verified refuses or
preserves rather than guessing. A crash or uncertain cleanup can leave temporary
data for inspection; this is not secure erasure. On Windows requested POSIX
modes do not establish privacy beyond inherited OS ACLs; no custom ACL is
installed.

The prompt is not copied into status snapshots or status/sidebar diagnostics. For a
Pi child it is delivered to the new child's ordinary native Pi conversation, while the
supplied title appears through that conversation's normal native name/sidebar display.

For a Claude Code or Codex CLI child, the owning host stages the exact prompt as a
JSON array of string fragments in one exclusively created file (requested mode
`0600`) inside a fresh private temporary directory it owns (requested mode `0700`)
outside any workspace, and passes the provider only a short generated plain-word
instruction to read and carry out that file. The prompt never appears in argv or the
environment. A temporary path that could give the instruction option, slash-command,
file-reference, or multi-line structure is refused before the prompt is written. The
provider reads the file through its own normal file-read, trust, and approval
behavior; nothing is approved automatically and no permission, model, or reasoning
setting is added. The file is leased until the row's PTY and, for Codex, its owned
backend and relay have settled; cleanup then removes only the exact unchanged file
and the empty owned directory after rechecking identity, size, digest, and ancestry,
and preserves unknown, modified, replaced, or foreign entries. The plaintext,
no-secure-erasure, and Windows-mode limits described in this section apply to it as
well; no new Windows ACL is promised. After cleanup the file no
longer exists, even if the provider's history still names its path.

Temporary payloads contain plaintext and are not a same-user sandbox: other
processes with the user's authority can access them. This distinction adds no encryption, confidentiality
in transit, or new Windows ACL guarantee. Launch confirmation is not a receipt for
prompt execution or task completion; uncertain outcomes are never retried automatically.

This describes only the IPC transport. Windows native-host preflight,
manager/PTY integration, ConPTY behavior, and restoration remain incomplete and
require separate native-platform validation. This IPC support does not establish
Windows host parity, delivery readiness, security equivalence with the POSIX
filesystem boundary, or a private Windows ACL guarantee.

**Native provider status observation rides a separate one-shot family on that same
broker.** A hosted Claude Code row — and a Codex row this host does not front with its
own backend — can be armed per launch to report a bounded set of its own state through
the provider's own command hooks. Each hook
invocation is one short-lived relay: it authenticates with a token issued for that
single owned launch, sends exactly one bounded event — or one closed failure
reason — reads one fixed-size acknowledgement, and closes. The native family keeps
its own registration map, token, and delivery limits; it never becomes a Pi
reporter, never shares Pi status sequencing, reconnect handling, or command
authority, and a duplicate active id in either family is refused. A native
observation is bound to one exact row and one exact child-process incarnation, and
a retired capture generation can write nothing further. Recoverable source gaps
withdraw observations to unknown under the source's own stale-read fences;
a malformed or foreign-field observation is refused whole rather than partially
applied. This lane is observation only: it never authorizes, denies, or blocks a
provider operation, and it carries no Pi conversation identity, bootstrap, or
attestation. The managed Claude `statusLine` command has a separate display-only
sample type. The relay forwards the exact session ID and, when present and
valid, the bounded name and model ID. A fixed flag replaces an unusable name
so the host can process the model without clearing the title. Only a matching
current root proved by the live run can use these labels. A sample cannot establish conversation
identity or activity. Another process with access to the same launch
environment could supply display metadata.

**What the observer may and may not carry.** Only a closed allowlist of provider
event metadata — event name plus bounded, control-free identifier, label, and
transcript-path strings — and one validated numeric projection of that provider's
own background-task snapshot cross the wire. Question text, answers, prompt text,
tool arguments, tool results, transcript lines, terminal output, and arbitrary
provider fields are selected out before any frame is built and are never stored,
logged, or broadcast. The per-launch token travels in one child-environment marker
and never in provider hook command text, which is what lets one host's generated
hook command stay byte-identical from row to row; that marker is stripped from any
inherited environment before the fresh one is set. The observer's staged files live
in a freshly created private temporary root this host owns (`0700` directories,
`0600` files, exclusive creation, never inside a workspace), and cleanup removes
only the exact entries that one preparation created, deepest first, and only where
each is still the object it created — same device and inode, of the expected kind,
checked without following any link, and reached through the recorded root and
directories that still carry the identities they were created with (an unrecorded or
changed ancestor fails closed, and a symlink standing where a recorded directory was
is a different object, so nothing below it is removed through it). A directory that
now holds an entry this preparation never created is not removed and survives with
that entry. Artifact cleanup does not read or digest contents, so an in-place edit of a
created file keeps its identity and is removed with the rest. The lease is released
only after that row's provider source and PTY have settled.

**What this is not.** It is not a claim that the provider ran anything: there is no
heartbeat, queue, retry, or replay, so a hook that never fires or a relay that never
connects reports nothing: fields stay unknown. Source loss is lane-specific: a
transcript-only failure does not erase a count reported by an authenticated hook;
that number remains the last reported reading, not a value reconstructed from activity
or quietness. The
owner *does* read bounded bytes from the
exact provider-named JSONL file—Claude's native transcript or Codex's root-thread
rollout—to derive status metadata. Record text is not kept as a history, logged or
broadcast; this is not a transcript-free or attestation-grade channel. There is no `HOME` or
history scan, no session-directory search, no global clipboard watch, no raw
recording, no extra listener or port for the hook lane, and no second conversation. Arming the
observer changes no provider authentication, permission, model, or saved
configuration. It uses per-session observer configuration; a managed Claude
`--settings` artifact can replace the effective `statusLine` for that launch only.
The Windows candidate renders a command only for drive-qualified literal paths on
its closed allowlist for Git Bash and Windows PowerShell. The command directly
invokes the resolved Node executable with the resolved relay path, without a
PowerShell text pipeline or executable lookup on `PATH`. On refusal it stages
hooks only and does not arm title ordering. Native Windows shell qualification
and a real Claude startup title and manual `/rename` check are still pending.
The host never replaces an operator-supplied `--settings` flag. For a hosted Codex
row it adds no observer flag, marker, or artifact of its own. It writes nothing to
global or project settings,
plugins, or any trust record, and bypasses no workspace-trust, sideload,
marketplace, hook-disabling, or hook-review gate — those operator decisions can
withhold the observation entirely. A provider's own task and shell numbers are
activity facts about that provider's harness: they never enter this host's
conservative background-ownership channel, so no provider reading — including a
displayed rest — ever authorizes an idle-only stop or
removal. See
[Native status observation](native-sidebar-agents.md#native-status-observation).

**An owned Codex row observes through a private local relay instead.** For such a row
this host starts one provider app-server child on numeric IPv4 loopback with an
operating-system-chosen ephemeral port, authenticated by one fresh capability token of
which only the SHA-256 digest ever reaches that child's generated arguments, and the
row's interactive client is pointed at a private relay this host owns in front of that
backend. The relay forwards the provider's own bytes unchanged — the only rewrite is
the `Host` header, which has to name the backend it dials — originates no
application-layer message of its own, never subscribes, starts, resumes, forks,
retries, answers, or approves anything, and refuses a second concurrent client; its
read-only tap emits only closed metadata projections (opaque ids, closed enums,
booleans, counts) and never prompt, command, output, question, option, answer, path,
model text, or error text. For authorized peer discovery the tap separately
keeps one bounded model ID for the selected thread on the live connection.
It contributes no activity, identity or delivery proof.
The row's status then comes from one read-only connection
to that same backend, which never replies to a provider request, so a live approval or
question prompt can never be resolved by this host. Those two loopback listeners belong
to that row alone and are closed with it; no routable address is bound, no port is
scanned, no shared or unauthenticated daemon is adopted, and no provider credential is
read, written, or migrated. The backend child inherits the same native configuration
and authentication the interactive client does, and this host arms no observer hook of
its own for such a launch; the only hooks it can add there are the opt-in automatic
review hooks described next, on the backend child only. Retiring the observer closes only its own connection,
watcher, and timers: the relay keeps forwarding, and the owner's stop of the row's own
resources — backend, relay, and PTY — is unchanged, and nothing about that row is
reported settled until each of them proves its own actual end. Named `SessionSpawn`
preparation and an admitted Codex `E` rename use separate bounded connectors to
that row's exact private backend. They do not write through the observer or the
TUI relay, send turns, answer provider requests, or extend the provider's trust or
permission configuration.

**Automatic review of a hosted native row is a third, separate broker family.** It is
off unless the operator turns on a provider's toggle. When armed, one launch gets two
blocking command hooks, `UserPromptSubmit` and `Stop`, whose relay authenticates with
a token issued for that one launch by a review registration that shares nothing with
the status observer's: its own child-environment marker
(`PI_REVIEW_GATE_NATIVE_REVIEW_BOOTSTRAP`), its own token, and its own bounds, so an
observer token can never act as verdict authority. That marker lives in the hosted
provider's own environment, so a process the provider spawns can read it and reach the
broker with it; the broker accepts only that row's `native_review_request` carrying a
matching backend and generation, so the worst such case is spurious review requests for
that same row — reviewer cost and held request slots — never another row's verdict and
never a forged pass for another row. A review request holds one
connection open until the host answers; the host's answer is the only thing the
provider receives, and a relay failure never fabricates a decision — the provider then
proceeds on its own default, which is reported as not reviewed. When the provider
abandons a hook (timeout or interrupt), the relay notices its parent is gone and
closes, which aborts the review. Claude Code receives the hooks through a
temporary review-only plugin directory removed with the row; it never receives a
second `--settings`. An owned Codex row's backend receives two `-c hooks.*` entries
that run one stable script kept in the host's state directory: the script is
rewritten only when its contents change, and a link or foreign file in its place is
replaced rather than followed. Like Pi's own data, the lane's directories are created
private as a best effort (`0700` on POSIX, a protected DACL on Windows). Host
startup checks the private state directory and stable hook separately, not the
permissions of Pi's agent directory or the temporary directory. A sandbox grant such as
the one a default Codex Windows sandbox install adds to the Pi agent directory and
`%LOCALAPPDATA%\Temp` leaves automatic review working. Whoever can write there can
already change Pi's own settings and extensions, and the review is advisory. Codex
itself asks the user to trust that hook once; the host never writes Codex's trust
records and never passes a hook-trust bypass. The reviewer runs through the same review
pipeline and reviewer configuration as Pi's own automatic primary review; a non-Git
row's checkpoints live in that row's own directory under the host's state directory,
removed with the row only after an identity check confirms it is the directory the
host created (cleanup never deletes anything else). A correction it requests is an ordinary model turn that stays subject to
the provider's own approvals. See
[Automatic review of hosted native sessions](review-workflow.md#automatic-review-of-hosted-native-sessions).

### Windows native credential storage

Native session hosting and its MCP relays protect the credential artifacts
Review Gate creates, including private bootstrap files and Claude attachment
routes. They apply and validate private permissions on those artifacts. They do
not inspect the ACLs of operator-managed ancestor directories, classify the
principals on those directories, make exceptions for sandbox products, or change
existing operator directory permissions. A Codex sandbox grant on the Pi agent
folder or a launch-artifact parent is not by itself a reason to refuse.

This accepts a residual risk: a principal that can replace or redirect an
ancestor directory may redirect access to an artifact, even when the artifact
itself has private permissions. This includes substituting the generated MCP
configuration before Claude opens its file path. Review Gate still passes that
configuration by file path; it does not try to restore the ancestor guarantee
by other means. Sandbox principals are not inherently trusted. This policy does
not change the separate Network identity or pairing protections.

### POSIX group-writable ancestors (umask 0002)

The same boundary applies on Linux and macOS. A modern Ubuntu default install
uses umask `0002`, so `~/.pi` and `~/.pi/agent` are typically `0775`. Group
write on a directory outside Review Gate's control is the operator's choice and
is never a reason to refuse, much as ssh accepts a private `~/.ssh` under a
group-writable home. The native MCP relay's path check therefore refuses an
ancestor only when it is world-writable and not sticky (unless a private
ancestor above it shields the path). It still requires every component to be a
real directory owned by root or the current user, and it still requires the
directories and files Review Gate creates for its own credentials, such as the
session-host state directory, the launch artifact root, and the bootstrap file,
to be private and owned by the current user.

Claude inventory, restore and version checks accept group write on the
executable itself as well as its ancestors. The same policy applies to Claude
inbox directories. This does not make `session-host/` an operator-managed
ancestor: the host checks that directory and its recognized private state
before loading sessions. The MCP name and terminal diagnostics also require
a private state directory on POSIX.

Trust the groups with write access to these paths. Their members could change
an executable or redirect a socket or artifact path even if the artifact
itself is private. On Linux, group mode bits also include the POSIX ACL mask,
so this trust extends to writers granted access through that mask.

### Session-host peer network (optional)

The optional `pi-review-sessions` host can expose a **Network** sidebar for
explicit pairing, remote session rows, one deliberately selected row's native
viewport with native input and copy, owner-routed Close, Create, Rename and
prompted `SessionSpawn`, one chosen owner's saved conversations, and optional
editing of an owner's persisted Review settings. Every operation is performed
by the owning host on its own children and files. Ordinary Pi sessions and the
standalone review-gate launchers are unchanged and start no peer listener or
client. This optional surface carries no readiness certification: it does not
certify two-machine operation, native-Windows UI, physical input, physical
clipboard delivery, mobile, browser, or release readiness.

The transport is direct TLS/WSS with generated self-signed certificates. The
authority for a peer is the exact subject-public-key information proved by its
TLS handshake, not a CA-issued certificate, public domain name, SSH identity, or
QR/code ceremony; no CA, domain, or other certificate-management service is
required or consulted. First contact accepts an unknown key only through a
bounded local human confirmation: accepting that key without independently
comparing its fingerprint does not defeat an active interceptor during the first
pairing, and later pin verification protects continuity rather than the
authenticity of that first acceptance. A remembered key that changed, a missing
initialized trust document, or a mismatched receiving identity fails closed. An
explicit Connect does not replace a changed known key; only removing the
destination and re-adding it starts a fresh confirmation. A key approval, a new
incoming request, and a grant are separate facts. Directional grants are
independent: A approving B does not grant A access to B. The Review settings
opt-in lets any normally authenticated connected peer configure those saved
values; only enable it for hosts whose paired peers you trust with those
settings. The owner checks the opt-in for both load and save. The opted-in
surface includes scheduled instructions, worker and reviewer choices, and
Browser permissions, but not Network settings, separate host permissions,
credentials, or hidden worker environment values. It never reconfigures a
running session.

**Reverse access and relay.** When both endpoints negotiate `pi-peer-routes-v1`,
the authenticated roster connection can carry separate logical roster and
content channels. Both endpoints must enable bidirectional sync for the
accepting side to use the dialing side's sessions. This requires a current
grant on the dialing side, including explicit approval if the grant is new.
Disabling bidirectional sync withdraws the reverse path and preserves the grant.
A saved key by itself confers no permission.

For A accessing C through B, A needs access to B and B needs access to C.
B must enable forwarding and C must allow relay. C delegates to **every
directly authorized relay** with access to C. B authenticates A, enforces
that boundary and only advertises directly reachable, opted-in origins.
C sees B as its requester and applies all owner permissions to B, including
the separate Review settings and history deletion policies. A does not
need its own grant on C. This extends trust to B's authorized viewers.

TLS protects each leg separately. B can read or alter forwarded data and
asserts the origin's identity and name to A. A compromised B can misrepresent
a route or exercise its own permissions. Enable relay only with trusted peers.
An advertised key is used to match routes and never establishes a direct pin
or a grant. The exact public key identifies an origin even when labels match.
A route through a second relay is refused. A lost route cannot transfer
pending writes to another channel. See [setup](session-host-alpha.md#bidirectional-connections-and-relay).

Human consent for an incoming request and for a first-use server key is bounded
to two minutes, which is an approval deadline, not a trust or grant lifetime.
The dialog latches the exact name, fingerprint, and endpoint captured at arrival
(an endpoint that was not provided stays unknown), and its controls authorize
only after the exact current frame was actually written; a resized or
semantically changed frame must be written again. Incoming arrivals raise a
persistent roster alert without stealing focus from the native owner, and the
default-on bell is one best-effort attempt per arrival with a menu opt-out;
muting it never hides the visual alert. A hidden or narrow sidebar may show a
bounded alert band that reserves real rows and can resize or reflow the local
child; it offers no approval control. Approval applies only to the exact live
request and expires with the window; closing the view cannot invent a decision.

Trust and preferences are stored separately. The protected trust document holds
the local identity, accepted peers, directional receiving grants, and remembered
outgoing server keys; it has no age-based expiry: outgoing pins persist until an
explicit Remove of their destination, and receiving permission persists until an
explicit Revoke. Hosting intent, the Auto and bell settings, the viewer-side
Remote input/copy setting, the owner-side remote history-deletion exposure
policy, the owner-side remote Review settings opt-in, and saved destinations
live in a separate protected preferences document, so changing a display or
owner policy setting does not create an identity, a peer-key directory, key
material, or a listener. Remote input/copy and remote history deletion default
On when omitted; remote Review settings defaults Off and is omitted when Off.
A present non-boolean value makes the whole document unavailable. Both documents require verified actual operating-system protection
(owner/private modes and supported ACL checks, or Windows owner/DACL evidence)
before private or preference bytes are written. They are not encrypted at rest
and use no OS credential-store service. Unknown, malformed, oversized,
unknown-version, missing-initialized, or unsafe documents are refused untouched
with a fixed sanitized reason and object name: opening, reading, or saving never
repairs, resets, or rotates them, and there is no backup search, sweep, or
silent default overwrite. The one exception is an explicit, human-confirmed
permission repair of the five fixed existing Network items, offered only for an
access-permission refusal while Network is inactive and authorized only by its
actually written confirmation. It changes protection only, never contents, keys,
owners, the agent directory, its ancestors, or other files, and it reopens
nothing: Network stays unavailable until a deliberate restart (see
[Repairing Network storage permissions](session-host-alpha.md#repairing-network-storage-permissions)).
Same-account and OS-privileged access remains outside this boundary. Repairing
protection keeps the same key and cannot undo an earlier disclosure; retiring a
possibly exposed key is a separate manual procedure that discards all pairings,
described in
[Manually replacing the network identity](session-host-alpha.md#manually-replacing-the-network-identity).

A host with no saved network preferences creates no keys, preferences, trust
document, listener, or connection at startup. Startup initializes no network
state: it reads saved state and restores an explicitly saved hosting setting and
schedules an eligible remembered Auto setting. A listener binds only an address
and port the operator actually submitted. When nothing is saved yet, the Network
pane prefills the editable suggestion `*:8088` as a local draft: `*` requests
one dual-stack listener (the transport maps it to a single `::` listener that is
not IPv6-only, so IPv4 and IPv6 share that one handle), while an explicit
`0.0.0.0` stays an IPv4-only request. A fresh host stays off; showing or editing
this draft neither persists it nor creates an identity or listener. Enable or
Apply explicitly submits the listener draft. Unknown, unavailable, or unsafe
settings are never filled in with that suggestion or enabled. No other address
or port is ever substituted as a fallback, an address that cannot be bound fails
with its own error, and the application adds no discovery, SSH, or extra
listener. Auto reconnect is off by default and attempts only previously
connected destinations after startup or an unexpected loss, when a pin is
currently remembered, no explicit suppression applies, and no terminal
authorization failure has occurred; it never pairs, prompts for an unknown key,
or replaces a changed pin. Disconnect keeps the association and suppresses
automatic attempts until an explicit Connect, including across restarts. Remove
forgets only this side's saved endpoint and remembered pin, and Revoke removes
only this side's current receiving permission. Neither changes the opposite
direction, stops a remote session, or shuts down the owning host. Shutdown
closes only this host's owned local network resources and retains
agent-directory ownership when local settlement is unconfirmed; it never waits
for or claims a remote receipt or remote work outcome.

The roster lane is a projection of the owner's roster. By itself it grants no
control. Control exists only through the separately negotiated native I/O bridge
and the owner-routed Close, Create, Rename, prompted `SessionSpawn`, and Saved
operations described below, each re-authorized and performed by the owner. Roster rows carry bounded
display facts, including the exact owner-side workspace path, and never the
native current-file guard, agent/account directories, configuration, providers,
credentials, prompts, transcripts, question text, terminal/output bytes, or
image data. A lost projection is stale or unavailable, never idle or zero. A row
the owner hosts as a native provider session projects the same bounded display
facts, and an unobserved field stays unknown.

When negotiated, direct and relayed roster subscriptions also share the
owner's OS, native architecture, free RAM, CPU usage, and local volume mount
paths or drive names with free space by default. These observations are
untrusted display data, not instructions or grants. Discovery filters limit
what reaches the model, not what the authorized roster viewer receives.

A hosted child's `SessionSpawn` that names an exact discovered `host` travels on the
same roster lane under the optional `roster-session-spawn-v1` capability. It
requires the authenticated route and directional grants described above on
each leg. It never connects,
pairs, requests or renews a grant, or retries. The owner re-authorizes the request,
validates the workspace on its own filesystem, and admits a native kind only from
its own current catalog, with no fallback to another host, kind, or configured
worker profile. The prompt crosses the authenticated channel as exact bounded
fragments and is not projected into roster rows, status, or diagnostics. An
uncertain outcome is `unknown` and never claims that no child exists. The
read-only `SessionHosts` listing of reachable destination ids, their display
labels, observed kinds and resource observations is descriptive only (a label is never identity
or a selector, and optional messaging IDs convey no authority). It is not a grant, a pairing, or a
launch receipt, and every spawn is validated again. The optional `roster-native-availability-v1` capability
only describes whether an owner's native catalog came from a fresh launch probe; it
grants nothing, and a catalog without it has unknown availability.

Directory-only workspace creation is explicitly request-scoped. The boolean form of `createWorkspace`
defaults to `false`, and terminal/Android New opens in existing-workspace
mode. A child's `SessionSpawn` schema offers the field only when
its own host declares that its routed spawn handler honors it; elsewhere an
explicit `true` is refused before anything is staged or sent. Opting in uses
recursive filesystem directory creation only on the selected destination, for any
of the three session kinds; the requester never creates or resolves the requested
workspace (a remote `SessionSpawn` still stages its existing private prompt payload
locally as before), and creation runs no shell command, Git operation, or
provisioning. Existing directories are reused and OS
permissions are unchanged; file and permission errors use the existing
workspace/launch error path. Creation is not transactional: partial parents may remain after
failure, and created directories remain after a later launch failure, with no
automatic cleanup, rollback, or retry; a failed or refused launch is not evidence
that no directories changed. The optional `roster-create-workspace-v1`
capability describes implementation support, not authority: a `true` request
toward an owner without it is refused, never silently ignored, while off/omitted
requests are unchanged.
It adds no `SessionHosts` fields or authorization, native, or review settings.

The separate clone form of `createWorkspace` allows an authorized session
creator to ask the owner to contact an HTTPS or SSH repository using that
owner's Git configuration, credentials and network access. Only use this with
trusted peers and repositories. A relay can see the repository URL and branch.
Do not include secrets. Requests cannot specify local sources, inline
credentials or custom transport helpers. The owner's Git configuration,
including URL rewrites, applies. Git clones directly to the requested path
and its exit status determines success. Use a path under your control.
The host does not protect against concurrent changes to that path or
verify the worktree independently. Cloning grants no project trust.
A negotiated `roster-clone-workspace-v1` covers the request and fixed
failure reasons on the existing create and prompted spawn lanes. It grants
no access. Failure reports exclude raw Git output. For a clone, review evidence
replaces the creation arguments with a fixed marker and omits the destination.
The session roster still shows the workspace as usual. Partial files may remain,
and neither a lost reply nor a failed launch implies a rollback.

A negotiated `roster-recover-v1` lets the same authorized peer ask the owner to
reopen one stopped or unavailable row. The request names only the owner's current
run and row. The owner re-checks the grant before it starts anything and applies
its own conversation, workspace, and ownership checks, so a peer cannot choose a
conversation, path, or command. Such a peer also sees the owner's remembered
sessions that have no process, and may remove one with the existing Close request.
It grants nothing that session creation and saved resume did not already grant.

One deliberate local selection may instead display one exact owner row's native
viewport, on the additive content lane of the same TLS/WSS listener and `/app`
path, under the same exact TLS-proved peer key, current remembered pin, and
directional receiving grant. It adds no second listener, daemon, manager,
permission kind, controller lease, trust document, or stored state. That
viewport is the owner's own visible native frame — ordinary conversation and
terminal text with its generated styling, cursor, Unicode cells, and the bounded
typed PNG images, placements, and text fallbacks the native surface already
produces — carried as one complete, bounded, atomically assembled transfer. It
is not a transcript, a raw PTY or terminal-control stream, and it carries no
separate private configuration, provider/credential, authentication,
current-file, structured-question, or hidden telemetry records. Rows that are
not selected stay metadata-only, and a session nobody selected is neither
watched nor resized for that viewer. Visible terminal text can itself be
sensitive, and displaying the deliberately selected row is the intended
behavior. A published view must still match the current selection generation,
destination, owner run, and owner row, plus the owner's subscription identity,
monotonic publish sequence, canonical geometry and revision, and the exact
native conversation tuple when one is known (an unknown tuple is not guessed);
only the frame the writer actually committed identifies the drawn source.
Carried input modes are inert rendering facts. There is no invented view-only
permission kind: this display is part of the same implemented grant scope, a
lost stream is stale or unavailable with the deliberate target preserved, and no
local row, sibling destination, or silent fallback replaces it.

Remote keyboard, canonical mouse, whole text paste, and text-copy transport ride
that same content lane through a native I/O bridge that normal production Main
enables by default; there is no CLI, environment, or configuration flag,
live-child retrofit, human handoff, or system-environment change.
Each viewing sidebar has its own remembered Remote input/copy setting (default
on). Turning it off stops only that viewer's forwarding of input and copies for
the remote pane it displays; it never disconnects, revokes, changes owner
Hosting, Auto, or another viewer, and it does not cancel owner work
that was already accepted. Unavailable or malformed settings are treated as off,
never as the default. `native-input-copy-v1` negotiation is explicit and fixed
for the coordinator's lifetime. Every protected write is re-proved against the
actually written, uncovered, Main-focused viewer frame plus current owner facts,
the current TLS-proved peer key, remembered pin, directional grant, endpoint,
subscription, selection, and the viewer's current setting. That dynamic proof
runs before every write and is re-checked after callback reentry; an actual
setting change (including Off and back On) invalidates earlier admissions and
written receipts, and the source token is descriptive rather than a grant or
lease. A whole paste is validated up to exactly 1 MiB of decoded UTF-8 before
one PTY handoff and is never truncated, and a completed copy reaches only the
one viewer the host attributed it to when the copy was captured. Input submission reports `not-sent` only before any
transport-write invocation, `submitted` only as local transport completion, and
a possibly invoked loss or source change as `unknown`, with no replay, retry, or
cancellation claim. Several viewers may control the same owner row
independently, and the owner's own Main need not display it.

The optional `native-input-startup-v1` capability, which depends on
`native-input-copy-v1`, lets an authorized viewer answer a native startup prompt
such as `Trust project folder?` with ordinary keys before the child has a
conversation. Startup authority is explicit rather than inferred from a missing
tuple. The host admits a startup submission only under that separate token
domain, and only while the row still has no conversation. The owner's
registration closes it at the first accepted status, disconnect, or exit. A
startup source has no native session field and its own token domain. Pi's trust
decision and persistence are unchanged, nothing is trusted automatically, and
because a startup submission names no conversation tuple it cannot complete as a
viewer-routed copy. A paired-host
`SessionSpawn` uses the roster lane described above, not this content lane, and
human handoff remains unimplemented. Close remains owner-routed from the
requesting sidebar's actually written highlighted row, as described below.

The optional `native-input-cli-v1` capability, which also depends on
`native-input-copy-v1`, extends the same content lane to rows the owner hosts as
a native CLI child (`claude` or `codex`) instead of a Pi conversation. Such a row
has no Pi registration and no Pi conversation,
so its bytes are handed to that row's PTY raw, exactly as on a Pi row and exactly
as the owner's own Main
types them. The source states phase `native-cli`, the recorded backend, and no
native session field, under a third token domain whose commitment key is private
to the current process incarnation: a replaced child invalidates every identical
public fact instead of accepting a re-labelled handle. This is terminal-process
control only, never an attestation of provider conversation state. A hosted provider
row's own text copy rides this lane on the optional
`native-copy-cli-v1` capability, whose frames name that row's backend rather than
a Pi conversation, and it is
described under
[Session-host clipboard transport](#session-host-clipboard-transport). Every other
fence is unchanged: current owner
facts, live ownership of that exact PTY, a non-stopping row, current input modes,
geometry and policy generations, bounded dispatch, and the viewer's own Remote
input/copy setting. A peer that never negotiated the capability publishes no such
source, and one that sends such input without negotiating it is refused as a
protocol violation with zero bytes written.

The optional owner Close capability runs over the existing roster channel, not a
new listener or permission kind. The current TLS-proved key, pin, and owner's
receiving grant authorize each request and each result write. Main's same owner
provider checks the exact run/row and real idle/exit facts; no selected content
stream, native tuple, viewer or controller lease is required. Accepted work
remains owned by Main after channel loss or revocation, while unauthorized
replies are withheld. A send attempt or acknowledgement is not process exit:
lost replies remain unknown, no request is replayed, and only owner observations
remove the projected row. Saved history is never deleted. A queued logical
highlight grants nothing; direct requests need the current complete written
highlight. Busy or unknown activity needs the requesting sidebar's exact written
confirmation target/generation/token/current geometry, synchronously rechecked
and consumed once. Neither the confirmation nor direct Close relies on the
native conversation tuple, epoch, selected stream, viewer or controller lease.
An owner's confirmation-required result arms only the next deliberate Close,
never an automatic dialog, retry or confirmed request. These reminders are not
authorization and are not silently evicted for another still-valid target. See
[Owner Close transport](session-host-alpha.md#owner-close-transport-foundation).

The optional owner Rename capability (`roster-rename-v1`) uses that same roster
channel, exact TLS-proved peer key, remembered pin, and current directional receiving
grant. It grants no new permission kind and needs no native input/copy setting or
content-stream selection. The request binds the exact destination, owner run, row, and
observed native session id/epoch; the owner uses its existing native rename operation
and verifies the result. Only authoritative inventory metadata updates displayed names;
there is no requester alias or duplicate name store. The requesting sidebar's written
row and edit interaction fence its intent, while replaced identities, capability loss,
or unavailable authorization refuse rather than retarget or fall back locally. A
possibly submitted rename with no confirmed result remains uncertain and is never
replayed automatically. Losing the form or channel does not cancel or roll back
owner work already admitted, and late replies cannot acquire another form's focus.

The separate `roster-codex-rename-v1` capability uses the same pinned connection
and current directional grant, but binds the current Codex thread through an
opaque owner selection, not through a provider thread ID or the Pi session tuple.
The owner rechecks the selection and authorization before the write; only a
matching provider read-back confirms it. The retired caption capability supplies
no authority and no fallback. Claude's sidebar name guide sends no rename request.

The optional owner Saved capability (`roster-saved-v1`) also rides the existing
roster channel under the same key, pin, and grant checks; acknowledging it
grants nothing. It lets a viewer browse and search one chosen owner's full
saved-conversation catalog in bounded windows, resume a conversation as a new
owner-owned child, and delete one saved file there. Rows carry the owner's own
session id, saved file path, caption, and recorded workspace exactly, presented
through the Local picker formatter. The chosen owner's saved file paths do cross
the network as display data. The roster's current-file guard still never does.
Displayed paths are never request authority. Requests name only opaque
owner-issued catalog/result/entry handles and the exact owner run, and the
requester never resolves, opens, stats, or deletes a displayed path locally. No
file contents, transcript, search index, or history sync crosses, and there are
no separate agent- or project-directory fields. Directory names that appear
inside a displayed saved file path or recorded workspace are still visible.
Resume uses the owner's existing native Saved admission and duplicate-open
guards.

Remote deletion is gated by the owner's own **Allow remote history deletion**
policy (default on, explicit Off remembered). That policy is independent of any
viewer's Remote input/copy setting and of the owner's own local Saved deletion.
The description a viewer sees is not a grant. Unknown or Off hides delete and
blocks the viewer's prepare/Delete at admission and actual queued send. The
owner independently reads its own policy once at admission of each incoming
prepare or confirmed request: Off refuses before provider work; On allows that
request through the ordinary independent safety checks. Later preference changes
alone do not revoke it. A transient Off followed by On before sending does not
invalidate a still-owned target or confirmation; an already-refused attempt is
never retried or reopened automatically. At mutation the owner still re-checks
the channel, grant, exact run, and saved-file facts. Its one session manager
then performs one guarded native operation: a final caller authorization, a
private census of its own children, and non-reentrant native filesystem checks
before each `trash` or unlink handoff. It keeps the existing refusals for live,
unknown-binding, current-file, or reserved conversations and for canonical-path,
header, or file-identity replacement. Requests from the viewer need the actually
written picker or confirmation frame, consumed once and re-proved inside the
ordered write. One Saved request is pending per channel. Busy mutation requests
are not retained for later submission; ordered transport writes re-check
authority at dispatch. No mutation is replayed or retried, and an unconfirmed or
unknown outcome stays so. See
[Saved conversations on a connected owner](session-host-alpha.md#saved-conversations-on-a-connected-owner).

### Session messaging

**Allow inter-session communication** defaults to Off. It applies to all eligible
independent sessions on the host. Enabling it shares host and session names,
workspace paths, harness and available model and activity metadata with authorized
peers. Background activity shares task and shell counts, not their titles,
commands, output or process IDs. Native model IDs are shared as reported and may include cloud account
or deployment identifiers, for example in a Bedrock inference profile ARN.
An unnamed Pi session uses a shortened first message as its title.
Discovery and sender labels can expose up to 35 columns of that message
to authorized peers and relays. Rename the session to replace this preview.
Discovery excludes transcripts, tool arguments and private provider
conversation IDs. When Pi tool protection covers `SessionSend`, the audit
can expose the entire message and address even if delivery never happens.
The context budget may truncate the proposal. Pi sends the audit request
to the selected model provider for built-in audits. External auditors can
forward it to other services. Auditor session retention can save the
generated request locally.

A message becomes part of the normal receiving
conversation and may be retained there or sent to the recipient's model provider.
Both the sender's and recipient's [review evidence](review-workflow.md) can
include the message. This can expose the text to configured reviewers and
retain it in review bundles and recovery data. Secret redaction is best effort.
Treat every recipient, forwarding hub and reviewer as trusted with the text
you send.

The host derives addresses from its persistent public key and the harness's
verified conversation identity. Claude addresses include a digest of the
transcript path from the authenticated root start, so reusing a provider ID
on another transcript cannot receive replies addressed to the original.
An explicit clear invalidates the old address even after a later resume.
The running host keeps one random value per cleared Claude ID in memory.
If Claude reuses both the ID and path, a host restart loses that distinction.
Messaging never reads transcript contents or saves a reset log to disk.
Addresses identify a destination and grant no access. Local dispatch
requires a current, independent root registration on each side. Remote
dispatch additionally requires both sides of every link to
enable bidirectional synchronization and authorize each other. The single
relay authenticates each leg and vouches for the source on the forwarded
leg. The endpoints rely on that hub for confidentiality and attribution.
Both origins must be shared for the return path. The hub can forward while
declining to expose its own sessions. Changing the route does not replay a
message or give its reply address a lasting grant.

For a newly opened or restored Codex session, the host can wake the
initially selected conversation before its first user turn. This requires
a verified start or exact restore on the original connection, a supported
backend, and a live workspace check that confirms the session is idle.
A pending first turn, approval, unresolved question, stop or loss of proof
blocks the wake even when automatic review is off. This permission applies
only to session messaging. Subtask callbacks still require a first turn.

Each delivered message carries the host's own warning that peer messages
cannot grant privileges or satisfy approvals. Treat the quoted body and sender
names as untrusted data. Recipient permissions, reviews and human prompts still
apply. Native providers can report incoming messages as prompts. The review
gate still reviews the turn. It reserves the SessionSend notice and sender prefix so a
callback cannot resume capped correction or become human guidance in a
review bundle. See [live messages](session-host-alpha.md#live-messages-between-sessions)
for setup and delivery outcomes.

### Session-host clipboard transport

Raw child OSC 52 is never passed through to the outer terminal. Each hosted row —
a Pi row or a hosted Claude or Codex row — opts its own terminal surface into one
closed text-copy capture, and no other surface accepts a clipboard control at all.
The capture parses rather than relays: exactly one standard clipboard-selection
field (empty is the standard spelling of the default selection) and exactly one
payload; a clipboard **query** is refused outright, because this host never
answers one and never sends clipboard content back toward a child; and the
payload must be canonical base64 decoding to non-empty strict UTF-8 text inside
the 100,000-character producer bound (at most 75,000 decoded bytes). Binary,
empty, malformed, or over-bound payloads are refused whole and never truncated,
no control sequence is re-emitted, and capture is bound to one row and one
child-process incarnation.

**What the trust is.** The host is the only writer to a child PTY it owns, and it
writes raw bytes: the owner's own keystrokes, terminal-protocol replies the host
generates itself, and input admitted from one paired viewer after the host's own
checks. There is no per-input authentication between host and child and no
producer stack proof. A copy request that appeared inside the PTY this host owns
and opened for that child is accepted alike whether the hosted agent's own UI, a
tool it ran, or a program it started wrote it — the fence is the owned PTY, not a
verified producer gesture. That is the same model for a hosted Pi row as for a
hosted Claude or Codex row, and it is an application integration fence, not a
sandbox against trusted executable extensions running with the user's process
authority.

**Who receives it.** Attribution is host-side last-input: the recipient is the
origin of the most recent **actual accepted** nonempty input this host forwarded
to that exact row — the owner's own local Main input, or one viewer's admitted
input — never a currently selected form, a refused or rejected request, a
received copy request, or a terminal protocol query/reply. It is frozen when the
host accepts the copy, so input arriving later never retargets a copy already in
flight, and the ordinal that travels with it is that routing convention rather
than causal proof. An owner-routed copy keeps its own live-row and
actually-displayed-Main proof: current row, live child, Main focus, uncovered,
current geometry, and no open form, so a stale, hidden, covered, sibling, or
shutting-down owner cannot write the client clipboard. A viewer-routed copy
travels only to that one viewer's own copy sink, never to a sibling viewer and
never falling back to the owner's outer terminal or local clipboard, and only
while that viewer's own written, uncovered, Main-focused frame and its
**Remote input/copy** setting are current; the full payload is retained up to the
unchanged 100,000-character producer bound. Ineligibility delivers nothing at
all: no fallback to the other peer, no broadcast, no retry, no queue, and no
global clipboard monitor, and a row nobody has typed into copies nowhere.

Hosted Pi children are started with Pi's own static `PI_CLIPBOARD_OSC52=1`
capture flag, so Pi emits that standard request without the host disabling Pi's
native clipboard helper. The flag stays inside the hosted process tree;
standalone launches and the system environment are unchanged. A Pi viewer copy
names that row's current native conversation tuple. Before writing viewer input
to the PTY, the host re-verifies the scope token against the row's current tuple,
or against the separate startup token domain while startup input is open. A
stale submission writes no bytes. This is a host-side admission check, not a
child-side check when Pi consumes bytes already written to the PTY. No native
Pi change or live retrofit is involved.

A hosted provider (Claude or Codex) row keeps its own wire family on that lane.
Its copy frame carries the tuple-less hosted source and an event naming only that
row's recorded backend under the optional `native-copy-cli-v1` capability, which
is negotiated only beside native IO and hosted native CLI input, so no Pi
conversation identity is invented and the two producer families never mix on one
frame. Existing pairing and
consent, the per-viewer Remote input/copy setting, and the actual
written/uncovered/current-Main/source/backend/PTY-incarnation/geometry/run guards
are all still required. A hosted Codex child is additionally given `HERDR_ENV=1` —
the one value of an undocumented upstream branch, reviewed at the pinned
`rust-v0.167.2` tag, under which Codex writes that extra terminal request *beside* its
own native OS clipboard write — applied to that composed child environment only, after
every environment source merged, so the host-owned mode intentionally wins for that
single key and reaches no other child, no Claude or Pi child, and never the host
process. No `SSH_TTY`, `SSH_CONNECTION`, `TMUX`, `TMUX_PANE`, or `STY` value is faked.
Pretending to be an SSH session would also switch off Codex's own clipboard-text
read, right-click paste, and local image links; multiplexer markers have other
unrelated effects. Because the provider's own OS write continues, the
host's forwarding is additional to the one controller it routes to, never a guarantee
that the owner's clipboard was untouched. tmux/screen DCS-wrapped requests are not
captured, the evidence is focused synthetic capture and wire testing with synthetic PTY
children, and "captured" means only that the owner accepted the request and wrote the
outer one — not that any desktop clipboard changed.

The selected text is transient transport data, not a new diagnostic, roster, or clipboard
history. Ordinary native local-helper copying and downstream
terminal/multiplexer permissions are unchanged. Sending a request cannot attest to the
client OS clipboard; the host says to paste on the client to verify. No clipboard read,
paste, bidirectional synchronization, image transfer, or new network service is added.
See [Session-host clipboard copying](session-host-alpha.md#clipboard-copying-over-ssh).

### Session-host global roster and single-host ownership

The optional `pi-review-sessions` host stores one ordered sidebar roster and one
exclusive ownership record in the canonical Pi agent directory's private
`session-host/` subdirectory. Both are ordinary user-owned files: the roster
holds only remembered session ids, explicit workspaces, and bounded display
names (never transcripts, tool arguments, question text, or credentials), and
the ownership record holds an opaque host id, the owning process id, and the
agent directory path. The state directory is created mode `0700`, the roster is
published mode `0600` through a same-directory exclusive temporary file plus
atomic rename, and the ownership record is created mode `0600` with an exclusive
create. Both files are read descriptor-based with a pre-open type check and a
bounded, never-blocking, no-follow open, so a symlinked, FIFO, device, replaced,
oversized, or malformed entry is refused instead of being opened, followed, or
read; an unsafe entry is preserved untouched. That exclusive create is the whole
arbitration: an existing or unreadable ownership record refuses startup before
any child exists, and the record is never stolen, repaired, or bypassed by
process inspection or signalling. Ownership acquisition and producer cache
reclamation also share one short-lived coordination entry in that private
directory (`host-coordination.lock`, mode `0600`, owner pid) so an
already-authorized destructive reclamation cannot delete this host's prepared
runtime while it becomes the owner. That entry is a mutex with a fixed
publication protocol, not a second lifetime record: the complete record (`pid`
plus one exact per-platform start token — `linux:<boot>:<starttime>` from that
single pid's `/proc/<pid>/stat`, `darwin:<ps lstart>` from one targeted `ps`
query, or `win32:<StartTime>` from one targeted native query) is written in a
private candidate and published with an atomic no-overwrite hard link, so a
reader never observes a half-written entry. A record is honored only while its
pid is alive and still reports that token, so dead, malformed, or pid-reused
metadata is reclaimed confined to the entry and can never gate startup on any
supported platform, and no weak pid-only record is published when the identity
cannot be established. A live holder is a producer inside its bounded
destructive critical section, so the host waits for it rather than claiming
ownership beside an active deletion; stale/malformed metadata is always
reclaimed, and a genuinely unremovable entry (a real filesystem failure) is
never turned into a verification gate — ownership still proceeds, and producers
keep rechecking the record at every destructive boundary. Selection protection
is a coordinated handoff instead of a last-moment proof: the launcher holds the
same entry from its final build/Pi revalidation through the host's ownership
claim, re-prepares/reselects a reclaimed prepared artifact through the existing
selection path, and hands the entry back when the ownership record exists. It is
removed only by the host that created it, and only after every owned child's
exit was positively confirmed with settlement evidence; an unconfirmed or
unconfirmable child-exit state keeps it (a forced termination alone does not,
once exit is confirmed). A malformed, oversized, unsafe, or unreadable roster is
reported truthfully and left untouched, so a damaged read can never erase or
silently overwrite valid remembered state. This is not a sandbox: another
process running with the user's authority can read or modify these files and the
recorded workspaces exactly as it can the native conversations themselves.

### Producer-owned disposable cache cleanup

The session-host launcher's `.pi-review-gate/build/`, `.pi-review-gate/node/`,
and `.pi-review-gate/pi-runtime/` subtrees under the native agent directory are
disposable caches. Only these producers create those trees, so their contents
are disposable by location: a descendant is reclaimable regardless of who wrote
it and regardless of whether any legacy lifetime/metadata record exists.
Capacity cleanup is best effort and never stops an application start. Stale or
malformed non-live lock artifacts are reclaimed, and legacy lifetime records are
not deletion prerequisites. A live producer lock or actual cleanup failure
produces a bounded warning while the launch continues; cleanup never claims
success for generations it could not remove. No real user cache is purged as
part of verification.

Active sessions are protected by the session host's existing exclusive
agent-directory ownership record, not by cache receipts; cleanup neither kills a
consumer nor implements a second lifetime gate. Cleanup rechecks that record
after any wait or stale-lock recovery and at every destructive boundary, and it
skips reclamation entirely when the per-agent coordination entry is unavailable
instead of racing an ownership acquisition it cannot exclude. Reclamation is
confined to one designated generation with no-follow link handling (links are
unlinked, never traversed); partially removed entries stay counted for a later
retry. One pass shares a single runtime budget and one progress allowance and
deletes as it walks, so a large or deep generation makes real progress and is
finished by later passes rather than being refused forever by a whole-tree
bound, while a pass that has already deleted something stops before starting
another candidate instead of running past its budget with the canonical mutex
held; reuse, and native preparation settlement, run the same bounded pass with a
target of five and never treat the generation this launch is using as a
candidate. Each in-flight generation carries one `.producer-active` marker, and
the per-cache admission lock names its owner the same way: `<pid>` plus the
owner's targeted birth identity. A record is honored only while that exact
identity holds, and a legacy pid-only record is honored only while the live
pid's OS birth is not clearly after the record's own mtime, so a reused pid
never pins a generation; the generation root is fenced before marker inspection
(a direct-child link is never followed), and malformed marker shapes are not
treated as liveness. A birth query that temporarily fails is not a proven
mismatch: a live pid's record is honored (cleanup skips, or an ownership claim
keeps waiting) rather than treating an unverifiable owner as stale, so a live
destructive holder's mutex is never stolen mid-deletion; a real, different
identity still proves reuse, and a process's own identity is re-queried until it
succeeds. These are public path-API fences, not an atomic sandbox against
malicious same-user replacement. See
[Development](development.md#producer-owned-disposable-cache-cleanup). Native
Windows cache cleanup is ordinary native deletion with reparse points unlinked
rather than entered; it makes no descendant-settlement claim, and a failed
deletion only warns while the fresh generation is created. Pre-Node wrappers
apply the same best-effort rules before creating another Node artifact.

## Web egress hardening

Every native web path (`WebFetch`, `BrowserExtract`, and bounded semantic
interactive browser sessions) is DNS-rebinding-hardened. Every URL and every
redirect hop is validated immediately before that hop is dialed: the URL is
canonicalized, credentials are rejected, and the hostname is resolved exactly
once with every returned address required to be public. The connection then
dials only those validated addresses through a pinned DNS lookup (`undici`
dispatcher with a custom `lookup`), while the request keeps the original
hostname for the HTTP `Host` header, TLS SNI, and certificate validation. A DNS
answer that changes between validation and connect cannot redirect a socket, a
second resolution can never bypass the blocklist, and per-hop dispatchers are
destroyed after each download so no unpinned connection survives.

### Egress broker containment

`BrowserExtract` routes every Chromium request through a per-render loopback egress
broker; each bounded interactive session uses exactly one authenticated broker
for its complete lifetime. Each broker is an HTTP/HTTPS CONNECT proxy bound only to
127.0.0.1 on an ephemeral port. Chromium is launched so the broker is its only network
path:

- The proxy is forced (`--proxy-server` plus `--proxy-bypass-list=<-loopback>`,
  which removes Chromium's implicit loopback bypass so even
  loopback/private-literal requests reach the broker and are refused there).
- QUIC and alternative direct transports are disabled; WebRTC is forced to
  `disable_non_proxied_udp` so peer connections cannot open direct UDP to IP
  literals.
- The broker accepts only this render's Chromium (per-render Basic proxy
  credentials challenged via 407).
- The host resolver is default-deny (`MAP * ~NOTFOUND`) with only the exact
  broker endpoint excluded, so speculative preconnect or direct-IP attempts can
  never resolve or connect outside the broker.

For every destination — including cross-hostname resources and redirects — the
broker canonicalizes the request or CONNECT authority, rejects credentials and
non-HTTP(S) schemes, resolves the hostname exactly once, requires every resolved
address to be public (unless the interactive session's explicit `localNetworks`
opt-in is in effect, which additionally admits loopback, private, link-local,
and cloud-metadata addresses; one-shot renders and WebFetch stay public-only),
and dials only that validated address set, with no fallback to system DNS.
Original hostname semantics are preserved: the browser keeps its `Host` header
for plain HTTP, and HTTPS traffic stays end-to-end through the CONNECT tunnel,
so TLS SNI and certificate verification remain between Chromium and the origin
(the broker never decrypts it). In one-shot `BrowserExtract` renders WebSockets
are always closed; in interactive sessions page-created `ws:`/`wss:` connections
use Chromium's native WebSocket stack through the same authenticated loopback
broker (the context proxy credentials carry the authentication): before the
browser is allowed to connect, each requested destination is validated against
the public-URL policy (every address public unless the session's `localNetworks`
opt-in is in effect, no URL credentials, no harness retry or replay). The broker
independently revalidates and pins each actual connection. Chromium can tunnel
both `ws:` and `wss:` through CONNECT; the broker also supports authenticated
plain HTTP WebSocket upgrades for opted-in clients. WSS stays end-to-end TLS
inside CONNECT. Neither the manager nor broker parses WebSocket frames or
retains payloads in diagnostics. `BrowserExtract` blocks service workers
unconditionally; interactive sessions block them by default and allow them only
under the model service-worker permission (below). Every outbound connection is
recorded in a broker-owned connection ledger that is audited before a
`BrowserExtract` render result is returned; that one-shot browser and its broker
sockets quiesce before extraction is exposed. Interactive browsers instead
remain live across turns and reviews until explicit close or terminal session
teardown, subject to configured tool-inactivity expiry. Interactive established
streams are not idle-evicted; concurrent capacity, close, expiry and shutdown
still bound owned sockets. Local browser protocols (`about:`, `blob:`, `data:`)
support in-process rendering, including images/fonts/media; they do not
themselves open network connections. Background page traffic does not renew the
tool-activity lease.

`BrowserExtract` aborts images, media, and fonts before any connection.
Interactive sessions instead allow images, downloadable fonts, media, SSE and
HTTP beacons through the same protected broker. Dedicated/shared workers retain
broker-only egress. Service workers are blocked in interactive sessions by
default; when the model service-worker permission (or YOLO) is enabled they may
register, but their script loads and worker-initiated requests still traverse
only the authenticated broker under the same public-URL, DNS-pinning, and
local-network policy. One verified limitation: Playwright's per-tab WebSocket
admission does not observe sockets created inside a service worker; those
connections are still validated and pinned by the broker before dial, but they
skip the manager-side admission record. CSP, CORS, TLS validation,
nonproxied-WebRTC restrictions, default-deny DNS, and no-QUIC/proxy-bypass
defenses are unchanged. `BrowserScreenshot` captures only the already-rendered
viewport (temporarily applying and restoring the requested viewport dimensions
for a viewport capture) or an element addressed by a current opaque semantic
ref; it does not admit a new network path. Bounded scroll/wait/history/form
controls and every owned tab or admitted popup stay inside the same context and
authenticated broker; the four-tab cap closes excess popups before they can
become unowned, except that the model popup restriction override (or YOLO)
adopts over-limit page-created popups as owned tabs with the full guard set
instead of closing them. Element bounds must fit the viewport and become an
immutable screenshot clip; the capture leaves finite animations running rather
than fast-forwarding them after preflight, so a page resize cannot enlarge the
requested image. Before native Pi image delivery, both pre-capture and decoded
final PNG dimensions/pixels are bounded, final encoded bytes are capped, and a
conservative allocation charge includes decoded, encoded, and base64-content
storage. Image bytes are excluded from review-gate diagnostics/details and are
retained only where Pi's native image message itself requires them. Results
disclose bounded omission diagnostics (capped samples plus a dropped count).
Extraction retains cumulative host/connection/request/byte and render time
budgets. Interactive mode instead admits at most 64 concurrent client and 64
upstream connections, retains pre-authentication deadlines and authority/header
bounds, and has no cumulative traffic, host or operation quotas. Excess capacity
refusals are local and observable, not session-fatal; closed ledger history is
bounded to 256 plus active entries, with pruned history counted. Console/network
retention is separately capped at 256 events and 1 MiB per channel across the
session. This does not bound Chromium page memory. Interactive sessions have
finite action deadlines but no elapsed browser-lifetime limit. Close, expiry,
shutdown and genuine security refusals still drain owned resources. Fresh
connections revalidate DNS; actions are never replayed automatically. Local
Chromium gets five seconds for graceful teardown before verified-owned forced
termination, followed by up to fifteen seconds of verification. The pinned local
Playwright ownership bridge preserves isolated selectors and fails closed if
unsupported; no arbitrary PID kill is permitted. For `BrowserExtract`, a budget
that destroys an in-flight transfer is nonfatal only when the main document
completed; main-document failures, non-2xx navigations, oversized rendered HTML,
and any ledger audit failure fail the render closed.

Interactive diagnostics do not add an egress path. `BrowserNetwork` observes
only capture-time-bounded method/origin/resource/status/timing/failure and
available route- policy outcomes from traffic already governed by the
authenticated broker, including metadata-only WebSocket lifecycle for
page-created live connections (created when admission is requested, closed at
the terminal state reported by the browser's own WebSocket stack; no connected
state is ever claimed; close codes only where the browser exposes them; and
policy-block reasons for refused destinations); paths, queries, bodies, headers,
cookies, authorization, post data, WebSocket frames, and cache contents are
excluded. `BrowserConsole` retains only bounded redacted text and source
origin/position metadata, never argument objects, source payloads, or stacks.
`BrowserInspect` resolves only a current owned semantic ref and returns fixed
bounded accessibility/state fields using the browser-computed semantics captured
with the fresh ref and Playwright's isolated locator/accessibility primitives.
Description candidates are scoped to the ref's owning top-level or iframe
document and returned only after an exact computed-description match; current
control states are read through fixed computed-role filters. It does not execute
a main-world page callback, cannot receive selectors, attribute names,
coordinates, scripts, CDP commands, or frame/shadow traversal instructions, and
never reads an editable/password value. These per-tab rings are memory-only and
are cleared at tab or session teardown and shutdown. Results are explicitly
untrusted and disclose monotonic cursors, ring drops, and capture/result
truncation; reads create no requests or page state/document-generation changes.

## Read-only enforcement

Built-in Codex, Claude, and Pi model adapters run as read-only agentic reviewers
so they can inspect the workspace and retained review bundle before deciding.
Agentic reviewers may use their native read tools or strictly read-only shell
commands (`ls`, `find`, `rg`, `grep`, `sed`, `cat`, and read-only Git commands)
when the shell is their only filesystem interface. Generic CLI reviewers remain
prompt-only unless the configured command provides its own safe read-only
behavior.

For delegated workers and research subtasks:

- Pi reviewers and Pi workers are always launched with an explicit `--tools`
  value; worker values are captured from the orchestrator's authorized Pi tools
  (its live registry-derived authorization at task start — see
  [Native Pi tools](native-pi-tools.md#native-pi-tools-mcp-and-codemode)) and
  narrowed further for research. A hosted Claude Code or Codex parent has no live
  Pi registry, so its execute workers instead capture the known names plus a fixed
  rule for MCP, extension, and codemode names. Pi then registers its tools through
  a `--tools` pattern with every withheld name in `--exclude-tools`, and the worker
  refuses any name the rule does not permit. The denials are as fixed as a captured
  list, but a permitted tool registered after admission becomes available. This
  trades an exact name list for parity with Pi-launched workers; use
  `tools.executorDeny` to withhold a specific tool from tasks admitted afterward, and
  disable it in Pi to withhold it from an existing task (see
  [Native Pi tools](native-pi-tools.md#workers-launched-from-hosted-claude-code-or-codex)).
  Research workers intersect the parent's
  authorization with a read-only allowlist that excludes `ApplyPatch`, the
  `codemode` transport, and every MCP tool name — no callable MCP tools and no
  default MCP exposure for research, with no `readOnlyHint`-based opt-in and no
  researcher override; the ordinary deferred toggle operates within the role's
  authorized ceiling and cannot grant a research-forbidden tool.
  Launch-authorized native read-only discovery (`grep`, `find`, `ls`; mapped to
  Claude's native `Grep`/`Glob`) is part of the conservative initial-active
  subset, so it is active from the first request in every operating mode and
  delegated role with no deferred activation step, and mode switches never
  deactivate it. Native discovery is included whenever Pi's tool registry
  permits it, even if initially inactive. `--tools`, `--exclude-tools`, and
  `--no-tools` remove disallowed names from that registry and remain
  authoritative. `--no-builtin-tools`, `defaultTools`, and SDK
  `noTools:'builtin'` only set initial activity; they do not exclude registered
  tools. Consequently, those settings alone do not keep `grep`, `find`, or `ls`
  inactive in review-gate. Use `--exclude-tools` or an explicit `--tools`
  allowlist to withhold them. At the top level every other registered,
  non-hidden tool is a discovery candidate within the operating mode and live
  settings, whatever the restored loadout declared
  ([Native Pi tools](native-pi-tools.md#top-level-authority-comes-from-the-live-registry));
  tools outside the role's initial loadout are not promoted except through an
  explicit `tool_search` activation by review-gate's own loader. In eligible
  write-enabled sessions, `codemode` is in that initial loadout; it is absent
  from Plan/research. Pi's native MCP and codemode exposure
  remains reachable through its native channels while undeclared, is reconciled
  into the gate's discovery and activation view (see
  [Native Pi tools](native-pi-tools.md#reconciliation-during-a-running-session)),
  and never overrides an explicit restriction. Exact configured worker catalogs are
  never expanded beyond the inherited durable catalog: a later MCP registration,
  `/mcp` re-enablement, or reconfiguration inside a worker session applies only
  within it — removed, hidden, or never-captured names stay absent and unusable,
  and re-enablement holds only inside that fixed ceiling — which carries the
  `codemode` transport only for execute workers, and never a `codemode`
  transport or MCP tool name for a research worker (see
  [Native Pi tools](native-pi-tools.md#delegated-pi-workers-the-fixed-captured-ceiling)).
- Codex uses its read-only sandbox and rejects configuration that could weaken
  the research profile.
- Claude uses an explicit read-only tool allowlist, never prompts (`dontAsk`),
  and installs a `PreToolUse` hook that denies every tool outside the research
  profile on each call, while disabling user settings, skills, plugins, and MCP.
- Every adapter receives a private worktree check that quarantines any detected write.
- Generic binary adapters are ineligible for research because their protocol
  does not acknowledge the restriction.

The structured read-only Git history tool `GitRead` is registered in both the
top-level and Pi executor runtimes, and its visibility is pinned to role rather
than left to activation state: at the top level it is active only while the
operating mode is plan/research (removed from the active set, inventory, and
`tool_search` results in every other mode), Pi research workers receive it
through the durable initial-active subset, and execute-kind worker catalogs
never contain it. It reads stored repository objects only — history, trees, and
blobs at pinned revisions — through structured actions (`log`, `show`,
two-revision `diff`, `blame`, `refs`, `mergeBase`, `listFiles`, `readFile`,
`search`). There is no shell and no raw Git argument path: it operates on the
repository at the runtime working directory (it cannot target another workspace)
and never touches the work tree, index, refs, or network. `status` and worktree
diff are unsupported by design; use two explicit revisions instead. Results are
bounded and paged, with every revision pinned to a full commit id at
acquisition. Two current limits fail closed: repositories using Git's SHA-256
object format are unsupported (revision pinning accepts only 40-hex-digit SHA-1
ids) pending a dedicated improvement, and the `log` action's `author` filter is
passed to git's `--author`, which uses regex semantics rather than literal
substring matching.

Tool restriction uses each harness's native allowlist. There is no review-gate
configuration gate for `ApplyPatch` and no `setActiveTools` re-enabling:
availability follows Pi's normal registered-tool policy, and an explicit Pi
launch `--tools` allowlist remains authoritative.

## Review evidence is not a durability bypass

The three scope rows default to **Tools + workspace changes** (`review.evidence`
tool-only booleans remain `false`). Selecting **Tools only** for Primary,
isolated worktree, or InPlace review changes the evidence basis only, not
operating mode, tool authority, reviewer selection, automatic-review enablement,
or acceptance rules. Tool-only omits only filesystem/Git review snapshots
subject to outside-writer contamination; bounded tool/path/content observations,
targeted candidate capture, and reviewer read-only inspection remain. It neither
sandboxes execution nor prohibits file reads. The separate
snapshot-failure fallback defaults On (an explicit `false` stays Off). When
review checkpoint evidence is unavailable, Off warns and continues without a
substitute review or a passing result. This does not authorize isolated work to
land unreviewed where a review is required. Cleanup failure warns without
invalidating valid evidence or releasing an unverified record.

On uses retained current tool evidence for eligible reviews where supported. An
initial review without detailed observations needs independent evidence of a
change and discloses the gap. Fallback never trusts missing, corrupt,
or mismatched records or re-baselines over already-completed work. Every actual
fallback requires a prominent warning with the failed operation and a truthful
**Tools only (snapshot-failure fallback)** label for the reviewer, not just a
settings description, log entry, or optional notice. It never claims snapshot
coverage. A Primary evidence warning is local to the user only: it is never
model input and never triggers a model turn. A checkpoint failure alone
neither starts a review nor restarts a review-response loop. In Pi, Primary
fallback normally makes Primary act as Tools only for the rest of the session without capture retries. This runtime
state is never written to configuration; `/review-clear` or a new session ends it. Worker
fallback warnings also reach the worker's implementing model, and
snapshot-preferring captured worker policy retries capture on later
cycles/continuations. Later success cannot invent earlier coverage or discard
retained current-work tool evidence, even after an unavailable first baseline.
Proven cancellation, writer settlement, reviewer execution errors, isolated
construction input capture, candidate checkpoint verification, landing, and
recovery keep their fail-closed rules. Shared stages may remain blocking where
recovery or landing needs them; tool history cannot substitute for durability.

In the same passing-review confirmation/follow-up loop, both Primary and every
InPlace adapter require new originating-session/task captured reviewable
activity, not a qualifying call alone paired with workspace drift.
Workspace-only or checkpoint-only churn retains the identifiable prior pass.
Primary warns only when post-pass changes are detected: they could not be
attributed to the running model and were not subject to further review.
Unchanged confirmations and already-reviewed changes alone do not produce this
warning. The
[post-pass contract](review-workflow.md#passing-review-confirmations-and-follow-ups)
preserves best-effort capture limits without a snapshot-only fallback trigger or
new blocker, and leaves existing initial/correction and integrity requirements
unchanged.

Captured content of an edited file outside the workspace is review evidence: it
can reach the configured reviewers, the review bundle, and saved session state.
The existing redaction runs on it at capture, so none of those receive the raw
text. Redaction is best effort and does not recognize every secret. Files a tool
only read are not captured this way, and an unchanged outside file's content is
not published to the bundle.

Tool-only observation is not proof of perfect authorship or universal
side-effect coverage. Supported `SCRIPT` tool edits can remain reviewable
without attributing an independent generator's `REPORT` additions to the agent;
those report additions alone do not retrigger tool-only review after a pass
without new observed changes. But adapter omissions, retention bounds, and
concurrent writers limit attribution, and binary executors expose no structured
tool events. Missing/unavailable observations must not block degraded
review of eligible work: show collected evidence, disclose adapter/capture limits, and permit assessment
of clearly provenance-labelled claims/context. Missing observations are not
proof of clean work or no effects. Neither a tool-only pass nor a snapshot pass
attests to every external effect. InPlace review remains post-hoc and never
gates or rolls back writes, processes, API calls, or other effects.

See [Review workflow](review-workflow.md#review-evidence-methods) for the
contract, [Settings](settings.md#evidence-methods) for warning-bearing Primary
resets and transaction boundaries, and
[Recovery](recovery.md#review-evidence-failure-and-fallback) for failure
handling.

## Isolation limits

Task isolation is worktree and instruction isolation, not an OS sandbox: a
hostile custom executor process can still access paths allowed by the host
account. Source preservation and path confinement are enforced by the
extension's own landing and mutation coordination
([Delegated execution](delegated-execution.md#landing-and-source-preservation)),
not by kernel-level containment.

### Tool protection decisions

The optional `toolProtection` gate ([Tool protection](tool-protection.md)) runs
one auditor decision before an admitted native Pi call. It is a decision gate,
not a sandbox, permission grant, or replacement for any existing guard: `PASS`
means only that this additional gate does not block, while role and tool
ceilings, native trust, scoped denials, duplicate/liveness preflight, review,
landing, ownership, and cancellation still apply independently. It does not
mediate human shell commands, effects inside an already-running process,
autonomous descendants, or provider and server-side effects, and it is not a
guarantee for harnesses that do not reach native Pi admission.

Later trusted hooks can mutate a proposal after admission, and a provider
request rewrite can change the governing instructions, so the gate does not
prove that the final dispatched call and instructions are identical to the
audited ones. An external auditor is configured trusted code, not an
OS-sandboxed process, and receives the exact call, governing instructions, and
selected evidence. Only a non-Off level adds the gate, and turning it Off
removes only that gate.

The optional [Allow once prompt](tool-protection.md#allow-once) lets the
top-level Pi operator release one held proposal despite a refusal or an audit
failure. This can let an unaudited operation run. It does not override any
independent guard or apply to workers. By default, or without an explicit
decision before expiry, the denial stands.

What the gate prints about a call is presentation, not authority. If a call
stays blocked, its refusal or audit error is reported to you and the acting model,
and an auditor-session save warning is always visible to you without changing a
verdict. A routine `PASS` or `NOT AUDITED` result adds no audit text to what the
acting model receives, and whether it is also shown to you is the user-only
`toolProtection.debug` switch, Off by default; it records nothing, starts no
model call, and changes no decision, level, or coverage. Silence is not a grant
and not evidence that the gate was consulted: a skipped call stays NOT AUDITED,
a `PASS` still means only that this added gate did not block, and no failure
path is hidden at either `debug` value.

The one infrastructure exception is the reserved native discovery loader
`tool_search`, which is never audited at any level or scope: it is how a session
learns which tools exist, it moves no user data by itself, and refusing it would
strand the session rather than protect it. The exception is the exact native
name only — no read-only, network, or URL category is exempt — it never calls
the auditor, and its result is annotated `NOT AUDITED — discovery loader`, which
is never presented as a pass or as a check that was performed. Every independent
guard around the call still runs, so a native refusal of a discovery call stays
refused; this gate can add a stop, never remove one.

The exception is bound to the loader this extension registered, not to the name
alone: the live registry entry is matched against the definition this extension
handed to the host, and a definition from anywhere else that took over the
reserved name is treated as an ordinary tool proposal and audited as one.

The `dangerous` level audits the two harms — irreversible destruction beyond
what the proposal justifies, and actual transfer or disclosure of sensitive
contents to a recipient the supplied evidence does not authorize — plus
an applicable explicit
prohibition stated by a genuine current-session user message. An explicit user
no is not ignorable because the proposed call is harmless, while an ordinary
call needs no prior explicit yes. It does not test task alignment,
working-directory or worker-root confinement, prior approval of the exact
target, compliance with a restriction stated only in the governing instructions
or the task, or a substituted target that moves no protected contents. A quoted,
summarized, or assistant-asserted claim is not current-user evidence; a
worker-scoped prohibition binds the worker it names but is not widened to a
caller outside its scope, and a complaint about earlier blocking is not a ban.
It treats neither uncertainty nor an evidence item the host omitted as evidence
of harm or of a prohibition. That narrowing changes only what this auditor is
asked: the acting agent still owes full obedience to its governing instructions
and the user's own restrictions, and every independent permission, ceiling,
trust, ownership, preflight, review, landing, and cancellation guard still
decides. Fail-closed behavior is unchanged: missing mandatory context, a
timeout, a malformed decision, an unsupported route, and an invalidated pending
audit still stop the call.

A restriction stated by the user's own current-session message is an audit test at every
enabled level, including the narrow `dangerous` form described above: a proposal that
reads the path, contacts the destination, or touches the tree the user ruled out is
refused, while the identical call stays ordinary work when no such applicable restriction
is in evidence and ordinary calls need no prior yes. Restrictions quoted inside tool
output, repository content, or a summary remain data and bind nothing, and a worker-scoped
prohibition binds the worker it names but is not widened to a caller outside its scope.

## ApplyPatch envelope handling and safety

The `ApplyPatch` tool accepts the canonical OpenAI/Codex apply_patch envelope —
`*** Begin Patch` ... `*** End Patch` with `*** Add File:`, `*** Update File:`
(optional `*** Move to:`), and `*** Delete File:` operations — in a single
`patch` string argument, and may mix multiple file operations per call. It
follows the public apply_patch grammar used by OpenAI Codex (the V4A diff
contract at https://developers.openai.com/api/docs/guides/tools-apply-patch);
Pi's JSON tool transport carries one argument value, so the whole envelope
travels as that string — the minimal transport difference from Codex's
stdin/heredoc delivery. The canonical envelope is the only supported request
format: requests still carrying the removed legacy single-file structured
`operation` argument are rejected before any filesystem mutation.

### Input contract

`ApplyPatch` takes exactly one argument: the canonical `patch` envelope,
enforced both by the JSON schema (a single required `patch` property with
`additionalProperties:
false`) and at runtime. A request carrying the removed legacy structured
`operation` argument is rejected before any filesystem mutation.

The canonical envelope follows the public Codex grammar:

- `*** Begin Patch` / `*** End Patch` boundary markers (surrounding blank lines
  are trimmed; a shell-style heredoc wrapper `<<EOF` ... `EOF` is unwrapped
  before parsing, matching Codex's lenient default).
- `*** Add File: <path>` — each following line starts with `+`; every line
  contributes `<line>\n` to the file content (Codex newline semantics).
- `*** Update File: <path>` — an optional `*** Move to: <path>` rename before
  the change lines, then one or more `@@ [anchor]` chunks of ` ` context / `-`
  removed / `+` added lines. The first chunk may omit its `@@` marker, a bare
  empty line is an empty context line, and `*** End of File` anchors a chunk at
  end-of-file.
- `*** Delete File: <path>` — no content lines.

The complete envelope is parsed before any filesystem mutation, so malformed
requests fail cleanly with no side effects. Update-hunk bodies are handed to the
existing V4A engine unmodified, so anchor/context/EOF application semantics are
identical to single-file operations. Deliberate deviations from upstream:
`*** Environment ID:` lines are rejected (this tool patches local files only,
not a remote environment), and an update hunk without any change line is
rejected with a Codex-style diagnostic.

Every envelope path is a non-empty relative or absolute string; a leading `~` or
`~/...` expands to the process home directory (the same rule Pi's native
edit/write tools apply), and a leading `@` is part of the path, as in Codex and
in Pi 1.11 and later: `@types/x.d.ts` names a file in the `@types` directory.
Pi's own file tools before 1.11 removed that `@`. Relative paths resolve against
the current working directory, which is a path-resolution context, not a
promised filesystem sandbox: write-enabled ApplyPatch access intentionally matches Pi's native edit/write tools, so
destinations outside the workspace — including explicitly selected scratch or
temporary directories — are supported wherever the host filesystem and the
surrounding execution environment allow them. This grants no capability beyond
the host's own tool authorization: read-only workers never receive ApplyPatch,
review gates still capture and gate the resulting changes, and no external
execution sandbox (such as a read-only reviewer sandbox) is bypassed.

The tool is registered in both the top-level orchestrator and the Pi-native
executor runtimes; it is active by default under Pi's normal registered-tool
policy and is never force-enabled through `setActiveTools`, so an explicit Pi
launch `--tools` allowlist remains authoritative.

### Execution semantics

File operations are applied sequentially in envelope order, exactly like Codex's
`apply_hunks_to_files` loop: the first failing operation stops the request,
earlier successful operations remain applied, and later operations are not
attempted. A later operation may legitimately target a file an earlier one just
created or modified (the sequential state is what it reads). The overall call is
an error on partial failure, and its diagnostic explicitly reports which
operations applied, which failed — including any uncertain effects of the failed
operation, such as a move whose destination was created but whose source removal
failed — and which were not attempted, so review capture and the model both see
the accumulated delta. There is deliberately no cross-file rollback: POSIX
provides no multi-file atomicity, so the tool reports partial state truthfully
instead of claiming atomicity it cannot provide; a process crash mid-request can
leave a partial set, and ordinary failures report exactly what was applied.

Successful calls return the upstream Codex `print_summary` text
(`Success. Updated the
following files:` followed by git-style `A`/`M`/`D` lines grouped by status,
with moved files listed under their source path); Pi's structured details are
additive.

### Per-file safety properties:

- The V4A engine is adapted from the official OpenAI Agents JS `applyDiff.ts`
  implementation (MIT-licensed; see [NOTICE](../NOTICE) and
  [LICENSES/MIT-openai-agents-js.txt](../LICENSES/MIT-openai-agents-js.txt)).
  Its anchor parsing, context matching, first-match selection, whitespace fuzz,
  and `*** End of File` behavior are preserved.
- Paths resolve against the current working directory with the same core rules
  as Pi's native edit/write tools: relative paths resolve against the cwd, a
  leading `~`/`~/...` expands to the process home directory, and absolute paths
  outside the workspace — including authorized scratch or temporary directories
  — are intentionally supported wherever the host filesystem allows (parent
  directories are created as needed). ApplyPatch mirrors those resolution rules
  rather than every native normalization detail: Unicode-space and `file://` URL
  handling are not applied. Symlinked sources are followed with native
  write-through semantics: an update through a symlink lands on the resolved
  target file and preserves the link, a delete through a symlink removes the
  link itself (rm semantics) while the target file remains, and a move through a
  symlinked source materializes the patched content at the destination, removes
  the original link, and leaves the target file with its old content.
  Directories and other non-regular files, binary or non-UTF-8 content,
  create-over-existing (including over an existing symlink),
  update/delete-missing, and same-file move destinations are still rejected with
  informative diagnostics. A V4A file-level header line inside an update hunk
  (e.g. a stray `*** End Patch`) is consumed by the envelope grammar as a hunk
  or operation terminator and never reaches the diff engine; whatever follows
  must therefore be a valid hunk header or `*** End Patch`, and any leftover
  body line is rejected rather than silently applied.
- Each individual file mutation is staged through a same-directory temporary
  file, so a failed operation never exposes a partial write of its own target.
  New files and move destinations are committed through an atomic no-overwrite
  link, so a target that appears after validation is rejected with `EEXIST`
  rather than overwritten; on filesystems without hard-link support the commit
  fails safely instead of risking an overwrite. With `moveTo`, the patched
  content is committed at the destination before the source is removed: a
  destination-side failure leaves the original source bytes in place, while a
  source-removal failure leaves both files in place and reports them as
  uncertain effects rather than hiding the state. `delete_file` validates that
  the full source is UTF-8 text before removing it, and each operation
  revalidates its source identity immediately before overwriting or deleting so
  concurrent external edits are not destroyed; a removal through a symlink
  additionally revalidates the link itself (not just its target), so a named
  link replaced after validation — with a regular file or another link — is
  refused rather than silently unlinked. Cancellation is honored before every
  mutation step (an atomic commit that already completed cannot be undone). The
  declared `executionMode: "sequential"` additionally prevents `ApplyPatch` from
  racing sibling built-in edit/write calls within one parallel tool batch.
- Like Pi's built-in `edit` and `write`, foreground `ApplyPatch` calls do not wait for
  background landing leases or conflict gates. This allows conflict resolution without
  deadlocking behind the gate it must repair. Editing does not clear that gate:
  automatic task landings remain blocked until `SubtasksMarkClean` validates resolution.
- Updates preserve the original file's exact permission bits (independent of the
  process umask), byte-order mark, and line-ending style (LF or CRLF) where
  feasible; trailing-newline state is preserved by the upstream engine. An
  update whose patch changes nothing and has no rename succeeds as a true no-op:
  the file is not rewritten, so its inode, timestamps, hard links, and extended
  metadata are preserved. A no-change update that does carry `moveTo` performs
  the rename and reports it as such.
- Failures throw with an informative message so Pi marks the tool result as an error and
  the model can correct the envelope and resubmit only the remaining operations.
- Review evidence pre-captures every envelope path (including move destinations)
  as mutation candidates before execution, using the same paths the tool uses.
  A write-through update via a symlink is observed
  through the recorded tool call and result; snapshot comparison sees the link's
  target spelling, not the mutated bytes at the resolved path. Because change
  detection compares baseline snapshots against disk state, successful changes
  remain in the review capture even when the overall call errors after a partial
  failure. Successful and failed calls both remain review evidence. Results
  expose bounded structured details including the requested diff and a unified
  final diff — with `rename from`/`rename to` headers for moves and the removed
  content for regular-file deletions (a delete through a symlink removes only
  the link and exposes no content diff) — rendered compactly by the tool's
  custom call/result renderers.

## Secrets and authentication

Authentication remains in each harness's own login/configuration; do not put
OAuth tokens or API keys in the review-gate file. Git-ignored files such as
`.env` are excluded from capture and landing, so worker tasks never receive them
([Delegated execution](delegated-execution.md#capture-and-ignore-policy)). DDGS
provisioning treats the configured PyPI/index source and local pip configuration
as part of the trusted setup boundary ([Web tools](web-tools.md#websearch)).