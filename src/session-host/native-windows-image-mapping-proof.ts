/**
 * #911/#912 (Windows slice): INACTIVE query-only proof that one exact running
 * process instance was created from one exact pinned image file object.
 *
 * ## Why
 *
 * Reopening the pathname `QueryFullProcessImageNameW` reports and comparing
 * its metadata proves only that the file AT THAT PATH matches a pin; it does
 * not prove that file object backs the running image (a rename/replace, or a
 * replacement reproducing the metadata, cannot be excluded). This module asks
 * the kernel instead.
 *
 * ## Mechanism (kernel-attested, measured)
 *
 * `NtQueryInformationProcess(ProcessHandle, ProcessImageFileMapping = 44,
 * &FileHandle, sizeof(HANDLE), NULL)` is a query-only class whose buffer is a
 * pointer-sized INPUT holding a file handle; nothing is written back. The
 * kernel compares that file's section object pointers with the file the exact
 * process was created from. Public references: the phnt/NtDoc
 * `PROCESSINFOCLASS` listing (`ProcessImageFileMapping, // q: HANDLE (input)`,
 * index 44). Microsoft documents `NtQueryInformationProcess` classes as subject
 * to change, so nothing here assumes a class or status beyond what was
 * measured, and every other result refuses.
 *
 * Measured on Windows 11 10.0.26200 x64, Windows PowerShell 5.1, with an owned
 * synthetic child started from a copied System32 binary:
 *
 * | file handle passed                                        | NTSTATUS     |
 * | --------------------------------------------------------- | ------------ |
 * | the child's image file (FILE_EXECUTE or + READ_ATTRIBUTES) | `0x00000000` |
 * | a byte-identical separate copy                            | `0xC0000001` |
 * | the byte-identical System32 source of that copy           | `0xC0000001` |
 * | a byte-identical file placed at the image's original path |              |
 * |   after the running image was renamed away                | `0xC0000001` |
 * | the renamed original image                                | `0x00000000` |
 * | a hard-link alias of the image (same file, same stream)   | `0x00000000` |
 * | the image without FILE_EXECUTE                            | `0xC0000022` |
 * | any file, process opened QUERY_LIMITED only               | `0xC0000022` |
 * | a different process with the image file                   | `0xC0000001` |
 * | NULL / a process handle as the file / 4- or 16-byte buffer | `0xC0000008` / `0xC0000024` / `0xC0000004` |
 *
 * So the binding is file-object identity, not path or bytes. Only the exact
 * status `0` is proof; `0xC0000001` (STATUS_UNSUCCESSFUL) is the measured
 * "not this file" answer (`image-unbound`); every other status, including any
 * positive informational or warning value, is `image-query`.
 *
 * ## What the helper does
 *
 * Node spawns the caller-supplied, shape-validated System32 Windows PowerShell
 * 5.1 executable directly (no shell, hidden, attached, private pipes, the
 * caller's allowlisted environment) with a fixed `-EncodedCommand` bootstrap
 * that refuses anything but FullLanguage, reads exactly one framed source
 * from stdin, pins its length and SHA-256, and dot-sources it. The source
 * refuses unless it is a 64-bit PowerShell 5 on a 64-bit OS (the measured ABI:
 * an 8-byte handle buffer), defines a kernel32/ntdll P/Invoke table IN MEMORY
 * (Reflection.Emit), and then, inside its own budget:
 *
 * 1. Opens the pinned PID with exactly `PROCESS_QUERY_INFORMATION |
 *    SYNCHRONIZE` (no VM, thread, token, duplicate, terminate, or debug
 *    right), and requires `GetProcessId` to be that PID, `GetProcessTimes`
 *    creation to equal the pinned creation FILETIME, and the process to be
 *    unsignalled (still running).
 * 2. Refuses unless the drive root is a local volume (`GetDriveTypeW`:
 *    removable, fixed, or RAM disk), then opens every ancestor directory from
 *    the drive root down through `\\?\` with `FILE_FLAG_OPEN_REPARSE_POINT |
 *    FILE_FLAG_BACKUP_SEMANTICS` and READ-only sharing (no write or delete
 *    sharing), and holds it: each must be a non-reparse directory on the
 *    root's volume whose normalized final path is exactly that ancestor, so
 *    no redirected component is ever crossed before the leaf open. Then it
 *    opens the pinned image through `\\?\` with `FILE_EXECUTE | SYNCHRONIZE |
 *    FILE_READ_ATTRIBUTES`, `FILE_FLAG_OPEN_REPARSE_POINT`, and READ-only
 *    sharing (no writer, rename, or delete while held), and requires a disk
 *    file that is not a directory, device, or reparse point, on the root's
 *    volume, whose normalized
 *    final path is exactly the requested path, and whose volume serial, file
 *    index, size, creation, last-write, and change times equal the pin.
 * 3. Asks class 44 with that held file handle.
 * 4. Rechecks the process (same creation, still running) and the held file's
 *    fingerprint, closes every handle it owns (checking each close), and only
 *    then writes ONE closed record.
 *
 * Node accepts `image-bound` only for the exact nonce-bound PROVED record
 * echoing the pinned PID and creation, exit code 0, stdout at EOF, nothing
 * else on stdout, and a `close` observed strictly before the absolute
 * deadline captured before the spawn. A refused record must carry its exact
 * closed stage and exit code. Anything else refuses. On the deadline the exact
 * owned child is killed; ending the helper releases every handle it held.
 *
 * ## Not done
 *
 * No process memory read, no token or privilege change, no debugging, no
 * signal, no wait on the target beyond a zero-timeout state check, no pipe,
 * no network, no credential, no byte written to any file or process. The
 * result carries no handle and grants nothing: it is evidence for a caller
 * that still owns every other admission check.
 *
 * What is proved is FILE identity, not path stability: the held handles deny
 * write, rename, and delete of the image and of its ancestors while held. Once
 * the helper releases its handles, the caller must not infer that the path
 * still names the image. A hard-link alias of the image is the same file and
 * proves (measured). While the helper holds its READ-only-sharing handles
 * (milliseconds), another process's write, rename, or delete open of the image
 * or of an ancestor fails with a sharing violation; nothing is written.
 *
 * The helper's own budget equals the Node deadline and starts later, so in
 * practice Node's kill decides a timeout; the helper budget only bounds a run
 * whose Node side has already gone.
 *
 * ## Shared binding source
 *
 * The pin grammar and the binding fragments (helpers, platform guard,
 * interop table, and the hold-and-query sequence of steps 1-3) live in the
 * audited shared component `native-windows-image-binding-source.ts`; this
 * helper is composed from them plus its own fixed preamble and query-only
 * tail, byte-for-byte the source it had before the split.
 *
 * ## Inert
 *
 * No product path imports this module; nothing here is wired into main, the
 * inventory, or any runtime.
 *
 * ## Trust boundary (accepted, stated)
 *
 * The same-user boundary only, as for the other helpers.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";
import {
  WINDOWS_IMAGE_BINDING_CLASS,
  WINDOWS_IMAGE_BINDING_PIN_FIELDS,
  WINDOWS_IMAGE_BINDING_PS_HELPERS,
  WINDOWS_IMAGE_BINDING_PS_HOLD,
  WINDOWS_IMAGE_BINDING_PS_INTEROP_EPILOGUE,
  WINDOWS_IMAGE_BINDING_PS_INTEROP_PROLOGUE,
  WINDOWS_IMAGE_BINDING_PS_PLATFORM,
  parseWindowsImageBindingPin,
  renderWindowsImageBindingTemplate,
  windowsImageBindingHoldValues,
  type WindowsImageBindingPin,
} from "./native-windows-image-binding-source";

/* --------------------------------------------------------------- constants */

