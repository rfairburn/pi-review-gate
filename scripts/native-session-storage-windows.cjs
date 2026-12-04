"use strict";

/**
 * Verified Windows custody for creating Pi's missing session directory (#914).
 *
 * Pi 1.8 leaves its session directory uncreated until the first message, and
 * Review Gate's sibling sidecar needs it earlier. Validating a chain of names
 * with `lstat` and then calling `mkdir` is not safe on Windows: between the
 * last check and the create, another process can rename a validated ancestor
 * away and leave a junction in its place, so the create lands somewhere the
 * caller never validated. This module removes that window on Windows by making
 * the create happen only while custody over every checked ancestor is held.
 *
 * Guarantees, stated narrowly:
 *
 * - Only this helper touches the filesystem for `target`. The Node side never
 *   stats, opens, creates, or mutates the target or any ancestor, so there is
 *   no check-then-act gap in the caller: every observation and every create
 *   happens inside one process that keeps its handles open.
 * - Custody model. Before anything is created, the helper opens a handle to
 *   every directory from the volume root down to `target`'s parent, and keeps
 *   them open until `target` itself exists and is pinned the same way. Each
 *   handle is opened with `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT`
 *   (the name is never followed), `FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES`,
 *   `OPEN_EXISTING`, and a share mode of `FILE_SHARE_READ` only.
 * - Why `FILE_LIST_DIRECTORY`, and why only `FILE_SHARE_READ`. Windows accounts
 *   for share access in `IoCheckShareAccess`, which skips an existing open that
 *   asks for no data access at all: a `FILE_READ_ATTRIBUTES`-only or
 *   zero-access handle is invisible to the check and blocks nothing. Asking for
 *   the directory read right (`0x1`) makes the handle a counted reader, so any
 *   later open of the same object that requests `DELETE` (renaming or deleting
 *   the name) or a write right (setting reparse data, or replacing the object)
 *   is refused while custody is held. `FILE_SHARE_WRITE` and `FILE_SHARE_DELETE`
 *   are deliberately absent; a rename cannot be performed through a read-only
 *   handle to the parent either.
 * - Consequence: while custody is held, no other process can rename, delete, or
 *   replace a validated ancestor, or set reparse data on one, because each of
 *   those operations needs an open of the held directory itself for delete or
 *   write access. The final create therefore cannot be redirected into a
 *   directory this run never checked. A reparse point or a non-directory
 *   anywhere in the chain is refused instead of followed, before and after every
 *   create.
 * - The run is bound to one volume, not to a drive letter. `QueryDosDeviceW`
 *   must resolve the drive to a canonical local volume device
 *   (`\Device\HarddiskVolume<N>`); a substituted drive (`subst`), a mapped
 *   network share, or any other alias is refused before anything is opened. The
 *   walk and every create then address that device through
 *   `\\?\GLOBALROOT\Device\HarddiskVolume<N>\...`, so the DOS drive mapping is
 *   consulted once and never re-resolved. Every handle's volume serial number
 *   must equal the root's, and the drive mapping is read again immediately
 *   before the final create and must still name the same device. That stable
 *   device spelling is the only addressing the helper ever uses: the volume root
 *   is opened and never created, and if that path cannot be opened the run fails
 *   closed. There is no drive-letter fallback. The drive-letter spelling
 *   re-resolves a mutable namespace on every open and create, so a remap could
 *   redirect a create despite the held handles, and a volume serial read after a
 *   create cannot undo a write that landed in the wrong tree nor distinguish two
 *   directory trees on the same volume. The outcome record states the addressing
 *   used, and it can only report `device`.
 * - Cost, stated honestly: while custody is held, an open of one of those
 *   directories that asks for write or delete access fails with
 *   `ERROR_SHARING_VIOLATION`, so no other process can rename or delete a
 *   validated name or set reparse data on a validated directory. That is a short
 *   denial of exactly those operations, for as long as custody is held. If an
 *   open or a create anywhere in the chain fails transiently instead of being
 *   refused outright, the helper never treats that as fatal: it releases
 *   everything, sleeps, and re-validates the whole chain from the volume root,
 *   up to a bounded number of rounds. Every handle it owns is closed in a
 *   `finally`, and process exit closes anything left.
 * - Existing objects are never modified. Nothing is chmod'd, re-ACL'd,
 *   re-owned, renamed, truncated, or deleted here, ever; a name that is already
 *   occupied by a real directory is adopted as is. A failed run may leave
 *   already-created ancestors behind, and removes nothing.
 * - Bounded, fixed execution. One `powershell.exe` runs one fixed script through
 *   `-EncodedCommand`, with the target delivered only as escaped-ASCII JSON on
 *   stdin. No path, name, or other caller data is ever interpolated into the
 *   script text, so no target can act as script. The run is bounded by a
 *   timeout and an output cap, and no shell is involved. Each record the helper
 *   writes is one JSON object per line.
 * - The helper's location is anchored by the operating system before anything
 *   is launched, not chosen by the environment and not attested afterwards by
 *   the helper itself. The executable is
 *   `\\.\GLOBALROOT\SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe`:
 *   the object-manager `\SystemRoot` link the operating system maintains for its
 *   own system directory, reached through the Win32 device namespace so no
 *   drive mapping or search order is involved. The `\\?\` spelling of the same
 *   object works for filesystem access but CreateProcessW rejects it here.
 *   `SystemRoot`, `WINDIR`, `PATH`, and a
 *   planted copy therefore cannot select it, and nothing about the candidate is
 *   taken from its own output. The child environment is derived rather than
 *   inherited - the resolved `SystemRoot`, `System32` on `PATH`, the fixed
 *   `PSModulePath` beside the helper, and telemetry off - so caller-selected
 *   module, runtime, or search settings never reach it. The helper's report
 *   attests the operation's result only. What this cannot prove, and does not
 *   claim, is that the file is Microsoft-signed: that would need signature
 *   validation, which this module does not perform.
 * - Input is rejected before any filesystem access: only a local, canonical,
 *   drive-qualified absolute spelling is accepted. Rejected outright are UNC and
 *   device-namespace spellings (`\\server\share`, `\\?\`, `\\.\`), drive-relative
 *   and POSIX or non-drive paths, forward slashes, empty, `.` or `..` segments,
 *   repeated separators, trailing dots or spaces (which Win32 silently trims),
 *   reserved device names with or without an extension - including the
 *   superscript and subscript digit spellings Windows also maps to `COM` and
 *   `LPT`, and a stem padded with spaces before its extension, which ordinary
 *   Win32 device parsing trims to a device name while an extended-path create
 *   would make a literal directory - alternate data streams (any `:` beyond the
 *   drive colon), wildcards,
 *   control characters, over-long paths or components, and a bare volume root.
 *   A lone UTF-16 surrogate is rejected too, before anything is encoded: a JSON
 *   decoder turns it into U+FFFD, so the walk would create a different pathname
 *   than the one that was validated, while a valid surrogate pair is preserved.
 *   The helper anchors its own pattern with .NET's absolute end anchor, because
 *   `$` also matches before a trailing line feed and a trailing newline would
 *   otherwise reach the walk.
 *   The drive letter is upper-cased into one canonical spelling, the helper
 *   re-validates independently, and it addresses the volume through the extended
 *   `\\?\` namespace so no alias parsing happens on the way.
 * - Failure is one fixed message. No path, errno, native error, or PowerShell
 *   output leaves this module.
 * - Limits, stated plainly: custody opens each directory in the chain for
 *   listing, so the account needs read-attributes and list-directory on every
 *   component from the volume root down (the same components the previous
 *   implementation had to stat, and the ordinary ACL on a local volume grants
 *   it). Volumes whose device name is not `\Device\HarddiskVolume<N>` - a RAM
 *   disk, for example - are refused. Custody is a short denial of delete and
 *   Anchoring depends on `fs.realpathSync.native` resolving
 *   `\\?\GLOBALROOT\SystemRoot` to a drive-qualified local path for the child
 *   environment; where it does not, the run fails closed with the fixed failure
 *   and creates nothing. Custody is a short denial of delete and
 *   write opens of those directories to every other process, and a run that
 *   gives up can leave behind the ancestors it already created, which it never
 *   removes.
 *
 * Evidence: `tests/native-session-storage-windows.test.ts` proves the good
 * paths, a collision, refusal of an existing junction and of a non-directory,
 * that renaming or deleting a validated ancestor fails while production custody
 * is held (and that the create still lands in the real parent), that owned
 * handles settle once the helper exits, that concurrent creators converge on one
 * directory, that a substituted drive letter is refused, that the transport is
 * handed the OS-anchored executable and a derived environment even when
 * `SystemRoot` and `WINDIR` are overridden, and that unsafe spellings never reach
 * the helper. The native custody case must complete with stable volume
 * addressing. Those native cases run only on a real Windows host; they skip
 * elsewhere and prove nothing about NTFS, share-mode enforcement, or RPC storage
 * parity from another system. The validator and the helper's report framing are
 * checked on every host.
 */

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

