/**
 * #911/#912 (Windows slice): INACTIVE kernel-anchored hook-peer-to-endpoint
 * witness over one accepted, host-owned, protected LOCAL hook connection.
 *
 * ## Why
 *
 * A hook candidate is only worth anything if the process that owns the hook
 * connection, the process that owns the announced inbox endpoint, and the pinned
 * native image are the SAME kernel process instance, with no numeric PID ever
 * trusted. A caller-supplied PID, `process.ppid`, or a wall-clock ordering proves
 * nothing on its own: a parent job143 live standalone diagnostic (managed host,
 * Windows Claude 2.1.337, run outside this repository) reported one exact live
 * job 918 ms later than the kernel BOTH times, so there is no valid `startedAt`
 * matching rule, and that standalone run is where the shape below was first
 * observed live (root hook to the nearest held mapped native ancestor in 4 hops
 * including the helper, a FILE_READ_ATTRIBUTES-only connection to the exact
 * announced LOCAL endpoint, `GetNamedPipeServerProcessId` on that same handle,
 * `CompareObjectHandles` equal to the ancestor, plus the exact continued-in and
 * held inventory, with zero inbox bytes read and no token access). That
 * standalone run is evidence of the SHAPE only: it proved no managed-host
 * promotion or restart, and nothing here reuses it as a result.
 *
 * This module is the next bounded native primitive: it starts from the OS, not
 * from a caller's claim.
 *
 * ## Sequence the helper runs, in one process, on one connection
 *
 * 1. the platform guard (PowerShell 5, 64-bit process on a 64-bit OS) and the
 *    in-memory kernel32/ntdll interop table (the shared binding table plus four
 *    query-only kernel32 entry points, `CompareObjectHandles`, `PeekNamedPipe`,
 *    and `NtQueryInformationFile`);
 * 2. both endpoints are re-validated against the shared exact
 *    `\\.\pipe\LOCAL\<one segment>` grammar (`-cnotmatch` with `\z`, so a final
 *    LF is a refusal, never trimmed) and the dot rule; nothing is normalized;
 * 3. the helper creates its OWN protected hook listener on the caller-supplied
 *    endpoint: a protected DACL (`SetAccessRuleProtection($true,$false)`, no
 *    inheritance) with exactly one allow rule for the current-user SID, checked
 *    structurally on the exact binary descriptor the listener is created from
 *    (DACL present and protected, exactly one explicit non-inherited Allow ACE,
 *    that SID compared as a `SecurityIdentifier`, mask exactly
 *    `ReadWrite|Synchronize`) and on the managed rule view, never by SDDL
 *    spelling (SDDL may alias a SID, e.g. `LA` for RID 500); refused otherwise; one
 *    instance, byte mode, async, and the connection handle verified
 *    NON-inheritable;
 * 4. exactly one connection is awaited inside the helper's own monotonic budget
 *    (`BeginWaitForConnection` + one bounded `WaitOne` + `EndWaitForConnection`);
 *    there is no retry;
 * 5. the KERNEL names the peer BEFORE anything else is trusted about the
 *    connection: `GetNamedPipeClientProcessId` on THAT accepted connection must
 *    report a positive PID that is not this helper (measured: it still answers
 *    after the peer closed only its pipe, which is exactly why the connection
 *    state is then checked separately, and a refused `accept` means no peer ever
 *    connected). No PID from a caller, an argument, an environment value, or a
 *    parent chain is ever used to start;
 * 6. the peer is opened ONCE with `SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION`
 *    (0x00101000 — the minimum query right this repository already uses, never
 *    widened), and every hop keeps the same checks: `GetProcessId` equals the PID
 *    it was opened for, the handle is non-inheritable, and
 *    `WaitForSingleObject(h, 0)` is `WAIT_TIMEOUT`. Every hop handle is RETAINED
 *    (in `$Owned`) until the record is written, so no PID in the chain can be
 *    reused while it is being attributed;
 * 7. the chain walks UP the kernel's own record only: class 0
 *    (`ProcessBasicInformation`, 48 bytes, `InheritedFromUniqueProcessId` at
 *    offset 40). The walk is bounded (1..8 hops), refuses a repeated PID
 *    (`hop-cycle`), refuses a failed or self-referential creator query
 *    (`hop-parent`), refuses a hop whose image name cannot be read (`hop-image`),
 *    and stops at the first hop whose `QueryFullProcessImageNameW` string equals
 *    the pinned image path ordinally;
 * 8. that nearest hop must equal the independently pinned identity: its PID and
 *    its kernel creation FILETIME (read through the RETAINED hop handle) must
 *    equal the pin's, else `pin-mismatch`/`pin-created`;
 * 9. the nearest hop's image is then proved by the SHARED audited binding
 *    fragment (`native-windows-image-binding-source.ts`): re-open the pinned PID
 *    with the existing minimum mapped-process query right
 *    `PROCESS_QUERY_INFORMATION | SYNCHRONIZE` (0x00100400 — class 44 refuses
 *    anything less; measured `0xC0000022`), require that exact live instance,
 *    hold the drive root and every ancestor directory without crossing a reparse
 *    point, hold the pinned image with READ-only sharing, require its exact final
 *    name, volume, and fingerprint, and require exact `STATUS_SUCCESS` from
 *    `NtQueryInformationProcess(ProcessImageFileMapping = 44)` on THAT held file
 *    handle;
 * 10. because step 9 opens a SECOND handle to the same PID, the two handles are
 *     compared as kernel objects (`CompareObjectHandles`) and revalidated
 *     (`same-object`): same PID, same creation FILETIME, both live;
 * 11. the announced endpoint is one of the two names the fixture minted through
 *     `createWindowsClaudeHookDaemonWitnessFixture()`, and the prover binds the
 *     expectation to those exact names before anything is spawned
 *     (`invalid-expectation` otherwise): a retained PID never binds a name to a
 *     listener, so no PID authorizes this open and no unrelated listener
 *     instance is ever consumed. The open itself has NO write access at all —
 *     exactly `FILE_READ_ATTRIBUTES` (0x80), no sharing, `SECURITY_SQOS_PRESENT
 *     | SECURITY_IDENTIFICATION` so no server can impersonate this helper — and
 *     the handle is required to be a pipe (`GetFileType` 3) and non-inheritable.
 *     The KERNEL then names its server through `GetNamedPipeServerProcessId` on
 *     that same handle; that server must be exactly the caller's ownership
 *     reference, which is asserted here and nowhere used to choose the open
 *     (`daemon-owner`), it is opened with the same minimum query right and
 *     RETAINED, and it must be the SAME kernel object as the nearest mapped hop
 *     (`daemon-object`) with the same creation FILETIME (`daemon-created`);
 * 12. the same-boot MONOTONIC KERNEL PROCESS SEQUENCE is read for every retained
 *     hop and must strictly increase from the oldest ancestor down to the peer
 *     (`sequence-order`). The fixture peer must have been born before this
 *     helper, which creates the exact listener after its own birth. A process
 *     that reused the opener's PID after connection would be younger than this
 *     helper, and is refused before the ancestry walk (`peer-sequence-order`).
 *     Ordering is read AGAIN from the same retained handles
 *     after the final pipe samples (`seq-changed`);
 * 13. the held image must still match its pin and class 44 must still return
 *     exact `STATUS_SUCCESS` (`changed`);
 * 14. only then, on the ORIGINAL retained handles and before the final process
 *     rechecks, is connectivity sampled, with mechanisms that read
 *     no bytes: the endpoint's kernel server must still be the same process and
 *     object (`endpoint-gone`/`daemon-object`), `PeekNamedPipe` on the accepted
 *     hook connection must succeed with zero bytes queued (`peer-gone` when the
 *     peer closed only its pipe while still running, `peer-data` when it queued
 *     bytes), and `NtQueryInformationFile(FilePipeLocalInformation = 24)` on the
 *     endpoint handle must report the full 40-byte record with `NamedPipeState`
 *     `CONNECTED` (3) — a successful query alone is not connectivity
 *     (`endpoint-gone`). This is a sample taken before cleanup, not a guarantee
 *     about the instant the record is emitted;
 * 15. cleanup is ONE checked funnel used by every path, success and refusal
 *     alike: every handle in `$Owned` is closed with `CloseHandle` checked —
 *     including a process handle that failed validation after it opened, because
 *     registration happens before validation, so no open ever bypasses the
 *     funnel. The listener is disposed and its closure is verified through the
 *     captured `SafePipeHandle` ONLY when a listener was actually created: an
 *     absent resource is not an unverified release, so early refusals such as
 *     `bitness` keep their own stage. `IsClosed` must be true after `Dispose()`
 *     before anything is emitted. Measured: `IsInvalid` stays false after
 *     `Dispose()`, and with `PipeOptions.Asynchronous` the raw handle can still
 *     answer `GetHandleInformation` afterwards because the runtime holds an
 *     I/O-completion reference, so neither `IsInvalid` nor a raw-handle probe is
 *     a closure signal and neither is used. A cleanup that cannot be verified
 *     emits `release`.
 *
 * ## The kernel sequence ABI is present and is the only accepted ordering
 *
 * A wall-clock FILETIME can be reversed, so it is never read for ordering and
 * never appears in the record. The ordering gate uses
 * `NtQueryInformationProcess(ProcessSequenceNumber = 92)`, which was measured on
 * this host to be the same-boot monotonic process creation counter this proof
 * needs:
 *
 * | probe (Windows 11 10.0.26200 x64, PowerShell 5.1) | result |
 * | --- | --- |
 * | class 92 on `0x00101000`, 8-byte buffer | `0x00000000`, ReturnLength 8 |
 * | class 92 with a 64-byte buffer | `0xC0000004` (the value is exactly 8 bytes) |
 * | self / first child / second child | 4393615 / 4393619 / 4393621 (creation order) |
 * | second handle to one process, and a repeat query | the same value (per process, stable) |
 * | class 92 vs the PID and the creation FILETIME | different magnitudes; not derived from either |
 * | classes 90, 91, 93, 95 | `0xC0000003` (absent); 94 is a different record |
 *
 * So the helper requires exact `STATUS_SUCCESS`, ReturnLength exactly 8, and a
 * nonzero value for the pre-listener helper and the initial peer and every
 * retained hop, then strict increase along the retained chain. The initial
 * peer key must agree with subsequent samples from the same retained handle.
 * The record carries only the closed attestation `SEQ=ok` — the raw counter
 * never leaves the helper. If a required class 92 query does not answer exactly
 * as measured, the helper cannot emit `WIT`. `OBS … SEQ=absent` is a
 * `sequence-unavailable` refusal; `PEER=kernel` there identifies only the
 * numeric PID source, not a verified bind; the Node classifier can produce
 * `witnessed` only from `WIT … SEQ=ok` with exit code 0. There is no clock
 * fallback on either side.
 *
 * ## Other measured native surface (Windows 11 10.0.26200 x64, PowerShell 5.1)
 *
 * | probe | result |
 * | --- | --- |
 * | `GetNamedPipeClientProcessId` on an accepted .NET server handle | TRUE, peer PID |
 * | `GetNamedPipeServerProcessId` on a `FILE_READ_ATTRIBUTES`-only client handle | TRUE, server PID |
 * | `GetHandleInformation` on both | flags 0 (non-inheritable) |
 * | `CompareObjectHandles` from `kernel32.dll` | entry point not found at bind |
 * | `CompareObjectHandles` from `api-ms-win-core-handle-l1-1-0.dll` | TRUE for two handles to one process |
 * | class 0 with 0x00101000 / 0x00100400 | `0x00000000`, 48 bytes, creator PID |
 * | `QueryFullProcessImageNameW` with 0x00101000 | TRUE |
 * | class 44 with 0x00101000 | `0xC0000022` (why the mapped hop keeps 0x00100400) |
 * | `PeekNamedPipe` on the accepted hook handle, connected | TRUE, 0 bytes available |
 * | `PeekNamedPipe` after the peer closed only its socket (peer alive) | FALSE, `ERROR_BROKEN_PIPE` (109) |
 * | `PeekNamedPipe` on the `FILE_READ_ATTRIBUTES`-only endpoint handle | FALSE, `ERROR_ACCESS_DENIED` (5) — unusable, so it is not used |
 * | `NtQueryInformationFile(FilePipeLocalInformation = 24)` on that endpoint handle with a 40-byte buffer, connected | `0x00000000`, 40 bytes written, `NamedPipeState` 3 |
 * | the same query with a 36-byte buffer | `0xC0000004` `STATUS_INFO_LENGTH_MISMATCH` (the record must be asked for whole) |
 * | the same query after the server disposed only its end, process still alive | `0x00000000`, 40 bytes, `NamedPipeState` 4 (CLOSING) — the state, not the status, is what refuses |
 * | the same query after the server disconnected the instance | `0xC00000B0` `STATUS_PIPE_NOT_CONNECTED` |
 * | `GetNamedPipeClientProcessId` / `GetNamedPipeServerProcessId` after the peer closed only its pipe | still TRUE — a PID is never connection evidence |
 * | `GetNamedPipeHandleStateW` / `GetFinalPathNameByHandleW` on those handles | FALSE `ERROR_INVALID_PARAMETER` / 0 — no readback, never claimed |
 * | protected `PipeSecurity` read back (binary DACL) | protected, one explicit Allow ACE, current-user SID, mask `0x0012019b` (SDDL text varies by SID, so it is never matched) |
 * | `SafeHandle.IsInvalid` after `NamedPipeServerStream.Dispose()` | still FALSE (never a closure signal) |
 * | `SafeHandle.IsClosed` after the same `Dispose()` | TRUE (the closure signal this helper uses) |
 * | `GetHandleInformation` on the raw listener handle after `Dispose()`, no connection accepted | FALSE, `ERROR_INVALID_HANDLE` (6) |
 * | the same probe after one accepted async connection | TRUE — the runtime still holds an I/O-completion reference, so the raw handle is never a closure signal |
 * | `OpenProcess` with 0x00000400 only (no `SYNCHRONIZE`) | live check reports not-live |
 *
 * Because a pipe yields no final-path readback, the endpoint is pinned by the
 * shared exact grammar, opened from that exact string with no normalization, and
 * then identified by the kernel: its server PID, its retained handle, its object
 * identity, its creation FILETIME, and its live pipe state.
 *
 * ## What success means, and what it never means
 *
 * The record carries counts and closed attestations only — no PID, path,
 * endpoint, token, credential, or handle. Even `witnessed` is an OBSERVATION OF
 * IDENTITY: it says the kernel attributed one retained, live, non-reused process
 * to this accepted hook connection and to the announced endpoint, that both pipe
 * connections were live at their respective samples before cleanup, and that the same
 * process was created from the pinned image file object and strictly after its
 * whole retained ancestry by the kernel's own sequence. It is not callback
 * authority, not daemon authority, not delivery, not a route, and not permission
 * to write a byte to either pipe. This helper writes NOTHING to either pipe and
 * reads NOTHING from either pipe: neither the hook channel nor the announced
 * endpoint receives a user-message write here, and no token is needed or read.
 * Configuration and role binding stay separate. The final supported future owner
 * still has to compose the exact authenticated marked `SessionStart`, the route
 * and generation, the slot, and the rearm inside one live interval; none of that
 * is implemented here, and nothing is persisted.
 *
 * ## Fail closed
 *
 * An unsupported or incoherent ABI is an exact refusal, never a clock, a caller
 * PID, a broader access mask, or a retry. A broken or departed connection refuses
 * at `accept`; a peer that closed only its pipe refuses at `peer-gone`; a
 * peer that queued bytes refuses at `peer-data`; an endpoint name this fixture
 * did not mint refuses at `invalid-expectation` before the helper starts;
 * an endpoint whose live server is a different process refuses at `daemon-owner`
 * or `daemon-object`; a departed or replaced intermediate refuses at
 * `hop-open`/`hop-live`/`hop-changed`; a foreign chain refuses at `hops`; the
 * same bytes from a different image file refuse at `image-fingerprint`; a missing or
 * non-monotonic kernel sequence refuses at `sequence-unavailable`/
 * `sequence-order`; a cancelled run is killed once and refuses `cancelled`; a
 * helper that outlives the deadline is killed once and refuses `deadline`; a
 * killed helper whose `close` is never confirmed refuses `unsettled`; an
 * unverified handle or listener release refuses `release`. Only synthetic PIDs
 * and private LOCAL pipes owned by the caller's own fixture are ever involved.
 *
 * ## Inert
 *
 * No product path imports this module. Nothing here is wired into main, the
 * inventory, the custody supervisor, a launcher, or any runtime, and it adds no
 * protocol opcode, route format, or persisted state.
 *
 * ## Test-only peer-close rendezvous
 *
 * A peer that drops its connection on connect races the helper's own accept, so
 * an early `accept` refusal says nothing about the late `peer-gone` sample. The
 * explicit test-only fixture minter
 * `createWindowsClaudeHookDaemonWitnessPeerCloseFixture()` adds ONE more
 * module-minted private `LOCAL` name, recorded in a module-private registry (the
 * object's own property is never read for it). Only a prover built on such an
 * issued fixture renders the default helper source with one fixed fragment
 * inserted immediately before the FINAL hook-liveness sample: after accept and
 * the pre-sample checks (peer, chain, pin, image binding, endpoint server and
 * object, the sequence ORDER check when the sequence is available, `changed`,
 * and the endpoint server recheck), and before the final endpoint-liveness and
 * retained-process rechecks. It proves neither sequence availability nor those
 * later rechecks. That fragment opens
 * the minted rendezvous name read-only (`PipeDirection.In`, identification-level
 * SQOS, so the rendezvous server cannot impersonate it), and waits inside the
 * original budget for end of stream, which the fixture peer produces only after
 * its own hook socket has closed. Zero bytes are expected or accepted on it;
 * bytes, a failed open, or an unverified release refuse (`unexpected`/`release`),
 * an exhausted budget refuses `deadline`. Nothing is written to any pipe, no
 * check is skipped or reordered, and the default fixture renders exactly the
 * source above.
 *
 * ## Trust boundary (accepted, stated)
 *
 * The same-user boundary only, as for the other helpers: the hook listener's
 * protected DACL admits exactly the current user and nothing else, and
 * `\\.\pipe\LOCAL\` is session-scoped. Same-user processes can still open a
 * different LOCAL pipe of the same name first; the kernel identity and liveness
 * checks above are what the record attests, not the name.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";
import {
  WINDOWS_CLAUDE_INBOX_LOCAL_PIPE_PS_PATTERN,
  parseWindowsClaudeInboxLocalEndpoint,
} from "./native-windows-claude-inbox-peer";
import {
  WINDOWS_IMAGE_BINDING_PS_HELPERS,
  WINDOWS_IMAGE_BINDING_PS_HOLD,
  WINDOWS_IMAGE_BINDING_PS_INTEROP_EPILOGUE,
  WINDOWS_IMAGE_BINDING_PS_INTEROP_PROLOGUE,
  WINDOWS_IMAGE_BINDING_PS_PLATFORM,
  WINDOWS_IMAGE_BINDING_PS_STAGES,
  parseWindowsImageBindingPin,
  renderWindowsImageBindingTemplate,
  windowsImageBindingHoldValues,
  type WindowsImageBindingPin,
} from "./native-windows-image-binding-source";

/* --------------------------------------------------------------- constants */
/** Exit-code base of the helper's reserved range ("PRHW"). */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_FAIL_BASE = 0x5052_4857;
/** Exit code paired with a `REFUSED <stage>` record. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_REFUSED_EXIT = WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_FAIL_BASE + 1;
/** Exit code paired with an `OBS …` record: everything proved except the kernel sequence. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_OBSERVED_EXIT = WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_FAIL_BASE + 2;
/** Bootstrap refusals (no source ran): BASE + 50..59. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_BOOT_FAIL_MIN = WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_FAIL_BASE + 50;
/** Startup frame magic, followed by 8 decimal digits and `\n`. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_BOOT_MAGIC = "PRG-HPW1 ";
/** `SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION`, the retained hop access. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_HOP_ACCESS = 0x0010_1000;
/** `FILE_READ_ATTRIBUTES` only: the announced endpoint is never opened for write. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_ENDPOINT_ACCESS = 0x0000_0080;
/** `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION`. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_ENDPOINT_FLAGS = 0x0011_0000;
/** `FILE_TYPE_PIPE`. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_FILE_TYPE_PIPE = 3;
/** `WAIT_TIMEOUT`, the only value that means "still running". */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_WAIT_TIMEOUT = 258;
/** `PROCESSINFOCLASS::ProcessSequenceNumber` (measured: 8 bytes, per boot). */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_SEQUENCE_CLASS = 92;
/** `FILE_INFORMATION_CLASS::FilePipeLocalInformation` (measured: no access needed beyond attributes). */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_PIPE_INFO_CLASS = 24;
/** `STATUS_PIPE_NOT_CONNECTED`, the measured answer once the other end is gone. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_STATUS_PIPE_NOT_CONNECTED = -1_073_741_392;
/**
 * `FILE_PIPE_LOCAL_INFORMATION::NamedPipeState` value 3 (`CONNECTED`): the only
 * state that means the instance is still connected. Measured: a class-24 query
 * returns a 40-byte record and its I/O status block reports 40 bytes.
 */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_PIPE_STATE_CONNECTED = 3;