/** Exit-code base of the helper's reserved range ("PRI\0"). */
export const WINDOWS_IMAGE_MAPPING_PROOF_FAIL_BASE = 0x5052_4900;
/** Exit code paired with a REFUSED record. */
export const WINDOWS_IMAGE_MAPPING_PROOF_REFUSED_EXIT = WINDOWS_IMAGE_MAPPING_PROOF_FAIL_BASE + 1;
/** Bootstrap refusals (no source ran): BASE + 50..59. */
export const WINDOWS_IMAGE_MAPPING_PROOF_BOOT_FAIL_MIN = WINDOWS_IMAGE_MAPPING_PROOF_FAIL_BASE + 50;
/** The measured `PROCESSINFOCLASS` value. */
export const WINDOWS_IMAGE_MAPPING_PROOF_CLASS = WINDOWS_IMAGE_BINDING_CLASS;
/** Default hard deadline for one helper run (PowerShell cold start included). */
export const WINDOWS_IMAGE_MAPPING_PROOF_TIMEOUT_MS = 15_000;
/** After a kill, how long Node waits for the exact child to exit before giving up. */
export const WINDOWS_IMAGE_MAPPING_PROOF_CLEANUP_MS = 2_000;
/** Startup frame magic, followed by 8 decimal digits and `\n`. */
export const WINDOWS_IMAGE_MAPPING_PROOF_BOOT_MAGIC = "PRG-WIM1 ";
/** Largest accepted helper stdout (one short record). */
export const WINDOWS_IMAGE_MAPPING_PROOF_MAX_STDOUT_BYTES = 256;