/** The one failure this module reports: nothing about the cause is exposed. */
const FIXED_FAILURE = "the missing Pi session directory could not be prepared safely";

const HELPER_PROTOCOL = 1;
const HELPER_TIMEOUT_MS = 25000;
const HELPER_MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_TARGET_LENGTH = 2000;
// Every UTF-16 code unit of an accepted path can occupy six ASCII characters
// once escaped, and the JSON envelope around it is fixed, so this bound follows
// from the pathname limit instead of refusing a path the validator accepted.
const HELPER_MAX_REQUEST_CHARS = MAX_TARGET_LENGTH * 6 + JSON.stringify({ v: HELPER_PROTOCOL, path: "" }).length;
const MAX_COMPONENT_LENGTH = 255;
const CUSTODY_ROUNDS = 8;
const CUSTODY_RETRY_MS = 125;

/**
 * The custody open, in one place so the script and the tests agree:
 * `FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES`, `FILE_SHARE_READ` only,
 * `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT`, `OPEN_EXISTING`.
 */
const CUSTODY_DESIRED_ACCESS = 0x00000001 | 0x00000080;
const CUSTODY_SHARE_MODE = 0x00000001;
const CUSTODY_FLAGS_AND_ATTRIBUTES = 0x02000000 | 0x00200000;
const CUSTODY_OPEN_EXISTING = 3;
const NATIVE_DIRECTORY_ATTRIBUTE = 0x00000010;
const NATIVE_REPARSE_ATTRIBUTE = 0x00000400;