/** The measured record length of `FilePipeLocalInformation` (10 `ULONG`s). */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_PIPE_INFO_BYTES = 40;
/** Largest accepted chain length; the fixture's own chain is shorter. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_MAX_HOPS = 8;
/** Milliseconds kept back from the budget for the awaited connection. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_ACCEPT_SLACK_MS = 250;
/** Default hard deadline for one helper run (PowerShell cold start included). */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_TIMEOUT_MS = 30_000;
/** After a kill, how long Node waits for the exact child's `close` before giving up. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_CLEANUP_MS = 2_000;
/**
 * How far the helper's own monotonic budget is kept inside the caller's
 * deadline. The helper must be able to refuse, verify its own handle and
 * listener release, write its one record, and exit — and Windows PowerShell
 * process teardown is not instantaneous — so Node's acceptance deadline always
 * falls after the helper's own. Without this margin an accept-phase timeout
 * would be reported as Node's `deadline` instead of the helper's `accept`.
 */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_EXIT_GRACE_MS = 2_000;
/** Smallest helper budget the renderer admits after the grace margin. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_MIN_BUDGET_MS = 2_000;
/** Largest accepted helper stdout (one short record). */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_MAX_STDOUT_BYTES = 256;
const BOOT_LENGTH_DIGITS = 8;
const BOOT_HEADER_BYTES = WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_BOOT_MAGIC.length + BOOT_LENGTH_DIGITS + 1;
const MAX_SOURCE_BYTES = 32 * 1024;
const STARTUP_FRAME_MS = 10_000;
const MAX_COMMAND_LINE = 8_192;
const NONCE_PATTERN = /^[0-9a-f]{32}$/u;
/** The only accepted expectation keys; anything else is a refusal. */
const EXPECTATION_FIELDS = Object.freeze([
  "pin",
  "hookEndpoint",
  "daemonEndpoint",
  "endpointOwnerPid",
  "maxHops",
]);
/**
 * How Node spawns the helper: private anonymous pipes, hidden, NOT detached,
 * never through a shell.
 */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_SPAWN_OPTIONS = Object.freeze({
  stdio: Object.freeze(["pipe", "pipe", "pipe"] as const),
  windowsHide: true as const,
  detached: false as const,
  shell: false as const,
});
/* ---------------------------------------------------------------- refusals */
/** Refusal stages the helper itself can report (shared binding stages first). */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_HELPER_REFUSALS = Object.freeze([
  ...WINDOWS_IMAGE_BINDING_PS_STAGES,
  "endpoint",
  "listener",
  "listener-security",
  "listener-inherit",
  "accept",
  "peer-self",
  "peer-open",
  "hop-live",
  "hop-image",
  "hop-parent",
  "hop-cycle",
  "hop-open",
  "hops",
  "pin-mismatch",
  "pin-created",
  "same-object",
  "daemon-open",
  "daemon-kind",
  "daemon-inherit",
  "daemon-pid",
  "daemon-owner",
  "daemon-self",
  "daemon-open-process",
  "daemon-object",
  "daemon-created",
  "peer-sequence-order",
  "sequence-order",
  "seq-changed",
  "peer-changed",
  "peer-gone",
  "peer-data",
  "endpoint-gone",
  "hop-changed",
  "changed",
  "release",
  "unexpected",
] as const);
/** Every refusal, helper or Node side. Closed; never a value from the caller. */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_REFUSALS = Object.freeze([
  ...WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_HELPER_REFUSALS,
  "invalid-expectation",
  "unavailable",
  "no-record",
  "cancelled",
  "unsettled",
  // Emitted as `OBS … SEQ=absent`, never as a `REFUSED` stage: the helper has
  // no stage that claims a sequence it could not read.
  "sequence-unavailable",
] as const);