const BOOT_LENGTH_DIGITS = 8;
const BOOT_HEADER_BYTES = WINDOWS_IMAGE_MAPPING_PROOF_BOOT_MAGIC.length + BOOT_LENGTH_DIGITS + 1;
const MAX_SOURCE_BYTES = 32 * 1024;
const STARTUP_FRAME_MS = 10_000;
const MAX_COMMAND_LINE = 8_192;
const NONCE_PATTERN = /^[0-9a-f]{32}$/u;

/**
 * How Node spawns the helper: private anonymous pipes, hidden, NOT detached,
 * never through a shell.
 */
export const WINDOWS_IMAGE_MAPPING_PROOF_SPAWN_OPTIONS = Object.freeze({
  stdio: Object.freeze(["pipe", "pipe", "pipe"] as const),
  windowsHide: true as const,
  detached: false as const,
  shell: false as const,
});

/* ------------------------------------------------------------------- types */

/**
 * The pinned identity the caller already holds: the exact process instance
 * (PID plus kernel creation FILETIME) and the trusted image with its
 * libuv-shaped fingerprint (Node `fs.stat(..., { bigint: true })` on Windows:
 * `dev` is the 32-bit volume serial, `ino` the 64-bit file index, `mtimeNs` /
 * `ctimeNs` the last-write / change FILETIMEs in Unix nanoseconds) and its
 * creation FILETIME. Every field is a canonical decimal string.
 */
export type WindowsImageMappingPin = WindowsImageBindingPin;

/** The only accepted pin keys (the shared binding grammar). */
export const WINDOWS_IMAGE_MAPPING_PIN_FIELDS = WINDOWS_IMAGE_BINDING_PIN_FIELDS;

/** Refusal stages the helper itself can report. */
export const WINDOWS_IMAGE_MAPPING_PROOF_HELPER_REFUSALS = Object.freeze([
  "ps-version",
  "bitness",
  "interop-define",
  "process-open",
  "process-id",
  "process-created",
  "process-exited",
  "image-ancestor",
  "image-open",
  "image-kind",
  "image-name",
  "image-fingerprint",
  "image-unbound",
  "image-query",
  "changed",
  "release",
  "deadline",
  "unexpected",
] as const);