/**
 * Windows treats these digit spellings as `COM`/`LPT` device names in ordinary
 * Win32 spelling, so they are never acceptable as literal directory names. The
 * ASCII range is written out rather than as `\d`, because .NET's `\d` also
 * matches digits such as Arabic-Indic U+0661 while JavaScript's does not, and one
 * shared pattern has to decide the same way in both validators.
 */
const RESERVED_DIGITS = "0-9\\u00b9\\u00b2\\u00b3\\u2070-\\u2079\\u2080-\\u2089";
const RESERVED_COMPONENT_SOURCE = `^(?:con|prn|aux|nul|com[${RESERVED_DIGITS}]|lpt[${RESERVED_DIGITS}])(?: *\\.|$)`;
const RESERVED_COMPONENT = new RegExp(RESERVED_COMPONENT_SOURCE, "iu");

const hex = (value) => `0x${value.toString(16)}`;

/**
 * The one fixed helper script, written verbatim. It creates only missing
 * components of one validated chain on one canonical local volume, holds
 * custody over every checked directory from the volume root through the final
 * create, refuses every reparse point, never follows one, reports one JSON
 * object per line, and closes every handle it owns in a `finally`. The only
 * interpolations are the fixed numeric constants, the protocol version, and the
 * reserved-name pattern below.
 */