export type WindowsClaudeHookDaemonWitnessRefusal =
  (typeof WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_REFUSALS)[number];

/* ------------------------------------------------------------------ record */

/**
 * The closed attestations a completed chain carries. They are decisions, not
 * observations of identity data: no PID, path, endpoint, handle, or sequence
 * value ever leaves the helper.
 */
export interface WindowsClaudeHookDaemonWitnessObservations {
  readonly hops: number;
  readonly imageBinding: "bound";
  readonly peer: "kernel";
  readonly processObject: "same";
  readonly endpointProcess: "same";
  readonly pipes: "live";
}

/**
 * `witnessed` requires the helper's `WIT … SEQ=ok` record with exit code 0, so
 * it is reachable only where the kernel sequence ABI answers exactly as
 * measured; `OBS … SEQ=absent` can only ever be the `sequence-unavailable`
 * refusal carrying the observations the chain did establish. There is no
 * wall-clock substitute on either side.
 */
export type WindowsClaudeHookDaemonWitness =
  | { readonly outcome: "witnessed"; readonly observations: WindowsClaudeHookDaemonWitnessObservations }
  | { readonly outcome: "refused"; readonly refusal: "sequence-unavailable"; readonly observations: WindowsClaudeHookDaemonWitnessObservations }
  | { readonly outcome: "refused"; readonly refusal: WindowsClaudeHookDaemonWitnessRefusal };

/* ------------------------------------------------------------- expectation */

/**
 * What the caller must pin independently of the kernel: the exact image identity
 * (and the exact process instance it expects the chain to reach), the two
 * endpoints, and the kernel-named ownership reference for the announced
 * endpoint. Both endpoints must already satisfy the shared exact grammar; the
 * helper re-validates them and never normalizes them.
 */
export interface WindowsClaudeHookDaemonWitnessExpectation {
  readonly pin: WindowsImageBindingPin;
  readonly hookEndpoint: string;
  readonly daemonEndpoint: string;
  readonly endpointOwnerPid: number;
  readonly maxHops: number;
}

function parseExpectation(value: unknown): WindowsClaudeHookDaemonWitnessExpectation | null {
  if (typeof value !== "object" || value === null)
    return null;
  let hook;
  let daemon;
  let pin;
  let maxHops;
  let owner;
  try {
    // Inside the guard: `Array.isArray` throws for a revoked proxy. No caller
    // field beyond these five is ever read, so a claimed PID, a start time, or
    // a generation can never enter through an extra property.
    if (Array.isArray(value) || Reflect.ownKeys(value).length !== EXPECTATION_FIELDS.length)
      return null;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string" || !EXPECTATION_FIELDS.includes(key))
        return null;
    }
    hook = Reflect.get(value, "hookEndpoint");
    daemon = Reflect.get(value, "daemonEndpoint");
    pin = Reflect.get(value, "pin");
    maxHops = Reflect.get(value, "maxHops");
    owner = Reflect.get(value, "endpointOwnerPid");
  }
  catch {
    return null;
  }
  const parsedPin = parseWindowsImageBindingPin(pin);
  if (parsedPin === null)
    return null;
  const parsedHook = parseWindowsClaudeInboxLocalEndpoint(hook);
  if (!parsedHook.ok)
    return null;
  const parsedDaemon = parseWindowsClaudeInboxLocalEndpoint(daemon);
  if (!parsedDaemon.ok)
    return null;
  if (parsedHook.endpoint === parsedDaemon.endpoint)
    return null;
  if (typeof owner !== "number" || !Number.isSafeInteger(owner) || owner <= 0 || owner > 2_147_483_647)
    return null;
  if (typeof maxHops !== "number" || !Number.isSafeInteger(maxHops) || maxHops < 1 || maxHops > WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_MAX_HOPS) {
    return null;
  }
  return Object.freeze({
    pin: parsedPin.pin,
    hookEndpoint: parsedHook.endpoint,
    daemonEndpoint: parsedDaemon.endpoint,
    endpointOwnerPid: owner,
    maxHops,
  });
}
/** Validate one expectation completely. Never throws; `null` refuses. */
export function parseWindowsClaudeHookDaemonWitnessExpectation(
  value: unknown,
): WindowsClaudeHookDaemonWitnessExpectation | null {
  return parseExpectation(value);
}
/* ------------------------------------------------------------------ scripts */
/**
 * Fixed command-line bootstrap. Placeholders are decimal integers and the
 * source SHA-256. No byte is ever written to stdout here.
 */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_BOOTSTRAP_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