/** Every refusal, helper or Node side. Closed; never a value from the pin. */
export const WINDOWS_IMAGE_MAPPING_PROOF_REFUSALS = Object.freeze([
  ...WINDOWS_IMAGE_MAPPING_PROOF_HELPER_REFUSALS,
  "invalid-pin",
  "unavailable",
  "no-record",
] as const);

export type WindowsImageMappingProofRefusal = (typeof WINDOWS_IMAGE_MAPPING_PROOF_REFUSALS)[number];

/**
 * The complete outcome. `image-bound` carries only the validated pin it
 * attests; there is no handle, no transport, and no authority in it.
 */
export type WindowsImageMappingProof =
  | { readonly outcome: "image-bound"; readonly pin: WindowsImageMappingPin }
  | { readonly outcome: "refused"; readonly refusal: WindowsImageMappingProofRefusal };

/* ------------------------------------------------------------- pin parsing */

/**
 * Validate one pin completely, with no coercion and no default: exactly the
 * nine own enumerable string data properties, each in its exact grammar. The
 * returned pin is the frozen validated snapshot; `null` refuses. The grammar
 * lives in the shared binding component.
 */
export function parseWindowsImageMappingPin(value: unknown): WindowsImageMappingPin | null {
  return parseWindowsImageBindingPin(value)?.pin ?? null;
}

/* ------------------------------------------------------------------ scripts */

/**
 * Fixed command-line bootstrap. Placeholders are decimal integers and the
 * source SHA-256. No byte is ever written to stdout here.
 */