const WINDOWS_CUSTODY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$script:native = $null
$script:handles = @()
$script:volumeSerial = -1
$script:observedSerial = -1

function Release-Custody {
  foreach ($handle in $script:handles) {
    if ($null -ne $script:native) { [void]$script:native::CloseHandle($handle) }
  }
  $script:handles = @()
}

# Custody open of one containing directory, never following it:
# FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, FILE_SHARE_READ only (no
# FILE_SHARE_WRITE, no FILE_SHARE_DELETE), FILE_FLAG_BACKUP_SEMANTICS |
# FILE_FLAG_OPEN_REPARSE_POINT, OPEN_EXISTING. The directory read right is what
# makes this open count in the object's share-access accounting, so a later open
# of the same object that asks for DELETE (renaming or deleting the name) or for
# write access (setting reparse data, replacing the object) is refused with
# ERROR_SHARING_VIOLATION while this handle is held. A reparse point or a
# non-directory is refused; only a verified directory is kept, along with its
# volume serial number.
function Get-CustodyHandle([string]$nativePath) {
  $script:observedSerial = -1
  $handle = $script:native::CreateFileW($nativePath, ${hex(CUSTODY_DESIRED_ACCESS)}, ${hex(CUSTODY_SHARE_MODE)}, [IntPtr]::Zero, ${CUSTODY_OPEN_EXISTING}, ${hex(CUSTODY_FLAGS_AND_ATTRIBUTES)}, [IntPtr]::Zero)
  if ($handle -eq [IntPtr]::new(-1)) { return [IntPtr]::Zero }
  $kept = $false
  $information = [Runtime.InteropServices.Marshal]::AllocHGlobal(52)
  try {
    if ($script:native::GetFileInformationByHandle($handle, $information)) {
      $attributes = [Runtime.InteropServices.Marshal]::ReadInt32($information, 0)
      if (($attributes -band ${hex(NATIVE_REPARSE_ATTRIBUTE)}) -eq 0 -and ($attributes -band ${hex(NATIVE_DIRECTORY_ATTRIBUTE)}) -ne 0) {
        $script:observedSerial = [int64]([Runtime.InteropServices.Marshal]::ReadInt32($information, 28)) -band 4294967295L
        $script:handles = $script:handles + $handle
        $kept = $true
      }
    }
  } finally {
    [Runtime.InteropServices.Marshal]::FreeHGlobal($information)
    if (-not $kept) { [void]$script:native::CloseHandle($handle) }
  }
  if ($kept) { return $handle }
  return [IntPtr]::Zero
}

# 'held' also records the volume identity, and refuses any object that is not on
# the volume this walk is pinned to. 'absent' means the name is not openable as a
# verified directory; 'offvolume' is permanent.
function Complete-Custody([string]$nativePath) {
  $handle = Get-CustodyHandle $nativePath
  if ($handle -eq [IntPtr]::Zero) { return 'absent' }
  if ($script:volumeSerial -lt 0) { $script:volumeSerial = $script:observedSerial; return 'held' }
  if ($script:observedSerial -ne $script:volumeSerial) { return 'offvolume' }
  return 'held'
}

# The device a drive letter currently names, for example \Device\HarddiskVolume3,
# or an empty string when the mapping cannot be read.
function Get-DosDeviceTarget([string]$drive) {
  $buffer = New-Object System.Text.StringBuilder 1024
  $length = $script:native::QueryDosDeviceW($drive + ':', $buffer, [uint32]$buffer.Capacity)
  if ($length -eq 0) { return '' }
  return $buffer.ToString()
}