if($ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage'){exit __LANG_EXIT__}
function HpwBootFail([int]$code){exit (__FAIL_BASE__+$code)}
$HpwBlock=$null
try{
$BootEnc=[Text.UTF8Encoding]::new($false)
$BootIn=[IO.StreamReader]::new([Console]::OpenStandardInput(),$BootEnc,$false,4096)
$BootClock=[Diagnostics.Stopwatch]::StartNew()
$BootHead=[char[]]::new(__HEAD_LEN__);$BootTask=$BootIn.ReadBlockAsync($BootHead,0,__HEAD_LEN__)
if(-not $BootTask.Wait(__FRAME_MS__)){HpwBootFail 51}
if($BootTask.Result -ne __HEAD_LEN__){HpwBootFail 52}
$BootM=[regex]::Match([string]::new($BootHead),'^PRG-HPW1 ([0-9]{8})\n$')
if(-not $BootM.Success){HpwBootFail 53}
$BootLen=[int]$BootM.Groups[1].Value
if($BootLen -gt __MAX_SRC__){HpwBootFail 54}
if($BootLen -ne __SRC_LEN__){HpwBootFail 55}
$BootLeft=[int](__FRAME_MS__-$BootClock.ElapsedMilliseconds)
if($BootLeft -le 0){HpwBootFail 51}
$BootSrc=[char[]]::new($BootLen);$BootTask=$BootIn.ReadBlockAsync($BootSrc,0,$BootLen)
if(-not $BootTask.Wait($BootLeft)){HpwBootFail 51}
if($BootTask.Result -ne $BootLen){HpwBootFail 56}
$BootText=[string]::new($BootSrc)
$BootSha=[Security.Cryptography.SHA256]::Create()
if((-join($BootSha.ComputeHash($BootEnc.GetBytes($BootText))|%{$_.ToString('x2')})) -cne '__SRC_SHA__'){HpwBootFail 57}
try{$HpwBlock=[ScriptBlock]::Create($BootText)}catch{HpwBootFail 58}
}catch{HpwBootFail 59}
if($null -eq $HpwBlock){HpwBootFail 59}
$BootText=$null;$BootSrc=$null
. $HpwBlock
`;
/** The exact `LOCAL\<one segment>` guard for the name the listener is created with. */
const HOOK_NAME_GUARD = String.raw`if($HookName -cnotmatch '^LOCAL\\[A-Za-z0-9._-]{1,200}\z'){ImRefuse 'endpoint'}`;
/** The shared exact endpoint grammar, composed in at module load (never reworded). */
const ENDPOINT_GUARD = `if($DaemonEndpoint -cnotmatch '${WINDOWS_CLAUDE_INBOX_LOCAL_PIPE_PS_PATTERN}'){ImRefuse 'endpoint'}`;
/**
 * The helper body; travels only as the startup frame. Endpoints and paths are
 * base64 UTF-16LE (no path or endpoint ever appears as text in any source);
 * every other expectation is a decimal string compared ordinally. PowerShell
 * 5.1 syntax only; stdout carries only the one record written by `ImEmit`,
 * after every owned handle and the listener were closed and verified closed.
 */
/**
 * The exact endpoint liveness query, exported so a test can run the SAME
 * fragment against a real handle. A class-24 `NtQueryInformationFile` answer is
 * `live` only when the I/O status block reports the whole 40-byte record AND
 * `NamedPipeState` is `CONNECTED` (3): a successful query is not by itself
 * connectivity. `__NT__` is the caller's rendered ntdll interop table.
 */
export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_PS_ENDPOINT_LIVENESS = String.raw`
function ImPipeConnected([IntPtr]$h){
try{
$ios=[byte[]]::new(16);$b=[byte[]]::new(40)
$st=__NT__::NtQueryInformationFile($h,$ios,$b,40,24)
$st -eq 0 -and [BitConverter]::ToUInt64($ios,8) -eq 40 -and [BitConverter]::ToUInt32($b,32) -eq 3
}catch{$false}}`;

export const WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_SOURCE_TEMPLATE = `\n${[
    String.raw`
$ErrorActionPreference='Stop'
$Nonce='__NONCE__';$FailBase=__FAIL_BASE__;$ObservedExit=__OBSERVED_EXIT__;$Z=[IntPtr]::Zero;$K=$null;$N=$null;$W=$null;$Trapped=$false
$Owned=[Collections.Generic.List[IntPtr]]::new()
$Srv=$null;$Safe=$null;$Conn=$Z;$Released=$false
$Clock=[Diagnostics.Stopwatch]::StartNew();$Budget=__BUDGET_MS__
$ImOut=[Console]::OpenStandardOutput()
function ImEmit([string]$line,[int]$code){$b=[Text.Encoding]::ASCII.GetBytes('PRG-HPW1 '+$Nonce+' '+$line+[char]10);try{$ImOut.Write($b,0,$b.Length);$ImOut.Flush()}catch{};exit $code}
function ImCleanup{
if(-not $Released){
$ok=$true
foreach($h in @($Owned.ToArray())){try{if(-not $K::CloseHandle($h)){$ok=$false}}catch{$ok=$false}}
$Owned.Clear();$Released=$true
if($null -ne $Srv){
try{$Srv.Dispose()}catch{$ok=$false}
if($null -eq $Safe -or -not $Safe.IsClosed){$ok=$false}}
$ok}else{$true}}
function ImRefuse([string]$stage){if(-not (ImCleanup)){ImEmit 'REFUSED release' ($FailBase+1)};ImEmit ('REFUSED '+$stage) ($FailBase+1)}
trap{if($Trapped){ImEmit 'REFUSED unexpected' ($FailBase+1)};$script:Trapped=$true;ImRefuse 'unexpected'}
function ImDeadline{if($Clock.ElapsedMilliseconds -ge $Budget){ImRefuse 'deadline'}}
`.trim(),
  WINDOWS_IMAGE_BINDING_PS_HELPERS,
    String.raw`
function ImNonInherit([IntPtr]$h){$f=[int[]]::new(1);try{$K::GetHandleInformation($h,$f) -and (($f[0] -band 1) -eq 0)}catch{$false}}
function ImImg([IntPtr]$h){try{$b=[byte[]]::new(1024);$l=[int[]]::new(1);$l[0]=512;if(-not $K::QueryFullProcessImageNameW($h,0,$b,$l)){return $null};if($l[0] -le 0 -or $l[0] -ge 512){return $null};[Text.Encoding]::Unicode.GetString($b,0,$l[0]*2)}catch{return $null}}
function ImKernelParent([IntPtr]$h){try{$b=[byte[]]::new(48);$r=[int[]]::new(1);if($W::NtQueryInformationProcess($h,0,$b,48,$r) -ne 0 -or $r[0] -ne 48){return -1};$p=[BitConverter]::ToInt64($b,40);if($p -lt 0 -or $p -gt 2147483647){return -1};[int]$p}catch{-1}}
function ImOpen([int]$p){
if($p -le 0){return $Z}
$h=$K::OpenProcess(0x00101000,$false,$p)
if([long]$h -le 0){return $Z}
# Registration precedes validation: a handle that opens and then fails a check is
# released by the SAME checked funnel as an accepted one, never by an inline close.
$Owned.Add($h)|Out-Null
if($K::GetProcessId($h) -ne $p -or -not (ImNonInherit $h) -or -not (ImLive $h)){return $Z}
$h}
function ImSequenceKey([IntPtr]$h){
try{
$b=[byte[]]::new(8);$r=[int[]]::new(1)
if($W::NtQueryInformationProcess($h,92,$b,8,$r) -ne 0 -or $r[0] -ne 8){return $null}
$v=[BitConverter]::ToUInt64($b,0)
if($v -eq 0){return $null}
[string]$v}catch{$null}}
function ImHookLive{
$av=[int[]]::new(1);$tot=[int[]]::new(1)
if($K::PeekNamedPipe($Conn,$null,0,$null,$av,$tot)){if($av[0] -eq 0){return 'live'};'data'}else{'gone'}}
`.trim(),
  WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_PS_ENDPOINT_LIVENESS,
    String.raw`
function ImEndpointLive{if(ImPipeConnected $Hep){return 'live'};'gone'}
`.trim(),
  WINDOWS_IMAGE_BINDING_PS_PLATFORM,
  "try{",
  WINDOWS_IMAGE_BINDING_PS_INTEROP_PROLOGUE,
    String.raw`
$TA=[int[]]
ImDef $TK 'kernel32.dll' 'GetHandleInformation' $TF @($TI,$TA)
ImDef $TK 'kernel32.dll' 'GetNamedPipeClientProcessId' $TF @($TI,$TA)
ImDef $TK 'kernel32.dll' 'GetNamedPipeServerProcessId' $TF @($TI,$TA)
ImDef $TK 'kernel32.dll' 'PeekNamedPipe' $TF @($TI,$TY,$TN,$TY,$TA,$TA)
ImDef $TK 'kernel32.dll' 'QueryFullProcessImageNameW' $TF @($TI,$TN,$TY,$TA)
ImDef $TK 'api-ms-win-core-handle-l1-1-0.dll' 'CompareObjectHandles' $TF @($TI,$TI)
`.trim(),
  "}catch{ImRefuse 'interop-define'}",
  WINDOWS_IMAGE_BINDING_PS_INTEROP_EPILOGUE,
    String.raw`
try{
$TW=$Mod.DefineType('PrgHpwN',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
ImDef $TW 'ntdll.dll' 'NtQueryInformationProcess' $TN @($TI,$TN,$TY,$TN,$TA)
ImDef $TW 'ntdll.dll' 'NtQueryInformationFile' $TN @($TI,$TY,$TY,$TN,$TN)
$W=$TW.CreateType()
}catch{ImRefuse 'interop-define'}
`.trim(),
    String.raw`
$HookEndpoint=ImS '__HOOK__';$DaemonEndpoint=ImS '__ENDPOINT__';$Image=ImS '__IMAGE__'
$WantPid=[int]'__PID__';$WantCreated='__CREATED__';$WantOwner=[int]'__OWNER__';$MaxHops=[int]'__MAX_HOPS__'
if($HookEndpoint -cnotmatch '` + WINDOWS_CLAUDE_INBOX_LOCAL_PIPE_PS_PATTERN + String.raw`'){ImRefuse 'endpoint'}
` + ENDPOINT_GUARD + String.raw`
$HookSeg=$HookEndpoint.Substring(15);$DaemonSeg=$DaemonEndpoint.Substring(15)
if($HookSeg -ceq '.' -or $HookSeg -ceq '..' -or $HookSeg.EndsWith('.',[StringComparison]::Ordinal)){ImRefuse 'endpoint'}
if($DaemonSeg -ceq '.' -or $DaemonSeg -ceq '..' -or $DaemonSeg.EndsWith('.',[StringComparison]::Ordinal)){ImRefuse 'endpoint'}
if($HookEndpoint -ceq $DaemonEndpoint){ImRefuse 'endpoint'}
$HookName='LOCAL\'+$HookSeg
` + HOOK_NAME_GUARD + String.raw`
ImDeadline
# The owned test peer must already exist. Establish the helper's own order on
# the same boot BEFORE this helper creates the specific listener.
$Verifier=ImOpen $PID
$VerifierKey=$null
if($Verifier -ne $Z){$VerifierKey=ImSequenceKey $Verifier}
$Si=$null;$Sec=$null;$Raw=$null
try{
$Si=[Security.Principal.SecurityIdentifier][Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$Sec=New-Object IO.Pipes.PipeSecurity
$Sec.SetAccessRuleProtection($true,$false)|Out-Null
$Sec.AddAccessRule((New-Object IO.Pipes.PipeAccessRule($Si,'ReadWrite','Allow')))
$Raw=[Security.AccessControl.RawSecurityDescriptor]::new($Sec.GetSecurityDescriptorBinaryForm(),0)
}catch{$Sec=$null}
if($null -eq $Sec){ImRefuse 'listener'}
# Structural, spelling-free: the exact descriptor bytes the listener is created
# from carry a present, protected DACL of exactly one explicit Allow ACE for the
# current user's SID with exactly ReadWrite|Synchronize, and nothing else.
$SecOk=$false
try{
$Cf=[int]$Raw.ControlFlags;$Dacl=$Raw.DiscretionaryAcl
$WantMask=[int][IO.Pipes.PipeAccessRights]::ReadWrite -bor [int][IO.Pipes.PipeAccessRights]::Synchronize
if($null -ne $Si -and ($Cf -band 0x1004) -eq 0x1004 -and $null -ne $Dacl -and $Dacl.Count -eq 1){
$Ace=$Dacl[0]
$SecOk=($Ace -is [Security.AccessControl.CommonAce] -and $Ace.AceType -eq [Security.AccessControl.AceType]::AccessAllowed -and $Ace.AceQualifier -eq [Security.AccessControl.AceQualifier]::AccessAllowed -and -not $Ace.IsCallback -and [int]$Ace.AceFlags -eq 0 -and $Ace.SecurityIdentifier -is [Security.Principal.SecurityIdentifier] -and $Ace.SecurityIdentifier.Equals($Si) -and $Ace.AccessMask -eq $WantMask)}
$Rules=$Sec.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
if(-not $Sec.AreAccessRulesProtected -or $Rules.Count -ne 1){$SecOk=$false}
else{$R=$Rules[0];if($R.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $R.IsInherited -or [int]$R.InheritanceFlags -ne 0 -or [int]$R.PropagationFlags -ne 0 -or -not $R.IdentityReference.Equals($Si) -or [int]$R.PipeAccessRights -ne $WantMask){$SecOk=$false}}
}catch{$SecOk=$false}
if($SecOk -ne $true){ImRefuse 'listener-security'}
try{$Srv=New-Object IO.Pipes.NamedPipeServerStream($HookName,[IO.Pipes.PipeDirection]::InOut,1,[IO.Pipes.PipeTransmissionMode]::Byte,[IO.Pipes.PipeOptions]::Asynchronous,0,0,$Sec)}catch{$Srv=$null}
if($null -eq $Srv){ImRefuse 'listener'}
try{$Safe=$Srv.SafePipeHandle}catch{$Safe=$null}
try{$Conn=$Srv.SafePipeHandle.DangerousGetHandle()}catch{$Conn=$Z}
if([long]$Conn -le 0){ImRefuse 'listener'}
if(-not (ImNonInherit $Conn)){ImRefuse 'listener-inherit'}
$Task=$null
try{$Task=$Srv.BeginWaitForConnection($null,$null)}catch{$Task=$null}
if($null -eq $Task){ImRefuse 'accept'}
$Left=[int]($Budget-$Clock.ElapsedMilliseconds-__ACCEPT_SLACK__)
if($Left -lt 1){ImRefuse 'deadline'}
[void]$Task.AsyncWaitHandle.WaitOne($Left)
if(-not $Task.IsCompleted){ImDeadline;ImRefuse 'accept'}
$Cp=[int[]]::new(1)
if(-not ($K::GetNamedPipeClientProcessId($Conn,$Cp) -and $Cp[0] -gt 0)){ImRefuse 'accept'}
$Al=ImHookLive
if($Al -ceq 'data'){ImRefuse 'peer-data'}
if($Al -cne 'live'){ImRefuse 'peer-gone'}
try{[void]$Srv.EndWaitForConnection($Task)}catch{ImRefuse 'accept'}
if(-not $Srv.IsConnected){ImRefuse 'accept'}
ImDeadline
$Peer=$Cp[0]
if($Peer -eq $PID){ImRefuse 'peer-self'}
$Cur=ImOpen $Peer
if([long]$Cur -le 0){ImRefuse 'peer-open'}
$InitialPeerKey=ImSequenceKey $Cur
if($null -ne $VerifierKey -and $null -ne $InitialPeerKey -and [bigint]$InitialPeerKey -ge [bigint]$VerifierKey){ImRefuse 'peer-sequence-order'}
$HopPids=[Collections.Generic.List[int]]::new()
$HopHandles=[Collections.Generic.List[IntPtr]]::new()
$Depth=0
while($true){
$Depth++
$HopPids.Add($K::GetProcessId($Cur))|Out-Null
$HopHandles.Add($Cur)|Out-Null
if(-not (ImLive $Cur)){ImRefuse 'hop-live'}
$Img=ImImg $Cur
if($null -eq $Img){ImRefuse 'hop-image'}
if([string]::Equals($Img,$Image,[StringComparison]::Ordinal)){break}
if($Depth -ge $MaxHops){ImRefuse 'hops'}
$Par=ImKernelParent $Cur
if($Par -le 0){ImRefuse 'hop-parent'}
if($HopPids.Contains($Par)){ImRefuse 'hop-cycle'}
$Next=ImOpen $Par
if([long]$Next -le 0){ImRefuse 'hop-open'}
$Cur=$Next}
$Nearest=$Cur
$NearestPid=$HopPids[$HopPids.Count-1]
if($NearestPid -ne $WantPid){ImRefuse 'pin-mismatch'}
if((ImCreated $Nearest) -cne $WantCreated){ImRefuse 'pin-created'}
`.trim(),
  WINDOWS_IMAGE_BINDING_PS_HOLD,
    String.raw`
if($K::GetProcessId($Hp) -ne $NearestPid -or -not (ImLive $Hp)){ImRefuse 'same-object'}
if((ImCreated $Hp) -cne (ImCreated $Nearest)){ImRefuse 'same-object'}
if(-not $K::CompareObjectHandles($Hp,$Nearest)){ImRefuse 'same-object'}
ImDeadline
$Hep=$K::CreateFileW((ImW $DaemonEndpoint),0x00000080,0,$Z,3,0x00110000,$Z)
if([long]$Hep -le 0){ImRefuse 'daemon-open'}
$Owned.Add($Hep)|Out-Null
if($K::GetFileType($Hep) -ne 3){ImRefuse 'daemon-kind'}
if(-not (ImNonInherit $Hep)){ImRefuse 'daemon-inherit'}
$Sp=[int[]]::new(1)
if(-not ($K::GetNamedPipeServerProcessId($Hep,$Sp) -and $Sp[0] -gt 0)){ImRefuse 'daemon-pid'}
if($Sp[0] -ne $WantOwner){ImRefuse 'daemon-owner'}
if($Sp[0] -eq $PID){ImRefuse 'daemon-self'}
$Dp=ImOpen $Sp[0]
if([long]$Dp -le 0){ImRefuse 'daemon-open-process'}
if($K::GetProcessId($Dp) -ne $Sp[0] -or -not (ImLive $Dp)){ImRefuse 'daemon-object'}
if(-not $K::CompareObjectHandles($Dp,$Nearest)){ImRefuse 'daemon-object'}
if((ImCreated $Dp) -cne (ImCreated $Nearest)){ImRefuse 'daemon-created'}
$Keys=[Collections.Generic.List[string]]::new()
foreach($h in $HopHandles){
$Key=ImSequenceKey $h
if($null -eq $Key){$Keys.Clear();break}
$Keys.Add($Key)|Out-Null}
$SeqOk=$null -ne $VerifierKey -and $null -ne $InitialPeerKey -and $Keys.Count -eq $HopHandles.Count
if($SeqOk){
if($Keys[0] -cne $InitialPeerKey){ImRefuse 'seq-changed'}
$Mono=$true
for($i=1;$i -lt $Keys.Count;$i++){if([bigint]$Keys[$i] -ge [bigint]$Keys[$i-1]){$Mono=$false;break}}
if(-not $Mono){ImRefuse 'sequence-order'}}
if(-not (ImPinned (ImFile $Hf))){ImRefuse 'changed'}
if($N::NtQueryInformationProcess($Hp,__CLASS__,[IntPtr[]]@($Hf),8,$Z) -ne 0){ImRefuse 'changed'}
# Sample the original pipe handles, then recheck the retained processes: a
# terminated process object cannot become live again, so the later process checks
# establish liveness AT the earlier pipe samples. Still a sampled observation.
$Sp2=[int[]]::new(1)
if(-not ($K::GetNamedPipeServerProcessId($Hep,$Sp2) -and $Sp2[0] -eq $Sp[0])){ImRefuse 'endpoint-gone'}
$Hl=ImHookLive
if($Hl -ceq 'data'){ImRefuse 'peer-data'}
if($Hl -cne 'live'){ImRefuse 'peer-gone'}
if((ImEndpointLive) -cne 'live'){ImRefuse 'endpoint-gone'}
$Cp2=[int[]]::new(1)
if(-not ($K::GetNamedPipeClientProcessId($Conn,$Cp2) -and $Cp2[0] -eq $Peer)){ImRefuse 'peer-changed'}
for($i=0;$i -lt $HopHandles.Count;$i++){
$h=$HopHandles[$i]
if($K::GetProcessId($h) -ne $HopPids[$i] -or -not (ImLive $h)){ImRefuse 'hop-changed'}
if($i -lt ($HopHandles.Count-1)){$edge=ImKernelParent $h;if($edge -ne $HopPids[$i+1]){ImRefuse 'hop-changed'}}
if($SeqOk){$Key2=ImSequenceKey $h;if($null -eq $Key2 -or $Key2 -cne $Keys[$i]){ImRefuse 'seq-changed'}}}
if(-not (ImLive $Dp) -or -not $K::CompareObjectHandles($Dp,$Nearest) -or (ImCreated $Dp) -cne $WantCreated){ImRefuse 'daemon-object'}
if($SeqOk -and (ImSequenceKey $Dp) -cne $Keys[$Keys.Count-1]){ImRefuse 'seq-changed'}
ImDeadline
if(-not (ImCleanup)){ImEmit 'REFUSED release' ($FailBase+1)}
$Head='H='+$Depth+' IMG=bound PEER=kernel OBJ=same DAEMON=same PIPE=live SEQ='
if(-not $SeqOk){ImEmit ('OBS '+$Head+'absent') $ObservedExit}
ImEmit ('WIT '+$Head+'ok') 0
`.trim(),
].join("\n")}\n`;
/**
 * The exact final hook-liveness sample the test-only rendezvous precedes. It
 * occurs once in the template (the accept-time sample is `$Al=ImHookLive`).
 */
const FINAL_HOOK_SAMPLE_ANCHOR = "\n$Hl=ImHookLive\n";
/**
 * Test-only peer-close rendezvous, rendered ONLY for a fixture issued by
 * `createWindowsClaudeHookDaemonWitnessPeerCloseFixture()`. A fixed module
 * fragment: no caller-supplied code, one module-minted name, read-only access,
 * identification-level SQOS, the original budget, zero bytes accepted.
 */
const PEER_CLOSE_RENDEZVOUS_FRAGMENT = (String.raw`
$RvEndpoint=ImS '__RENDEZVOUS__'
if($RvEndpoint -cnotmatch '` + WINDOWS_CLAUDE_INBOX_LOCAL_PIPE_PS_PATTERN + String.raw`'){ImRefuse 'endpoint'}
$RvName='LOCAL\'+$RvEndpoint.Substring(15)
$Rv=$null;$RvSafe=$null;$RvOpen=$false;$RvAck=$false
try{
$RvLeft=[int]($Budget-$Clock.ElapsedMilliseconds-__ACCEPT_SLACK__)
if($RvLeft -ge 1){
$Rv=[IO.Pipes.NamedPipeClientStream]::new('.',$RvName,[IO.Pipes.PipeDirection]::In,[IO.Pipes.PipeOptions]::Asynchronous,[Security.Principal.TokenImpersonationLevel]::Identification)
$Rv.Connect($RvLeft);$RvOpen=$true
$RvSafe=$Rv.SafePipeHandle
$RvBuf=[byte[]]::new(1);$RvRead=$Rv.BeginRead($RvBuf,0,1,$null,$null)
$RvLeft=[int]($Budget-$Clock.ElapsedMilliseconds-__ACCEPT_SLACK__)
if($RvLeft -ge 1 -and $RvRead.AsyncWaitHandle.WaitOne($RvLeft)){$RvAck=($Rv.EndRead($RvRead) -eq 0)}}
}catch{$RvAck=$false}
if($null -ne $Rv){try{$Rv.Dispose()}catch{}}
if($RvOpen -and ($null -eq $RvSafe -or -not $RvSafe.IsClosed)){ImRefuse 'release'}
if(-not $RvAck){if($Clock.ElapsedMilliseconds -ge ($Budget-__ACCEPT_SLACK__)){ImRefuse 'deadline'};ImRefuse 'unexpected'}
`).trim();
/** Insert the test-only rendezvous immediately before the final hook sample. */
function peerCloseRendezvousTemplate(): string {
    const at = WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_SOURCE_TEMPLATE.indexOf(FINAL_HOOK_SAMPLE_ANCHOR);
    if (at < 0 || WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_SOURCE_TEMPLATE.indexOf(FINAL_HOOK_SAMPLE_ANCHOR, at + 1) >= 0)
        throw new Error("final hook sample anchor");
    return `${WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_SOURCE_TEMPLATE.slice(0, at)}\n${PEER_CLOSE_RENDEZVOUS_FRAGMENT}${WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_SOURCE_TEMPLATE.slice(at)}`;
}
/* -------------------------------------------------------------- rendering */
const render = renderWindowsImageBindingTemplate;

/** One rendered helper run: what to spawn, and the frame to feed it. */
export interface WindowsClaudeHookDaemonWitnessLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly source: string;
  readonly sourceSha256: string;
  readonly startupFrame: Buffer;
  readonly commandLineLength: number;
}

/** Caller input for one render. */
export interface WindowsClaudeHookDaemonWitnessLaunchInput {
  readonly powershellPath: string;
  readonly expectation: unknown;
  /** The caller's own deadline; the helper keeps its budget inside it. */
  readonly budgetMs: number;
  readonly nonce: string;
}

/**
 * Validate one expectation independently and render the helper. Throws (rendering
 * nothing) for an inadmissible expectation, budget, nonce, or PowerShell path.
 */
export function buildWindowsClaudeHookDaemonWitnessLaunch(
  input: WindowsClaudeHookDaemonWitnessLaunchInput,
): WindowsClaudeHookDaemonWitnessLaunch {
    return buildLaunch(input, undefined);
}
/**
 * The renderer. `rendezvous` is set ONLY by a prover whose fixture was issued by
 * the test-only peer-close minter, read from the module-private registry.
 */
function buildLaunch(
  input: WindowsClaudeHookDaemonWitnessLaunchInput,
  rendezvous: string | undefined,
): WindowsClaudeHookDaemonWitnessLaunch {
    const powershellPath = validatePowerShellPath(input.powershellPath);
    const { budgetMs, nonce } = input;
    if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce))
        throw new Error("nonce must be 32 lowercase hex");
    const expectation = parseExpectation(input.expectation);
    if (expectation === null)
        throw new Error("expectation malformed");
    let rendezvousValues: Readonly<Record<string, string>> = {};
    if (rendezvous !== undefined) {
        const parsedRendezvous = parseWindowsClaudeInboxLocalEndpoint(rendezvous);
        if (!parsedRendezvous.ok || parsedRendezvous.endpoint === expectation.hookEndpoint || parsedRendezvous.endpoint === expectation.daemonEndpoint)
            throw new Error("rendezvous malformed");
        rendezvousValues = { RENDEZVOUS: Buffer.from(parsedRendezvous.endpoint, "utf16le").toString("base64") };
    }
    if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0 || budgetMs > 600_000)
        throw new Error("budget out of range");
    const helperBudgetMs = budgetMs - WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_EXIT_GRACE_MS;
    if (helperBudgetMs < WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_MIN_BUDGET_MS)
        throw new Error("budget leaves no exit grace");
    const parsed = parseWindowsImageBindingPin(expectation.pin);
    if (parsed === null)
        throw new Error("pin malformed");
    const template = rendezvous === undefined ? WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_SOURCE_TEMPLATE : peerCloseRendezvousTemplate();
    const source = render(template, {
        ...rendezvousValues,
        // The endpoint-liveness fragment calls the ntdll table the helper already
        // declares (`$W` holds `NtQueryInformationProcess` and
        // `NtQueryInformationFile`). Rendered values are keyed by bare placeholder
        // name, so this binds `__NT__`.
        NT: "$W",
        NONCE: nonce,
        FAIL_BASE: String(WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_FAIL_BASE),
        OBSERVED_EXIT: String(WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_OBSERVED_EXIT),
        BUDGET_MS: String(helperBudgetMs),
        MAX_HOPS: String(expectation.maxHops),
        OWNER: String(expectation.endpointOwnerPid),
        ACCEPT_SLACK: String(WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_ACCEPT_SLACK_MS),
        HOOK: Buffer.from(expectation.hookEndpoint, "utf16le").toString("base64"),
        ENDPOINT: Buffer.from(expectation.daemonEndpoint, "utf16le").toString("base64"),
        // The chain compares the kernel-reported image path of each hop against the
        // pinned image path ordinally; the shared hold fragment re-reads the same
        // value through `PATH`, and the two must be the identical rendered value.
        IMAGE: Buffer.from(parsed.expect.imagePath, "utf16le").toString("base64"),
        ...windowsImageBindingHoldValues(parsed.expect),
    });
    if (!/^[\t\n\r -~]+$/u.test(source) || source.length > MAX_SOURCE_BYTES)
        throw new Error("helper source malformed");
    const sourceSha256 = createHash("sha256").update(source, "ascii").digest("hex");
    const header = `${WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_BOOT_MAGIC}${String(source.length).padStart(BOOT_LENGTH_DIGITS, "0")}\n`;
    if (header.length !== BOOT_HEADER_BYTES)
        throw new Error("startup header length");
    const startupFrame = Buffer.concat([Buffer.from(header, "ascii"), Buffer.from(source, "ascii")]);
    const bootstrap = render(WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_BOOTSTRAP_TEMPLATE, {
        LANG_EXIT: String(WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_BOOT_FAIL_MIN),
        FAIL_BASE: String(WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_FAIL_BASE),
        HEAD_LEN: String(BOOT_HEADER_BYTES),
        FRAME_MS: String(STARTUP_FRAME_MS),
        MAX_SRC: String(MAX_SOURCE_BYTES),
        SRC_LEN: String(source.length),
        SRC_SHA: sourceSha256,
    });
    const encoded = Buffer.from(bootstrap, "utf16le").toString("base64");
    const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded];
    const commandLineLength = `"${powershellPath}" `.length + args.join(" ").length;
    if (commandLineLength > MAX_COMMAND_LINE)
        throw new Error("helper command line too long");
    return Object.freeze({
        file: powershellPath,
        args: Object.freeze(args),
        source,
        sourceSha256,
        startupFrame,
        commandLineLength,
    });
}
/* ------------------------------------------------------------ classification */
const RECORD = /^PRG-HPW1 ([0-9a-f]{32}) ([^\n]*)\n$/u;
const REFUSED = /^REFUSED ([a-z-]{1,32})$/u;
const ATTESTED = /^(?:OBS|WIT) H=([1-8]) IMG=bound PEER=kernel OBJ=same DAEMON=same PIPE=live SEQ=(absent|ok)$/u;
function refused(
  refusal: WindowsClaudeHookDaemonWitnessRefusal,
): WindowsClaudeHookDaemonWitness {
    return Object.freeze({ outcome: "refused", refusal });
}

/** The closed result of one helper process, as Node sees it. */
export interface WindowsClaudeHookDaemonWitnessExit {
  readonly stdout: Buffer;
  readonly code: number | null;
  readonly signal: string | null;
  readonly nonce: string;
}
/**
 * Map one closed helper process into an outcome. `witnessed` only for a WIT
 * record whose kernel sequence attestation is `ok` and whose exit code is 0; the
 * observations alone for an OBS record with the exact observed exit code, which
 * is always the `sequence-unavailable` refusal; a helper refusal only with its
 * exact closed stage and refusal exit code. Anything else is `no-record`, and no
 * clock, PID, endpoint, or sequence value is ever read out of the record for
 * comparison. Never throws.
 */
export function classifyWindowsClaudeHookDaemonWitnessExit(
  exit: WindowsClaudeHookDaemonWitnessExit,
): WindowsClaudeHookDaemonWitness {
    try {
        const { stdout, code, signal, nonce } = exit;
        if (!Buffer.isBuffer(stdout) || signal !== null)
            return refused("no-record");
        if (stdout.some((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a)))
            return refused("no-record");
        const record = RECORD.exec(stdout.toString("ascii"));
        if (record === null || record[1] !== nonce)
            return refused("no-record");
        const body = record[2];
        const refusal = REFUSED.exec(body);
        if (refusal !== null) {
            if (code !== WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_REFUSED_EXIT)
                return refused("no-record");
            const stage = WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_HELPER_REFUSALS.find((name) => name === refusal[1]);
            return stage === undefined ? refused("no-record") : refused(stage);
        }
        const attested = ATTESTED.exec(body);
        if (attested === null)
            return refused("no-record");
        const hops = Number(attested[1]);
        if (!Number.isSafeInteger(hops) || hops < 1 || hops > WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_MAX_HOPS)
            return refused("no-record");
        const observations: WindowsClaudeHookDaemonWitnessObservations = Object.freeze({
            hops,
            imageBinding: "bound",
            peer: "kernel",
            processObject: "same",
            endpointProcess: "same",
            pipes: "live",
        });
        const key = attested[2];
        if (key === "absent") {
            return code === WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_OBSERVED_EXIT
                ? Object.freeze({ outcome: "refused", refusal: "sequence-unavailable", observations })
                : refused("no-record");
        }
        return code === 0 && body.startsWith("WIT ")
            ? Object.freeze({ outcome: "witnessed", observations })
            : refused("no-record");
    }
    catch {
        return refused("no-record");
    }
}
export type WindowsClaudeHookDaemonWitnessSpawn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface WindowsClaudeHookDaemonWitnessProverOptions {
  /** Trusted absolute System32 Windows PowerShell 5.1 path from the caller's resolver. */
  readonly powershellPath: string;
  /**
   * The endpoint names of THIS fixture run, minted by
   * `createWindowsClaudeHookDaemonWitnessFixture()`. A fixture this module did
   * not issue throws at creation; an expectation naming anything else refuses
   * `invalid-expectation` before anything is spawned.
   */
  readonly fixture: WindowsClaudeHookDaemonWitnessFixture;
  /** The helper's exact allowlisted spawn environment (read per run). */
  readonly helperEnvironment: () => Readonly<Record<string, string>> | undefined;
  readonly spawn?: WindowsClaudeHookDaemonWitnessSpawn;
  readonly nonce?: () => string;
  readonly timeoutMs?: number;
  readonly cleanupMs?: number;
  /** Monotonic clock in milliseconds (production: `performance.now`). */
  readonly now?: () => number;
  /**
   * Optional caller cancellation. Aborting kills the exact owned helper once and
   * refuses `cancelled`; it can never authorize anything.
   */
  readonly signal?: AbortSignal;
  /**
   * Disable-only test override for the real launcher: any value other than
   * `win32` refuses `unavailable` before anything is spawned. It can never
   * authorize the real launcher on a non-Windows host, where the validated
   * `C:\...` path is not absolute and must never reach a PATH search; only an
   * injected `spawn` function bypasses the host check.
   */
  readonly platform?: string;
}

/** The prover seam. Every failure is a closed refusal; nothing throws. */
export interface WindowsClaudeHookDaemonWitnessProver {
  readonly prove: (expectation: unknown) => Promise<WindowsClaudeHookDaemonWitness>;
}

const productionSpawn: WindowsClaudeHookDaemonWitnessSpawn = (file, args, options) => nodeSpawn(file, [...args], options);

/**
 * The two endpoint names ONE fixture run owns. A retained PID never binds a
 * name to a listener, so the real prover only ever runs against names this
 * module minted: the caller cannot substitute an unrelated pipe that happens to
 * satisfy the grammar, and no arbitrary listener is ever consumed.
 */
export interface WindowsClaudeHookDaemonWitnessFixture {
  readonly hookEndpoint: string;
  readonly daemonEndpoint: string;
}

/**
 * Fixtures this module issued. Identity is the frozen object itself, so a
 * hand-rolled literal carrying the same two strings is not an issued fixture.
 */
const issuedWitnessFixtures = new WeakSet<WindowsClaudeHookDaemonWitnessFixture>();

/**
 * Mint the endpoint names for one fixture run. This allocates nothing in the
 * kernel: the fixture creates the listeners it announces, and the helper only
 * ever creates its own hook listener on the minted name.
 */
export function createWindowsClaudeHookDaemonWitnessFixture(): WindowsClaudeHookDaemonWitnessFixture {
  const prefix = `\\\\.\\pipe\\LOCAL\\prg-hpw-${randomBytes(16).toString("hex")}`;
  const fixture = Object.freeze({ hookEndpoint: `${prefix}-hook`, daemonEndpoint: `${prefix}-ep` });
  issuedWitnessFixtures.add(fixture);
  return fixture;
}

/** A test-only fixture that additionally owns one private rendezvous name. */
export interface WindowsClaudeHookDaemonWitnessPeerCloseFixture extends WindowsClaudeHookDaemonWitnessFixture {
  readonly rendezvousEndpoint: string;
}

/**
 * Rendezvous names of fixtures issued by the test-only peer-close minter, keyed
 * by the frozen issued object. The prover reads the name ONLY from here.
 */
const peerCloseRendezvous = new WeakMap<WindowsClaudeHookDaemonWitnessFixture, string>();

/**
 * TEST-ONLY. Mint the endpoint names for one peer-close fixture run plus one
 * private rendezvous name the fixture peer serves. A prover built on this
 * fixture renders the default helper with only the fixed rendezvous fragment
 * before its final hook-liveness sample (see "Test-only peer-close
 * rendezvous"). It allocates nothing in the kernel and grants nothing.
 */
export function createWindowsClaudeHookDaemonWitnessPeerCloseFixture(): WindowsClaudeHookDaemonWitnessPeerCloseFixture {
  const prefix = `\\\\.\\pipe\\LOCAL\\prg-hpw-${randomBytes(16).toString("hex")}`;
  const fixture = Object.freeze({ hookEndpoint: `${prefix}-hook`, daemonEndpoint: `${prefix}-ep`, rendezvousEndpoint: `${prefix}-rv` });
  issuedWitnessFixtures.add(fixture);
  peerCloseRendezvous.set(fixture, fixture.rendezvousEndpoint);
  return fixture;
}

/**
 * Create the exact prover. Nothing is spawned until `prove`. Throws only for an
 * invalid PowerShell path or bounds.
 */
export function createWindowsClaudeHookDaemonWitnessProver(
  options: WindowsClaudeHookDaemonWitnessProverOptions,
): WindowsClaudeHookDaemonWitnessProver {
    const powershellPath = validatePowerShellPath(options.powershellPath);
    const fixture = options.fixture;
    if (fixture === null || typeof fixture !== "object" || !issuedWitnessFixtures.has(fixture)) {
      throw new Error("unissued witness fixture");
    }
    const rendezvous = peerCloseRendezvous.get(fixture);
    const timeoutMs = options.timeoutMs ?? WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_TIMEOUT_MS;
    const cleanupMs = options.cleanupMs ?? WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_CLEANUP_MS;
    const readNow = options.now ?? (() => performance.now());
    // Every clock read is non-throwing: a failed read is NaN, which refuses.
    const now = () => {
        try {
            return readNow();
        }
        catch {
            return Number.NaN;
        }
    };
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000)
        throw new Error("timeoutMs out of range");
    if (!Number.isSafeInteger(cleanupMs) || cleanupMs <= 0 || cleanupMs > 60_000)
        throw new Error("cleanupMs out of range");
    const injectedSpawn = options.spawn;
    const spawnHelper = injectedSpawn ?? productionSpawn;
    const native = typeof injectedSpawn === "function"
        || (process.platform === "win32" && (options.platform ?? "win32") === "win32");
    const makeNonce = options.nonce ?? (() => randomBytes(16).toString("hex"));
    return Object.freeze({
        prove: (expectation: unknown): Promise<WindowsClaudeHookDaemonWitness> => {
            try {
                // The endpoints are bound to this fixture's minted names before
                // the platform guard and before anything is spawned: a name the
                // fixture did not mint can never reach `CreateFileW`, whatever
                // PID accompanies it.
                const parsed = parseExpectation(expectation);
                if (parsed === null || parsed.hookEndpoint !== fixture.hookEndpoint || parsed.daemonEndpoint !== fixture.daemonEndpoint) {
                    return Promise.resolve(refused("invalid-expectation"));
                }
                return proveOnce(powershellPath, options.helperEnvironment, spawnHelper, native, makeNonce, now, timeoutMs, cleanupMs, options.signal, parsed, rendezvous);
            }
            catch {
                return Promise.resolve(refused("unavailable"));
            }
        },
    });
}
function proveOnce(
  powershellPath: string,
  helperEnvironment: () => Readonly<Record<string, string>> | undefined,
  spawnHelper: WindowsClaudeHookDaemonWitnessSpawn,
  native: boolean,
  makeNonce: () => string,
  now: () => number,
  timeoutMs: number,
  cleanupMs: number,
  signal: AbortSignal | undefined,
  candidate: unknown,
  rendezvous: string | undefined,
): Promise<WindowsClaudeHookDaemonWitness> {
    const expectation = parseExpectation(candidate);
    if (expectation === null)
        return Promise.resolve(refused("invalid-expectation"));
    if (!native)
        return Promise.resolve(refused("unavailable"));
    if (signal?.aborted === true)
        return Promise.resolve(refused("cancelled"));
    let launch: WindowsClaudeHookDaemonWitnessLaunch;
    let env: Readonly<Record<string, string>>;
    let nonce: string;
    let deadlineAt: number;
    try {
        nonce = makeNonce();
        launch = buildLaunch({ powershellPath, expectation, budgetMs: timeoutMs, nonce }, rendezvous);
        const helperEnv = helperEnvironment();
        if (helperEnv === undefined || helperEnv === null || typeof helperEnv !== "object")
            return Promise.resolve(refused("unavailable"));
        env = helperEnv;
        // The absolute acceptance deadline, fixed before the spawn. The kill timer
        // only terminates; acceptance rechecks this clock when `close` runs.
        deadlineAt = now() + timeoutMs;
        if (!Number.isFinite(deadlineAt))
            return Promise.resolve(refused("unavailable"));
    }
    catch {
        return Promise.resolve(refused("unavailable"));
    }
    return new Promise((resolve) => {
        let settled = false;
        let result = refused("no-record");
        let abandoned = false;
        let closed = false;
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
        let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
        let cancelListener: (() => void) | undefined;
        const detach = () => {
            if (cancelListener === undefined)
                return;
            try {
                signal?.removeEventListener("abort", cancelListener);
            }
            catch { /* nothing more can be done */ }
            cancelListener = undefined;
        };
        const finish = () => {
            if (settled)
                return;
            settled = true;
            if (deadlineTimer !== undefined)
                clearTimeout(deadlineTimer);
            if (cleanupTimer !== undefined)
                clearTimeout(cleanupTimer);
            detach();
            resolve(result);
        };
        let owned: ChildProcess | null | undefined;
        try {
            owned = spawnHelper(launch.file, launch.args, {
                ...WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_SPAWN_OPTIONS,
                stdio: [...WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_SPAWN_OPTIONS.stdio],
                env: { ...env },
            });
        }
        catch {
            result = refused("unavailable");
            finish();
            return;
        }
        if (owned === null || typeof owned !== "object" || owned.stdin == null || owned.stdout == null || owned.stderr == null) {
            try {
                owned?.kill();
            }
            catch { /* nothing more can be done */ }
            result = refused("unavailable");
            finish();
            return;
        }
        // The exact owned ChildProcess handle only; never a numeric PID. The first
        // abandonment wins: one kill, one refusal, and settlement is confirmed only
        // by `close` (the child exited AND its stdio closed), never by `exit` alone.
        const abandon = (refusal: WindowsClaudeHookDaemonWitnessRefusal) => {
            if (abandoned || settled)
                return;
            abandoned = true;
            result = refused(refusal);
            try {
                owned.kill();
            }
            catch { /* the cleanup bound below still decides */ }
            if (!closed) {
                cleanupTimer ??= setTimeout(() => {
                    if (closed || settled)
                        return;
                    // The cleanup bound expired while the helper's `close` stayed
                    // unconfirmed: the abandonment stands, but settlement is not claimed.
                    result = refused("unsettled");
                    finish();
                }, cleanupMs);
            }
        };
        const chunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stdoutFailed = false;
        let spawned = false;
        owned.on("spawn", () => { spawned = true; });
        owned.on("error", () => {
            // Before `spawn`, no process exists; later errors leave `close`/deadline to decide.
            if (!spawned && !abandoned) {
                result = refused("unavailable");
                finish();
            }
        });
        owned.stdin.on("error", () => { });
        owned.stdout.on("error", () => { stdoutFailed = true; });
        owned.stderr.on("error", () => { });
        owned.stderr.on("data", () => { });
        owned.stdout.on("data", (chunk: Buffer) => {
            stdoutBytes += chunk.length;
            if (stdoutBytes > WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_MAX_STDOUT_BYTES) {
                chunks.length = 0;
                abandon("no-record");
                return;
            }
            chunks.push(chunk);
        });
        owned.on("close", (code, sig) => {
            closed = true;
            if (settled)
                return;
            if (cleanupTimer !== undefined) {
                // The helper was abandoned and its `close` confirms it is really gone.
                finish();
                return;
            }
            const closedAt = now();
            if (!Number.isFinite(closedAt) || closedAt >= deadlineAt) {
                result = refused("deadline");
            }
            else if (spawned && !stdoutFailed && owned.stdout!.readableEnded) {
                result = classifyWindowsClaudeHookDaemonWitnessExit({ stdout: Buffer.concat(chunks), code, signal: sig, nonce });
            }
            chunks.length = 0;
            finish();
        });
        if (signal !== undefined) {
            cancelListener = () => abandon("cancelled");
            if (signal.aborted) {
                abandon("cancelled");
                return;
            }
            try {
                signal.addEventListener("abort", cancelListener, { once: true });
            }
            catch {
                abandon("unavailable");
                return;
            }
        }
        // Handlers are installed before the post-spawn clock read: a failed read or
        // an elapsed deadline abandons the exact owned helper without the frame.
        const armedAt = now();
        if (!Number.isFinite(armedAt) || armedAt >= deadlineAt) {
            abandon("deadline");
            return;
        }
        deadlineTimer = setTimeout(() => abandon("deadline"), deadlineAt - armedAt);
        try {
            owned.stdin.end(launch.startupFrame);
        }
        catch {
            /* the bootstrap refuses a missing frame */
        }
    });
}