export const WINDOWS_IMAGE_MAPPING_PROOF_BOOTSTRAP_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
if($ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage'){exit __LANG_EXIT__}
function ImBootFail([int]$code){exit (__FAIL_BASE__+$code)}
$ImBlock=$null
try{
$BootEnc=[Text.UTF8Encoding]::new($false)
$BootIn=[IO.StreamReader]::new([Console]::OpenStandardInput(),$BootEnc,$false,4096)
$BootClock=[Diagnostics.Stopwatch]::StartNew()
$BootHead=[char[]]::new(__HEAD_LEN__);$BootTask=$BootIn.ReadBlockAsync($BootHead,0,__HEAD_LEN__)
if(-not $BootTask.Wait(__FRAME_MS__)){ImBootFail 51}
if($BootTask.Result -ne __HEAD_LEN__){ImBootFail 52}
$BootM=[regex]::Match([string]::new($BootHead),'^PRG-WIM1 ([0-9]{8})\n$')
if(-not $BootM.Success){ImBootFail 53}
$BootLen=[int]$BootM.Groups[1].Value
if($BootLen -gt __MAX_SRC__){ImBootFail 54}
if($BootLen -ne __SRC_LEN__){ImBootFail 55}
$BootLeft=[int](__FRAME_MS__-$BootClock.ElapsedMilliseconds)
if($BootLeft -le 0){ImBootFail 51}
$BootSrc=[char[]]::new($BootLen);$BootTask=$BootIn.ReadBlockAsync($BootSrc,0,$BootLen)
if(-not $BootTask.Wait($BootLeft)){ImBootFail 51}
if($BootTask.Result -ne $BootLen){ImBootFail 56}
$BootText=[string]::new($BootSrc)
$BootSha=[Security.Cryptography.SHA256]::Create()
if((-join($BootSha.ComputeHash($BootEnc.GetBytes($BootText))|%{$_.ToString('x2')})) -cne '__SRC_SHA__'){ImBootFail 57}
try{$ImBlock=[ScriptBlock]::Create($BootText)}catch{ImBootFail 58}
}catch{ImBootFail 59}
if($null -eq $ImBlock){ImBootFail 59}
$BootText=$null;$BootSrc=$null
. $ImBlock
`;

/**
 * The helper body; travels only as the startup frame. The path is base64
 * UTF-16LE; every expectation is a decimal string compared ordinally.
 * PowerShell 5.1 syntax only; stdout carries only the one record written by
 * `ImEmit`, after every owned handle closed.
 */
export const WINDOWS_IMAGE_MAPPING_PROOF_SOURCE_TEMPLATE = `\n${[
  String.raw`
$ErrorActionPreference='Stop'
$Nonce='__NONCE__';$FailBase=__FAIL_BASE__;$Z=[IntPtr]::Zero;$K=$null;$N=$null;$Trapped=$false
$Owned=[Collections.Generic.List[IntPtr]]::new()
$Clock=[Diagnostics.Stopwatch]::StartNew();$Budget=__BUDGET_MS__
$ImOut=[Console]::OpenStandardOutput()
function ImEmit([string]$line,[int]$code){$b=[Text.Encoding]::ASCII.GetBytes('PRG-WIM1 '+$Nonce+' '+$line+[char]10);try{$ImOut.Write($b,0,$b.Length);$ImOut.Flush()}catch{};exit $code}
function ImRelease{$ok=$true;foreach($h in @($Owned.ToArray())){try{if(-not $K::CloseHandle($h)){$ok=$false}}catch{$ok=$false}};$Owned.Clear();$ok}
function ImRefuse([string]$stage){[void](ImRelease);ImEmit ('REFUSED '+$stage) ($FailBase+1)}
trap{if($Trapped){ImEmit 'REFUSED unexpected' ($FailBase+1)};$script:Trapped=$true;ImRefuse 'unexpected'}
function ImDeadline{if($Clock.ElapsedMilliseconds -ge $Budget){ImRefuse 'deadline'}}
`.trim(),
  WINDOWS_IMAGE_BINDING_PS_HELPERS,
  WINDOWS_IMAGE_BINDING_PS_PLATFORM,
  "try{",
  WINDOWS_IMAGE_BINDING_PS_INTEROP_PROLOGUE,
  WINDOWS_IMAGE_BINDING_PS_INTEROP_EPILOGUE,
  "}catch{ImRefuse 'interop-define'}",
  WINDOWS_IMAGE_BINDING_PS_HOLD,
  String.raw`
if((ImCreated $Hp) -cne $ExpCreated -or -not (ImLive $Hp) -or -not (ImPinned (ImFile $Hf))){ImRefuse 'changed'}
if(-not (ImRelease)){ImEmit 'REFUSED release' ($FailBase+1)}
ImDeadline
ImEmit ('PROVED P='+$Pid0+' C='+$ExpCreated) 0
`.trim(),
].join("\n")}\n`;

/* -------------------------------------------------------------- rendering */

const render = renderWindowsImageBindingTemplate;

/** One validated helper launch: what Node spawns and the one startup frame it writes. */
export interface WindowsImageMappingProofLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly source: string;
  readonly sourceSha256: string;
  readonly startupFrame: Buffer;
  readonly commandLineLength: number;
}

export interface WindowsImageMappingProofLaunchInput {
  readonly powershellPath: string;
  readonly pin: unknown;
  readonly budgetMs: number;
  readonly nonce: string;
}

/**
 * Validate one pin independently and render the helper. Throws (rendering
 * nothing) for an inadmissible pin, budget, nonce, or PowerShell path.
 */
export function buildWindowsImageMappingProofLaunch(input: WindowsImageMappingProofLaunchInput): WindowsImageMappingProofLaunch {
  const powershellPath = validatePowerShellPath(input.powershellPath);
  const { budgetMs, nonce } = input;
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) throw new Error("nonce must be 32 lowercase hex");
  const parsed = parseWindowsImageBindingPin(input.pin);
  if (parsed === null) throw new Error("pin malformed");
  if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0 || budgetMs > 600_000) throw new Error("budget out of range");
  const source = render(WINDOWS_IMAGE_MAPPING_PROOF_SOURCE_TEMPLATE, {
    NONCE: nonce,
    FAIL_BASE: String(WINDOWS_IMAGE_MAPPING_PROOF_FAIL_BASE),
    BUDGET_MS: String(budgetMs),
    ...windowsImageBindingHoldValues(parsed.expect),
  });
  if (!/^[\t\n\r -~]+$/u.test(source) || source.length > MAX_SOURCE_BYTES) throw new Error("helper source malformed");
  const sourceSha256 = createHash("sha256").update(source, "ascii").digest("hex");
  const header = `${WINDOWS_IMAGE_MAPPING_PROOF_BOOT_MAGIC}${String(source.length).padStart(BOOT_LENGTH_DIGITS, "0")}\n`;
  if (header.length !== BOOT_HEADER_BYTES) throw new Error("startup header length");
  const startupFrame = Buffer.concat([Buffer.from(header, "ascii"), Buffer.from(source, "ascii")]);
  const bootstrap = render(WINDOWS_IMAGE_MAPPING_PROOF_BOOTSTRAP_TEMPLATE, {
    LANG_EXIT: String(WINDOWS_IMAGE_MAPPING_PROOF_BOOT_FAIL_MIN),
    FAIL_BASE: String(WINDOWS_IMAGE_MAPPING_PROOF_FAIL_BASE),
    HEAD_LEN: String(BOOT_HEADER_BYTES),
    FRAME_MS: String(STARTUP_FRAME_MS),
    MAX_SRC: String(MAX_SOURCE_BYTES),
    SRC_LEN: String(source.length),
    SRC_SHA: sourceSha256,
  });
  const encoded = Buffer.from(bootstrap, "utf16le").toString("base64");
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded];
  const commandLineLength = `"${powershellPath}" `.length + args.join(" ").length;
  if (commandLineLength > MAX_COMMAND_LINE) throw new Error("helper command line too long");
  return Object.freeze({ file: powershellPath, args: Object.freeze(args), source, sourceSha256, startupFrame, commandLineLength });
}

/* ------------------------------------------------------------ classification */

const RECORD = /^PRG-WIM1 ([0-9a-f]{32}) ([^\n]*)\n$/u;
const PROVED = /^PROVED P=([1-9][0-9]{0,9}) C=([1-9][0-9]{0,18})$/u;
const REFUSED = /^REFUSED ([a-z-]{1,32})$/u;

/** Facts Node observed about one finished helper process. */
export interface WindowsImageMappingProofExit {
  readonly stdout: Buffer;
  readonly code: number | null;
  readonly signal: string | null;
  readonly nonce: string;
  readonly pin: WindowsImageMappingPin;
}

function refused(refusal: WindowsImageMappingProofRefusal): WindowsImageMappingProof {
  return Object.freeze({ outcome: "refused" as const, refusal });
}

/**
 * Map one closed helper process into an outcome. `image-bound` only for the
 * exact nonce-bound PROVED record echoing the pin, with exit code 0; a helper
 * refusal only with its exact closed stage and refusal exit code; anything
 * else is `no-record`. Never throws.
 */
export function classifyWindowsImageMappingProofExit(exit: WindowsImageMappingProofExit): WindowsImageMappingProof {
  try {
    const { stdout, code, signal, nonce, pin } = exit;
    if (!Buffer.isBuffer(stdout) || signal !== null) return refused("no-record");
    if (stdout.some((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a))) return refused("no-record");
    const record = RECORD.exec(stdout.toString("ascii"));
    if (record === null || record[1] !== nonce) return refused("no-record");
    const body = record[2]!;
    const proved = PROVED.exec(body);
    if (proved !== null) {
      const validated = parseWindowsImageMappingPin(pin);
      if (code !== 0 || validated === null || proved[1] !== validated.pid || proved[2] !== validated.createdTicks) {
        return refused("no-record");
      }
      return Object.freeze({ outcome: "image-bound" as const, pin: validated });
    }
    const refusal = REFUSED.exec(body);
    if (refusal === null || code !== WINDOWS_IMAGE_MAPPING_PROOF_REFUSED_EXIT) return refused("no-record");
    const stage = (WINDOWS_IMAGE_MAPPING_PROOF_HELPER_REFUSALS as readonly string[]).find((name) => name === refusal[1]);
    return stage === undefined ? refused("no-record") : refused(stage as WindowsImageMappingProofRefusal);
  } catch {
    return refused("no-record");
  }
}

/* ------------------------------------------------------------------ prover */

/** Spawn seam: the one direct spawn of the trusted PowerShell executable. */
export type WindowsImageMappingProofSpawn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface WindowsImageMappingProverOptions {
  /** Trusted absolute System32 Windows PowerShell 5.1 path from the caller's resolver. */
  readonly powershellPath: string;
  /** The helper's exact allowlisted spawn environment (read per run). */
  readonly helperEnvironment: () => Readonly<Record<string, string>> | undefined;
  readonly spawn?: WindowsImageMappingProofSpawn;
  readonly nonce?: () => string;
  readonly timeoutMs?: number;
  readonly cleanupMs?: number;
  /** Monotonic clock in milliseconds (production: `performance.now`). */
  readonly now?: () => number;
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
export interface WindowsImageMappingProver {
  readonly prove: (pin: unknown) => Promise<WindowsImageMappingProof>;
}

const productionSpawn: WindowsImageMappingProofSpawn = (file, args, options) => nodeSpawn(file, [...args], options);

/**
 * Create the exact prover. Nothing is spawned until `prove`. Throws only for
 * an invalid PowerShell path or bounds.
 */
export function createWindowsImageMappingProver(options: WindowsImageMappingProverOptions): WindowsImageMappingProver {
  const powershellPath = validatePowerShellPath(options.powershellPath);
  const timeoutMs = options.timeoutMs ?? WINDOWS_IMAGE_MAPPING_PROOF_TIMEOUT_MS;
  const cleanupMs = options.cleanupMs ?? WINDOWS_IMAGE_MAPPING_PROOF_CLEANUP_MS;
  const readNow = options.now ?? (() => performance.now());
  // Every clock read is non-throwing: a failed read is NaN, which refuses.
  const now = (): number => {
    try {
      return readNow();
    } catch {
      return Number.NaN;
    }
  };
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000) throw new Error("timeoutMs out of range");
  if (!Number.isSafeInteger(cleanupMs) || cleanupMs <= 0 || cleanupMs > 60_000) throw new Error("cleanupMs out of range");
  const injectedSpawn = options.spawn;
  const spawnHelper = injectedSpawn ?? productionSpawn;
  const native = typeof injectedSpawn === "function"
    || (process.platform === "win32" && (options.platform ?? "win32") === "win32");
  const makeNonce = options.nonce ?? (() => randomBytes(16).toString("hex"));
  return Object.freeze({
    prove: (pin: unknown): Promise<WindowsImageMappingProof> => {
      try {
        return proveOnce(powershellPath, options.helperEnvironment, spawnHelper, native, makeNonce, now, timeoutMs, cleanupMs, pin);
      } catch {
        return Promise.resolve(refused("unavailable"));
      }
    },
  });
}

function proveOnce(
  powershellPath: string,
  helperEnvironment: () => Readonly<Record<string, string>> | undefined,
  spawnHelper: WindowsImageMappingProofSpawn,
  native: boolean,
  makeNonce: () => string,
  now: () => number,
  timeoutMs: number,
  cleanupMs: number,
  candidate: unknown,
): Promise<WindowsImageMappingProof> {
  const pin = parseWindowsImageMappingPin(candidate);
  if (pin === null) return Promise.resolve(refused("invalid-pin"));
  if (!native) return Promise.resolve(refused("unavailable"));
  let launch: WindowsImageMappingProofLaunch;
  let env: Readonly<Record<string, string>>;
  let nonce: string;
  let deadlineAt: number;
  try {
    nonce = makeNonce();
    launch = buildWindowsImageMappingProofLaunch({ powershellPath, pin, budgetMs: timeoutMs, nonce });
    const helperEnv = helperEnvironment();
    if (helperEnv === undefined || helperEnv === null || typeof helperEnv !== "object") return Promise.resolve(refused("unavailable"));
    env = helperEnv;
    // The absolute acceptance deadline, fixed before the spawn. The kill timer
    // only terminates; acceptance rechecks this clock when `close` runs.
    deadlineAt = now() + timeoutMs;
    if (!Number.isFinite(deadlineAt)) return Promise.resolve(refused("unavailable"));
  } catch {
    return Promise.resolve(refused("unavailable"));
  }

  return new Promise((resolve) => {
    let settled = false;
    let result: WindowsImageMappingProof = refused("no-record");
    let exited = false;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let cleanupTimer: NodeJS.Timeout | undefined;
    let child: ChildProcess;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
      resolve(result);
    };
    try {
      child = spawnHelper(launch.file, launch.args, {
        ...WINDOWS_IMAGE_MAPPING_PROOF_SPAWN_OPTIONS,
        stdio: [...WINDOWS_IMAGE_MAPPING_PROOF_SPAWN_OPTIONS.stdio],
        env: { ...env },
      });
    } catch {
      result = refused("unavailable");
      finish();
      return;
    }
    if (child === null || typeof child !== "object" || child.stdin == null || child.stdout == null || child.stderr == null) {
      try { child?.kill(); } catch { /* nothing more can be done */ }
      result = refused("unavailable");
      finish();
      return;
    }
    // The exact owned ChildProcess handle only; never a numeric PID.
    const abandon = (refusal: WindowsImageMappingProofRefusal): void => {
      result = refused(refusal);
      try { child.kill(); } catch { /* the exit wait below still bounds this */ }
      if (exited) {
        finish();
        return;
      }
      cleanupTimer ??= setTimeout(finish, cleanupMs);
    };
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutFailed = false;
    let spawned = false;
    child.on("spawn", () => { spawned = true; });
    child.on("error", () => {
      // Before `spawn`, no process exists; later errors leave `close`/deadline to decide.
      if (!spawned) {
        result = refused("unavailable");
        finish();
      }
    });
    child.on("exit", () => {
      exited = true;
      if (cleanupTimer !== undefined) finish();
    });
    child.stdin.on("error", () => { /* the helper's own record decides */ });
    child.stdout.on("error", () => { stdoutFailed = true; });
    child.stderr.on("error", () => { /* `close` decides */ });
    child.stderr.on("data", () => { /* drained and discarded */ });
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > WINDOWS_IMAGE_MAPPING_PROOF_MAX_STDOUT_BYTES) {
        chunks.length = 0;
        abandon("no-record");
        return;
      }
      chunks.push(chunk);
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      exited = true;
      if (settled) return;
      if (cleanupTimer !== undefined) {
        finish();
        return;
      }
      const closedAt = now();
      if (!Number.isFinite(closedAt) || closedAt >= deadlineAt) {
        result = refused("deadline");
      } else if (spawned && !stdoutFailed && child.stdout!.readableEnded) {
        result = classifyWindowsImageMappingProofExit({ stdout: Buffer.concat(chunks), code, signal, nonce, pin });
      }
      chunks.length = 0;
      finish();
    });
    // Handlers are installed before the post-spawn clock read: a failed read or
    // an elapsed deadline abandons the exact owned helper without the frame.
    const armedAt = now();
    if (!Number.isFinite(armedAt) || armedAt >= deadlineAt) {
      abandon("deadline");
      return;
    }
    deadlineTimer = setTimeout(() => abandon("deadline"), deadlineAt - armedAt);
    try {
      child.stdin.end(launch.startupFrame);
    } catch {
      /* the bootstrap refuses a missing frame */
    }
  });
}