# 'held' or 'created' means this component is now a verified non-reparse
# directory this process holds, on the pinned volume. 'refused' is permanent: a
# junction, symlink, mount point, an ordinary file occupies the name, or the
# object is on another volume. 'retry' means nothing was created and the whole
# round is redone with fresh custody, because the name is still absent or an open
# was busy for a transient reason rather than refused.
function Resolve-Custody([string]$nativePath, [string]$plainPath) {
  $state = Complete-Custody $nativePath
  if ($state -eq 'held') { return 'held' }
  if ($state -eq 'offvolume') { return 'refused' }
  if ($script:native::CreateDirectoryW($nativePath, [IntPtr]::Zero)) {
    $state = Complete-Custody $nativePath
    if ($state -eq 'held') { return 'created' }
    if ($state -eq 'offvolume') { return 'refused' }
    return 'retry'
  }
  $observed = 'unknown'
  try {
    $attributes = [int64]([System.IO.File]::GetAttributes($plainPath))
    if ($attributes -lt 0) { $observed = 'absent' }
    elseif (($attributes -band ${hex(NATIVE_REPARSE_ATTRIBUTE)}) -ne 0) { $observed = 'reparse' }
    elseif (($attributes -band ${hex(NATIVE_DIRECTORY_ATTRIBUTE)}) -ne 0) { $observed = 'directory' }
    else { $observed = 'file' }
  } catch { $observed = 'unknown' }
  if ($observed -eq 'reparse' -or $observed -eq 'file') { return 'refused' }
  return 'retry'
}

try {
  $name = New-Object Reflection.AssemblyName 'PiReviewGateSessionDirectoryCustody'
  if ($PSVersionTable.PSEdition -eq 'Core') {
    $assembly = [Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly($name, [Reflection.Emit.AssemblyBuilderAccess]::Run)
  } else {
    $assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly($name, [Reflection.Emit.AssemblyBuilderAccess]::Run)
  }
  $module = $assembly.DefineDynamicModule('Native')
  $builder = $module.DefineType('PiReviewGateSessionDirectoryCustodyNative', [Reflection.TypeAttributes]'Public, Sealed, Abstract')
  $attributes = [Reflection.MethodAttributes]'Public, Static, PinvokeImpl'
  foreach ($definition in @(
    @('CloseHandle', [bool], [Type[]]@([IntPtr])),
    @('CreateDirectoryW', [bool], [Type[]]@([string], [IntPtr])),
    @('CreateFileW', [IntPtr], [Type[]]@([string], [uint32], [uint32], [IntPtr], [uint32], [uint32], [IntPtr])),
    @('GetFileInformationByHandle', [bool], [Type[]]@([IntPtr], [IntPtr])),
    @('QueryDosDeviceW', [uint32], [Type[]]@([string], [System.Text.StringBuilder], [uint32]))
  )) {
    $method = $builder.DefinePInvokeMethod($definition[0], 'kernel32.dll', $attributes, [Reflection.CallingConventions]::Standard, $definition[1], $definition[2], [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
    $method.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
  }
  $script:native = $builder.CreateType()

  try { [Console]::InputEncoding = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList $false } catch { }
  $raw = [Console]::In.ReadLine()
  if ($null -eq $raw -or $raw.Length -eq 0 -or $raw.Length -gt ${HELPER_MAX_REQUEST_CHARS}) { exit 2 }
  $request = $raw | ConvertFrom-Json
  if ($request.v -ne ${HELPER_PROTOCOL}) { exit 2 }
  $target = [string]$request.path
  if ($target.Length -lt 4 -or $target.Length -gt ${MAX_TARGET_LENGTH}) { exit 2 }
  # Local drive-qualified spelling only: no UNC, no \\?\ or \\.\ device
  # namespace, no alternate data stream, no wildcard, no control character, no
  # forward separator, and at least one component below the volume root.
  if ($target -cnotmatch '^[A-Za-z]:\\[^<>:"|?*/\x00-\x1f\x7f]+\z') { exit 2 }
  $drive = $target.Substring(0, 1).ToUpperInvariant()
  $components = @($target.Substring(3) -split '\\')
  if ($components.Count -lt 1) { exit 2 }
  foreach ($component in $components) {
    if ($component.Length -lt 1 -or $component.Length -gt ${MAX_COMPONENT_LENGTH}) { exit 2 }
    if ($component -eq '.' -or $component -eq '..') { exit 2 }
    if ($component -match '[. ]$') { exit 2 }
    if ($component -match '${RESERVED_COMPONENT_SOURCE}') { exit 2 }
  }
  $driveRoot = $drive + ':\'
  $driveInfo = New-Object System.IO.DriveInfo($drive)
  if ($driveInfo.DriveType -eq 'Network' -or $driveInfo.DriveType -eq 'NoRootDirectory') { exit 2 }
  # A canonical local volume only: a substituted drive, a mapped share, or any
  # other alias is refused rather than followed.
  $device = Get-DosDeviceTarget $drive
  if ($device -notmatch '^\\Device\\HarddiskVolume\d+$') { exit 2 }
  $target = $driveRoot + ($components -join '\')
  $volumePrefix = '\\?\GLOBALROOT' + $device + '\'

  $outcome = ''
  $status = 'retry'
  for ($round = 1; $round -le ${CUSTODY_ROUNDS}; $round = $round + 1) {
    Release-Custody
    $script:volumeSerial = -1
    $prefix = $volumePrefix
    # The volume root is opened, never created. If this stable device path
    # cannot be opened, the whole run fails closed: the drive letter is not a
    # second chance, because re-resolving it would let a remap redirect a create
    # despite the handles held below.
    $status = Complete-Custody $volumePrefix
    $last = $components.Count - 1
    if ($status -eq 'held' -or $status -eq 'created') {
      # The verified volume handle is held: only then walk the components, one
      # separator at a time, from the volume root down to the parent.
      for ($index = 0; $index -lt $last; $index = $index + 1) {
        $tail = ($components[0..$index] -join '\')
        $status = Resolve-Custody ($prefix + $tail) ($driveRoot + $tail)
        if ($status -ne 'held' -and $status -ne 'created') { break }
      }
    }
    if ($status -eq 'held' -or $status -eq 'created') {
      # The drive letter must still name the volume this custody is pinned to.
      if ((Get-DosDeviceTarget $drive) -ne $device) { $status = 'refused' }
    }
    if ($status -eq 'held' -or $status -eq 'created') {
      # Custody over every checked ancestor is held now, and the only remaining
      # step is the final create. Production input closes stdin at once, so this
      # returns immediately; a test transport may keep the window open and act
      # while custody is live.
      [Console]::Out.WriteLine('{"v":${HELPER_PROTOCOL},"stage":"custody"}')
      [Console]::Out.Flush()
      [void][Console]::In.ReadLine()
      $tail = ($components[0..$last] -join '\')
      $status = Resolve-Custody ($prefix + $tail) ($driveRoot + $tail)
      if ($status -eq 'held') { $outcome = 'existing' }
      if ($status -eq 'created') { $outcome = 'created' }
    }
    if ($outcome -ne '' -or $status -eq 'refused') { break }
    Release-Custody
    if ($round -lt ${CUSTODY_ROUNDS}) { Start-Sleep -Milliseconds ${CUSTODY_RETRY_MS} }
  }
  if ($outcome -ne '') {
    # The report attests this operation's result only; identity is never taken
    # from it. Addressing is the stable volume device, always, because there is
    # no drive-letter path in this helper to report instead.
    $volume = 'device'
    $record = '{"v":${HELPER_PROTOCOL},"outcome":"' + $outcome + '","volume":"' + $volume + '"}'
    [Console]::Out.WriteLine($record)
    exit 0
  }
  if ($status -eq 'refused') { exit 4 }
  exit 5
} catch {
  exit 3
} finally {
  Release-Custody
}
`;

const WINDOWS_CUSTODY_ENCODED = Buffer.from(WINDOWS_CUSTODY_SCRIPT, "utf16le").toString("base64");

/** Escape every non-ASCII code unit so the console codepage can never alter the path. */
function encodeRequest(request) {
  return JSON.stringify(request).replace(/[\u007f-\uffff]/g, (character) =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const WINDOWS_TARGET = /^[A-Za-z]:\\[^<>:"|?*\/\u0000-\u001f\u007f\uD800-\uDFFF]+$/u;

/**
 * The one accepted spelling: a local, canonical, drive-qualified absolute path
 * with at least one component below the volume root. Returns the canonical form
 * (upper-case drive letter, backslash separators, no trailing separator), or
 * null when the input is unsafe. Nothing is inspected on the filesystem.
 */
function canonicalWindowsTarget(target) {
  if (typeof target !== "string") return null;
  if (target.length === 0 || target.length > MAX_TARGET_LENGTH) return null;
  if (!WINDOWS_TARGET.test(target)) return null;
  const components = target.slice(3).split("\\");
  if (target[2] !== "\\" || components.length < 1) return null;
  for (const component of components) {
    if (component.length === 0 || component.length > MAX_COMPONENT_LENGTH) return null;
    if (component === "." || component === "..") return null;
    if (/[. ]$/u.test(component)) return null;
    if (RESERVED_COMPONENT.test(component)) return null;
  }
  return `${target[0].toUpperCase()}:\\${components.join("\\")}`;
}

/**
 * The object-manager link the operating system keeps for its own system
 * directory, reached through the extended namespace. It is not a drive-letter
 * path and no caller value selects it, so the helper can be located before
 * anything is launched.
 */
const SYSTEM_ROOT_OBJECT = "\\\\?\\GLOBALROOT\\SystemRoot";
const SYSTEM_ROOT_LAUNCH_OBJECT = "\\\\.\\GLOBALROOT\\SystemRoot";
const SYSTEM_POWERSHELL_DIRECTORY = ["System32", "WindowsPowerShell", "v1.0"];

/**
 * The system PowerShell, resolved from the operating system's own anchor before
 * any launch. Use its Win32 device spelling for process creation; do not
 * resolve the executable to a drive-qualified path, even if that would launch.
 * The environment is never consulted, so `SystemRoot`, `WINDIR`, `PATH`, or a
 * planted copy cannot move this. Null when the anchor does not resolve to a real
 * file.
 */
function resolveSystemPowerShell() {
  const candidate = path.win32.join(SYSTEM_ROOT_LAUNCH_OBJECT, ...SYSTEM_POWERSHELL_DIRECTORY, "powershell.exe");
  try {
    return fs.statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

function productionSpawn(file, args, options) {
  const child = spawnSync(file, args, {
    input: options.input,
    encoding: "utf8",
    timeout: options.timeoutMs,
    maxBuffer: options.maxBufferBytes,
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  return { status: child.status, stdout: typeof child.stdout === "string" ? child.stdout : "" };
}

/**
 * The helper's last record: one JSON object per line, the last one carrying the
 * outcome and the addressing that produced it. It attests the operation's
 * result, never the helper's identity. Stage markers and any noise are ignored;
 * a missing or malformed record is null.
 */
function parseHelperReport(stdout) {
  if (typeof stdout !== "string") return null;
  for (const line of stdout.split(/\r?\n/u).reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (parsed && parsed.v === HELPER_PROTOCOL && (parsed.outcome === "created" || parsed.outcome === "existing")) {
      return {
        outcome: parsed.outcome,
        volume: parsed.volume === "device" || parsed.volume === "drive" ? parsed.volume : null,
      };
    }
  }
  return null;
}

function storageFailure() {
  return new Error(FIXED_FAILURE);
}

/**
 * Create every missing component of `target` under verified Windows custody.
 *
 * Throws the fixed failure for an unsafe spelling, a substituted or aliased
 * drive, a reparse point or a non-directory anywhere in the chain, a helper
 * whose identity is not the operating system's own system PowerShell, a helper
 * that could not be run or did not report, or any other refusal. Existing
 * entries are never modified, and nothing this run did not create is ever
 * removed.
 *
 * @param {string} target canonical drive-qualified absolute directory path
 * @param {object} [probe] test seam only, in-process only: `spawn` (the
 *   transport). No environment variable or configuration value selects a seam,
 *   and production passes no probe.
 * @returns {void}
 */
function prepareWindowsNativeSessionDirectory(target, probe = {}) {
  if (process.platform !== "win32") throw storageFailure();
  const canonical = canonicalWindowsTarget(target);
  if (canonical === null) throw storageFailure();
  const executable = resolveSystemPowerShell();
  if (typeof executable !== "string" || executable.length === 0) throw storageFailure();
  const spawn = typeof probe.spawn === "function" ? probe.spawn : productionSpawn;
  let child = null;
  try {
    // The child environment is derived from the operating system's own anchor,
    // never inherited: caller-selected module, runtime, and search settings
    // cannot reach the helper.
    const systemRoot = fs.realpathSync.native(SYSTEM_ROOT_OBJECT);
    if (canonicalWindowsTarget(systemRoot) === null) throw storageFailure();
    const systemDirectory = path.win32.join(systemRoot, "System32");
    const helperDirectory = path.win32.join(SYSTEM_ROOT_OBJECT, ...SYSTEM_POWERSHELL_DIRECTORY);
    child = spawn(
      executable,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", WINDOWS_CUSTODY_ENCODED],
      {
        input: `${encodeRequest({ v: HELPER_PROTOCOL, path: canonical })}\n`,
        timeoutMs: HELPER_TIMEOUT_MS,
        maxBufferBytes: HELPER_MAX_OUTPUT_BYTES,
        // CreateProcessW rejects the device namespace as a current directory.
        // Use the OS-derived DOS directory for cwd only; the executable and
        // module paths still use the OS anchor, not a drive-based lookup.
        cwd: systemDirectory,
        env: {
          SystemRoot: systemRoot,
          WINDIR: systemRoot,
          PATH: systemDirectory,
          PSModulePath: path.win32.join(helperDirectory, "Modules"),
          POWERSHELL_TELEMETRY_OPTOUT: "1",
        },
      },
    );
  } catch {
    child = null;
  }
  if (!child || typeof child.stdout !== "string" || child.stdout.length > HELPER_MAX_OUTPUT_BYTES) throw storageFailure();
  if (child.status !== 0) throw storageFailure();
  if (parseHelperReport(child.stdout) === null) throw storageFailure();
}

module.exports = {
  prepareWindowsNativeSessionDirectory,
  windowsNativeSessionStorageInternals: {
    FIXED_FAILURE,
    HELPER_PROTOCOL,
    SYSTEM_ROOT_OBJECT,
    WINDOWS_CUSTODY_SCRIPT,
    WINDOWS_CUSTODY_ENCODED,
    canonicalWindowsTarget,
    encodeRequest,
    parseHelperReport,
    resolveSystemPowerShell,
    CUSTODY: Object.freeze({
      desiredAccess: CUSTODY_DESIRED_ACCESS,
      shareMode: CUSTODY_SHARE_MODE,
      flagsAndAttributes: CUSTODY_FLAGS_AND_ATTRIBUTES,
      openExisting: CUSTODY_OPEN_EXISTING,
      directoryAttribute: NATIVE_DIRECTORY_ATTRIBUTE,
      reparseAttribute: NATIVE_REPARSE_ATTRIBUTE,
    }),
  },
};
