/**
 * Fixture-local bounded Windows process observation (#876).
 *
 * The browser ownership fixtures must prove OS-level facts — which processes
 * this fixture owns, that they are the same processes it recorded, and that they
 * really disappeared — on every supported host. The POSIX fixtures read
 * `ps -axo pid=,ppid=`; Windows has no `ps`, and a missing `ps` is not evidence
 * about processes, so this module supplies the equivalent observation instead of
 * skipping the ownership proof.
 *
 * Discovery and verification are deliberately separate:
 *
 * - {@link observeWindowsProcessTree} discovers a live subtree from its roots.
 *   A discovered link is only owned when the creator is itself an accepted
 *   member and was created no later than its child, so a stale or recycled
 *   creator PID cannot admit an unrelated process to a cleanup set.
 * - {@link observeWindowsProcesses} verifies recorded PIDs directly. It never
 *   asks whether a PID is still reachable from a root, because an intermediate
 *   process that exits first takes its whole subtree out of any reachability
 *   walk while those children are still running.
 * - {@link terminateWindowsProcesses} ends recorded processes through the same
 *   handle whose creation identity matched, so no PID can be reused between the
 *   identity check and the signal.
 *
 * Each call is one bounded `powershell.exe` query child. Its data source is the
 * same in-memory kernel32 table the production Windows lineage module uses (a
 * `CreateToolhelp32Snapshot` walk plus `GetProcessTimes` on handles opened
 * before the walk), so identity is PID + parent link + creation ticks rather
 * than a process-name scan, and no target is ever discovered by name. Command
 * lines are added only on request, from one `Win32_Process` lookup filtered to
 * the processes this query already owns.
 *
 * Fail closed, and never as absence: an unavailable host root, a failed spawn, a
 * timeout, a nonzero exit, an oversized response, or a malformed row all settle
 * as `{ observed: false, reason }`. Only a well-formed row set is an
 * observation, and only absence from a *successful* observation means a process
 * is gone. The caller keeps its own deadline and decides what to assert; the
 * query child is still settled after a deadline, so a late result is discarded
 * without leaving a process behind.
 */
import { spawn } from "node:child_process";
import { isAbsolute, join } from "node:path";
import {
  MAX_WINDOWS_PROCESS_ID,
  windowsLineageQueryEnvironment,
} from "../../src/execution/windows-process-lineage";

/** Rows one query may return before the fixture's own bound refuses the result. */
export const WINDOWS_PROCESS_TREE_MAX_RECORDS = 256;
/** One query child, one deadline. Signalling it is never treated as settlement. */
export const WINDOWS_PROCESS_TREE_QUERY_TIMEOUT_MS = 10_000;
/** Per-stream bound: command lines are long, an unbounded read is never accepted. */
export const WINDOWS_PROCESS_TREE_MAX_OUTPUT_BYTES = 512 * 1024;
/** Descendant links one discovery walk may follow before it refuses to continue. */
const MAX_CLOSURE_STEPS = 4_096;
/** Win32 `ERROR_NO_MORE_FILES`: the only accepted reason the walk may stop. */
const ERROR_NO_MORE_FILES = 18;
const TH32CS_SNAPPROCESS = 0x2;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/** `PROCESS_TERMINATE` plus `PROCESS_QUERY_LIMITED_INFORMATION`. */
const PROCESS_TERMINATE_AND_QUERY = 0x1001;
/** The row marker that makes a shifted or foreign line a parse failure. */
const ROW_MARKER = "PRG876-ROW";
/** The per-target receipt marker of one identity-checked termination attempt. */
const KILL_MARKER = "PRG876-KILL";
/** The only field separator; a command line is whatever follows the fourth one. */
const FIELD_SEPARATOR = ",";
/** Latest representable creation time, as 19 decimal ticks. */
const MAX_DATE_TIME_TICKS = "3155378975999999999";

export const WINDOWS_PROCESS_TREE_FAILURE_REASONS = [
  "not-win32",
  "host-root-unavailable",
  "identity-invalid",
  "query-spawn-failed",
  "query-timeout",
  "query-nonzero-exit",
  "query-output-cap",
  "query-output-invalid",
] as const;

export type WindowsProcessTreeFailureReason = (typeof WINDOWS_PROCESS_TREE_FAILURE_REASONS)[number];

export interface WindowsProcessRecord {
  pid: number;
  parentPid: number;
  /** 100-nanosecond creation ticks: the identity that survives a recycled PID. */
  creationTicks: string;
  /** Empty unless the query asked for command lines. */
  command: string;
}

export type WindowsProcessTreeObservation =
  | { observed: true; records: WindowsProcessRecord[] }
  | { observed: false; reason: WindowsProcessTreeFailureReason };

/** What one identity-checked termination attempt did to one recorded process. */
export const WINDOWS_PROCESS_TERMINATION_OUTCOMES = [
  "terminated",
  "absent",
  "identity-mismatch",
  "identity-unavailable",
  "open-failed",
  "terminate-failed",
] as const;

export type WindowsProcessTerminationOutcome = (typeof WINDOWS_PROCESS_TERMINATION_OUTCOMES)[number];

export type WindowsProcessTerminationObservation =
  | { observed: true; outcomes: Array<{ pid: number; outcome: WindowsProcessTerminationOutcome }> }
  | { observed: false; reason: WindowsProcessTreeFailureReason };

/** A process this fixture recorded, with the identity it recorded for it. */
export interface WindowsProcessIdentityTarget {
  pid: number;
  creationTicks: string;
}

interface WindowsProcessQuery {
  mode: "expand" | "verify" | "terminate";
  /** Decimal PID literals the script receives as its only input. */
  pids: readonly number[];
  /** `pid,ticks` pairs for termination; never reachable from any walk. */
  targets: readonly WindowsProcessIdentityTarget[];
  commandLines: boolean;
  timeoutMs: number;
}

function isPositiveProcessId(value: number | undefined): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value > 0
    && value <= MAX_WINDOWS_PROCESS_ID;
}

function isCreationTicks(value: string | undefined): value is string {
  return typeof value === "string" && /^\d{1,19}$/.test(value) && value <= MAX_DATE_TIME_TICKS;
}

/**
 * The bounded script: validated decimal literals in, one marker-prefixed
 * `PRG876-ROW,pid,parent,ticks,command` or `PRG876-KILL,pid,outcome` line out.
 * Every value it receives is a literal this module built from a validated
 * integer, so the script carries no caller text at all, and every row carries
 * the marker so a shifted or foreign line is refused rather than misread.
 *
 * Discovery opens a handle for every candidate BEFORE the confirming snapshot
 * and reads creation time through that handle, exactly as the production lineage
 * proof does, so a record's identity and its parent link come from one coherent
 * observation. Acceptance then requires a chain of accepted, no-later-created
 * creators back to a seed.
 */
function buildWindowsProcessQueryScript(query: WindowsProcessQuery): string {
  const pids = query.pids.map(pid => String(pid)).join(", ");
  const targets = query.targets
    .flatMap(target => [String(target.pid), target.creationTicks])
    .join(", ");
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    // Any terminating error fails closed with a nonzero exit and no rows.
    "trap { exit 1 }",
    "if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit 1 }",
    "if ($PSVersionTable.PSVersion.Major -ne 5) { exit 1 }",
    // The PROCESSENTRY32W layout for this host's pointer size; any other refuses.
    "$PiEntryBytes = 0",
    "if ([IntPtr]::Size -eq 8) { $PiEntryBytes = 568; $PiParentOffset = 32 }",
    "if ([IntPtr]::Size -eq 4) { $PiEntryBytes = 556; $PiParentOffset = 24 }",
    "if ($PiEntryBytes -eq 0) { exit 1 }",
    "$PiPidOffset = 8",
    "try {",
    "  $PiAssembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgProcessTree'), [Reflection.Emit.AssemblyBuilderAccess]::Run)",
    "  $PiModule = $PiAssembly.DefineDynamicModule('PrgProcessTree')",
    "  $PiBuilder = $PiModule.DefineType('PrgProcessTreeK', [Reflection.TypeAttributes]'Public,Abstract,Sealed')",
    "  $PiImport = [Runtime.InteropServices.DllImportAttribute]",
    "  $PiImportCtor = $PiImport.GetConstructor([Type[]]@([string]))",
    "  $PiImportFields = [Reflection.FieldInfo[]]@($PiImport.GetField('SetLastError'), $PiImport.GetField('EntryPoint'))",
    "  foreach ($PiSignature in @(",
    "    @('CreateToolhelp32Snapshot', [IntPtr], [Type[]]@([uint32], [uint32])),",
    "    @('Process32FirstW', [bool], [Type[]]@([IntPtr], [byte[]])),",
    "    @('Process32NextW', [bool], [Type[]]@([IntPtr], [byte[]])),",
    "    @('OpenProcess', [IntPtr], [Type[]]@([uint32], [bool], [uint32])),",
    "    @('GetProcessTimes', [bool], [Type[]]@([IntPtr], [long[]], [long[]], [long[]], [long[]])),",
    "    @('TerminateProcess', [bool], [Type[]]@([IntPtr], [uint32])),",
    "    @('CloseHandle', [bool], [Type[]]@([IntPtr]))",
    "  )) {",
    "    $PiMethod = $PiBuilder.DefineMethod($PiSignature[0], [Reflection.MethodAttributes]'Public,Static,PinvokeImpl', $PiSignature[1], $PiSignature[2])",
    "    $PiMethod.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($PiImportCtor, [object[]]@('kernel32.dll'), $PiImportFields, [object[]]@($true, $PiSignature[0])))",
    "  }",
    "  $PiNative = $PiBuilder.CreateType()",
    "} catch { exit 1 }",
    // One fresh toolhelp snapshot: every live PID and its creator PID. Only a
    // complete enumeration is usable, so any stop other than
    // ERROR_NO_MORE_FILES is a terminating error, never a shorter tree.
    "function Get-PiEdges {",
    "  $PiSnapshot = $PiNative::CreateToolhelp32Snapshot(" + TH32CS_SNAPPROCESS + ", 0)",
    "  if ($PiSnapshot -eq [IntPtr]::Zero -or $PiSnapshot -eq [IntPtr](-1)) { throw 'snapshot-unavailable' }",
    "  $PiRows = [System.Collections.ArrayList]::new()",
    "  try {",
    "    $PiEntry = [byte[]]::new($PiEntryBytes)",
    "    [BitConverter]::GetBytes([uint32]$PiEntryBytes).CopyTo($PiEntry, 0)",
    "    if (-not $PiNative::Process32FirstW($PiSnapshot, $PiEntry)) { throw 'snapshot-unavailable' }",
    "    while ($true) {",
    "      [void]$PiRows.Add([pscustomobject]@{",
    "        Pid = [long][BitConverter]::ToUInt32($PiEntry, $PiPidOffset)",
    "        Parent = [long][BitConverter]::ToUInt32($PiEntry, $PiParentOffset) })",
    "      if (-not $PiNative::Process32NextW($PiSnapshot, $PiEntry)) {",
    "        if ([Runtime.InteropServices.Marshal]::GetLastWin32Error() -ne " + ERROR_NO_MORE_FILES + ") { throw 'snapshot-incomplete' }",
    "        break",
    "      }",
    "    }",
    "  } finally {",
    "    [void]$PiNative::CloseHandle($PiSnapshot)",
    "  }",
    "  return ,$PiRows",
    "}",
    // Creation ticks through an already-open handle, or -1: never a guess.
    "function Get-PiCreationTicks([IntPtr]$PiHandle) {",
    "  if ($PiHandle -eq [IntPtr]::Zero) { return -1 }",
    "  $PiCreated = [long[]]::new(1)",
    "  $PiExited = [long[]]::new(1)",
    "  $PiKernel = [long[]]::new(1)",
    "  $PiUser = [long[]]::new(1)",
    "  if (-not $PiNative::GetProcessTimes($PiHandle, $PiCreated, $PiExited, $PiKernel, $PiUser)) { return -1 }",
    "  if ($PiCreated[0] -le 0) { return -1 }",
    "  return $PiCreated[0]",
    "}",
    "$PiSeeds = [long[]]@(" + pids + ")",
    "$PiTargets = [long[]]@(" + targets + ")",
    "$PiMode = '" + query.mode + "'",
    "$PiWantCommand = " + (query.commandLines ? "$true" : "$false"),
    // Termination never walks or trusts a snapshot: it opens the recorded PID,
    // compares creation time on that same handle, and only then signals it.
    "if ($PiMode -eq 'terminate') {",
    "  for ($PiStep = 0; ($PiStep + 1) -lt $PiTargets.Length; $PiStep += 2) {",
    "    $PiPid = $PiTargets[$PiStep]",
    "    $PiExpected = $PiTargets[($PiStep + 1)]",
    "    $PiHandle = $PiNative::OpenProcess(" + PROCESS_TERMINATE_AND_QUERY + ", $false, [uint32]$PiPid)",
    "    if ($PiHandle -eq [IntPtr]::Zero) {",
    "      [Console]::Out.WriteLine(('PRG876-KILL,{0},open-failed' -f $PiPid))",
    "      continue",
    "    }",
    "    try {",
    "      $PiOutcome = 'terminated'",
    "      $PiFound = Get-PiCreationTicks $PiHandle",
    "      if ($PiFound -lt 0) { $PiOutcome = 'identity-unavailable' }",
    "      elseif ($PiFound -ne $PiExpected) { $PiOutcome = 'identity-mismatch' }",
    "      elseif (-not $PiNative::TerminateProcess($PiHandle, 1)) { $PiOutcome = 'terminate-failed' }",
    "      [Console]::Out.WriteLine(('PRG876-KILL,{0},{1}' -f $PiPid, $PiOutcome))",
    "    } finally {",
    "      [void]$PiNative::CloseHandle($PiHandle)",
    "    }",
    "  }",
    "  exit 0",
    "}",
    "$PiEdges = Get-PiEdges",
    "$PiChildren = @{}",
    "foreach ($PiEdge in $PiEdges) {",
    "  $PiKey = [string]$PiEdge.Parent",
    "  if (-not $PiChildren.ContainsKey($PiKey)) { $PiChildren[$PiKey] = [System.Collections.ArrayList]::new() }",
    "  [void]$PiChildren[$PiKey].Add($PiEdge.Pid)",
    "}",
    // Discovery walks from the seeds; verification takes the recorded PIDs as
    // given, because a process whose creator already exited is still running.
    "$PiOwned = @{}",
    "$PiOrder = [System.Collections.ArrayList]::new()",
    "foreach ($PiSeed in $PiSeeds) {",
    "  if (-not $PiOwned.ContainsKey([string]$PiSeed)) {",
    "    $PiOwned[[string]$PiSeed] = $true",
    "    [void]$PiOrder.Add([string]$PiSeed)",
    "  }",
    "}",
    "if ($PiMode -eq 'expand') {",
    "  $PiCursor = 0",
    "  $PiSteps = 0",
    "  while ($PiCursor -lt $PiOrder.Count) {",
    "    $PiSteps += 1",
    "    if ($PiSteps -gt " + MAX_CLOSURE_STEPS + ") { throw 'closure-bound' }",
    "    $PiCurrent = [long]$PiOrder[$PiCursor]",
    "    $PiCursor += 1",
    "    $PiKey = [string]$PiCurrent",
    "    if (-not $PiChildren.ContainsKey($PiKey)) { continue }",
    "    foreach ($PiChild in $PiChildren[$PiKey]) {",
    "      if ($PiChild -le 0 -or $PiChild -eq $PiCurrent) { continue }",
    "      if (-not $PiOwned.ContainsKey([string]$PiChild)) {",
    "        $PiOwned[[string]$PiChild] = $true",
    "        [void]$PiOrder.Add([string]$PiChild)",
    "      }",
    "    }",
    "  }",
    "}",
    "if ($PiOrder.Count -gt " + WINDOWS_PROCESS_TREE_MAX_RECORDS + ") { throw 'record-bound' }",
    "$PiIds = [long[]]@($PiOrder | ForEach-Object { [long]$_ })",
    "$PiHandles = @{}",
    "foreach ($PiId in $PiIds) {",
    "  $PiHandles[[string]$PiId] = $PiNative::OpenProcess(" + PROCESS_QUERY_LIMITED_INFORMATION + ", $false, [uint32]$PiId)",
    "}",
    "$PiRecords = @{}",
    "try {",
    "  $PiLive = Get-PiEdges",
    "  $PiLiveByPid = @{}",
    "  foreach ($PiEdge in $PiLive) {",
    "    $PiKey = [string]$PiEdge.Pid",
    "    if ($PiOwned.ContainsKey($PiKey)) { $PiLiveByPid[$PiKey] = $PiEdge }",
    "  }",
    "  foreach ($PiId in $PiIds) {",
    "    $PiKey = [string]$PiId",
    "    if (-not $PiLiveByPid.ContainsKey($PiKey)) { continue }",
    "    $PiTicks = Get-PiCreationTicks $PiHandles[$PiKey]",
    "    if ($PiTicks -lt 0) { throw 'creation-unavailable' }",
    "    $PiRecords[$PiKey] = [pscustomobject]@{",
    "      Pid = $PiId",
    "      Parent = [long]$PiLiveByPid[$PiKey].Parent",
    "      Ticks = $PiTicks }",
    "  }",
    "} finally {",
    "  foreach ($PiHandle in $PiHandles.Values) {",
    "    if ($PiHandle -ne [IntPtr]::Zero) { [void]$PiNative::CloseHandle($PiHandle) }",
    "  }",
    "}",
    // Ownership acceptance, in discovery order so every creator is judged
    // before its child: a record is owned only when its creator is an accepted
    // owned record that was created no later than it. A creator that exited
    // mid-query, or a creator created after its supposed child, never admits
    // this process to the caller's cleanup set.
    "$PiSeedsByKey = @{}",
    "foreach ($PiSeed in $PiSeeds) { $PiSeedsByKey[[string]$PiSeed] = $true }",
    "$PiAccepted = [System.Collections.ArrayList]::new()",
    "$PiAcceptedByKey = @{}",
    "foreach ($PiKey in $PiOrder) {",
    "  if (-not $PiRecords.ContainsKey($PiKey)) { continue }",
    "  if ($PiMode -ne 'expand' -or $PiSeedsByKey.ContainsKey($PiKey)) {",
    "    $PiAcceptedByKey[$PiKey] = $true",
    "    [void]$PiAccepted.Add($PiKey)",
    "    continue",
    "  }",
    "  $PiRecord = $PiRecords[$PiKey]",
    "  $PiParentKey = [string]$PiRecord.Parent",
    "  if (-not $PiAcceptedByKey.ContainsKey($PiParentKey)) { continue }",
    "  if (-not $PiRecords.ContainsKey($PiParentKey)) { continue }",
    "  if ([long]$PiRecords[$PiParentKey].Ticks -gt [long]$PiRecord.Ticks) { continue }",
    "  $PiAcceptedByKey[$PiKey] = $true",
    "  [void]$PiAccepted.Add($PiKey)",
    "}",
    "$PiCommands = @{}",
    "if ($PiWantCommand) {",
    "  foreach ($PiProcess in Get-CimInstance -ClassName Win32_Process -Property ProcessId, CommandLine) {",
    "    $PiKey = [string]$PiProcess.ProcessId",
    "    if ($PiAcceptedByKey.ContainsKey($PiKey)) {",
    "      $PiText = [string]$PiProcess.CommandLine",
    "      $PiCommands[$PiKey] = $PiText.Replace([string][char]13, ' ').Replace([string][char]10, ' ')",
    "    }",
    "  }",
    "}",
    // One row per owned live process. A process that exited between the two
    // snapshots simply has no row: that is an observation, not a failure.
    "foreach ($PiKey in $PiAccepted) {",
    "  $PiRecord = $PiRecords[$PiKey]",
    "  $PiCommand = ''",
    "  if ($PiCommands.ContainsKey($PiKey)) { $PiCommand = $PiCommands[$PiKey] }",
    "  [Console]::Out.WriteLine(('{0}" + FIELD_SEPARATOR + "{1}" + FIELD_SEPARATOR + "{2}" + FIELD_SEPARATOR + "{3}" + FIELD_SEPARATOR + "{4}' -f",
    "    '" + ROW_MARKER + "', $PiRecord.Pid, $PiRecord.Parent, $PiRecord.Ticks, $PiCommand))",
    "}",
    "exit 0",
  ].join("\n");
}

/** Run one bounded query child and classify its outcome without ever inferring absence. */
function runWindowsProcessQuery<T>(
  script: string,
  timeoutMs: number,
  parse: (output: string) => { ok: true; value: T } | { ok: false },
): Promise<T | { observed: false; reason: WindowsProcessTreeFailureReason }> {
  return new Promise(resolvePromise => {
    let settled = false;
    let timedOut = false;
    let spawnFailed = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const finish = (observation: T | { observed: false; reason: WindowsProcessTreeFailureReason }): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolvePromise(observation);
    };
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
      if (!systemRoot || !isAbsolute(systemRoot)) {
        finish({ observed: false, reason: "host-root-unavailable" });
        return;
      }
      child = spawn(join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: windowsLineageQueryEnvironment(process.env),
        });
    } catch {
      // A synchronous rejection means no query child ever started.
      finish({ observed: false, reason: "query-spawn-failed" });
      return;
    }
    if (!child) {
      finish({ observed: false, reason: "query-spawn-failed" });
      return;
    }
    const owned = child;
    timer = setTimeout(() => {
      timedOut = true;
      try {
        owned.kill();
      } catch {
        // A failed signal never changes the witnessed deadline; completion is
        // still this child's own `close` below, so a late result is discarded
        // only after the child this call started is settled.
      }
    }, timeoutMs);
    timer.unref?.();
    const count = (stream: "stdout" | "stderr") => (chunk: Buffer | string): void => {
      const bytes = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
      // Keep draining both streams so the child can actually exit, and count
      // every byte: the bound is per stream because that is how the child's own
      // output limit applies.
      if (stream === "stdout") {
        stdout.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
        stdoutBytes += bytes;
      } else {
        stderr.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
        stderrBytes += bytes;
      }
    };
    child.stdout?.on("data", count("stdout"));
    child.stderr?.on("data", count("stderr"));
    child.on("error", () => {
      spawnFailed = true;
    });
    child.on("close", () => {
      if (timedOut) return finish({ observed: false, reason: "query-timeout" });
      if (spawnFailed) return finish({ observed: false, reason: "query-spawn-failed" });
      if (stdoutBytes > WINDOWS_PROCESS_TREE_MAX_OUTPUT_BYTES || stderrBytes > WINDOWS_PROCESS_TREE_MAX_OUTPUT_BYTES) {
        return finish({ observed: false, reason: "query-output-cap" });
      }
      if (owned.exitCode !== 0) return finish({ observed: false, reason: "query-nonzero-exit" });
      const parsed = parse(stdout.join(""));
      if (!parsed.ok) return finish({ observed: false, reason: "query-output-invalid" });
      finish(parsed.value);
    });
  });
}

function validPidList(pids: readonly number[], maximum: number): boolean {
  return pids.length > 0
    && pids.length <= maximum
    && pids.every(isPositiveProcessId)
    && new Set(pids).size === pids.length;
}

/**
 * Discover the live subtree of `roots`, with ownership validated by creation
 * order. Command lines are added only when asked for, for the owned processes
 * alone. This is discovery, not verification: never use it to decide whether a
 * previously recorded process is still running.
 */
export function observeWindowsProcessTree(query: {
  roots: readonly number[];
  commandLines?: boolean;
  timeoutMs?: number;
}): Promise<WindowsProcessTreeObservation> {
  const roots = [...new Set(query.roots)];
  if (process.platform !== "win32") return Promise.resolve({ observed: false, reason: "not-win32" });
  if (!validPidList(roots, 8)) return Promise.resolve({ observed: false, reason: "identity-invalid" });
  return runWindowsProcessQuery<WindowsProcessTreeObservation>(
    buildWindowsProcessQueryScript({
      mode: "expand",
      pids: roots,
      targets: [],
      commandLines: query.commandLines === true,
      timeoutMs: query.timeoutMs ?? WINDOWS_PROCESS_TREE_QUERY_TIMEOUT_MS,
    }),
    query.timeoutMs ?? WINDOWS_PROCESS_TREE_QUERY_TIMEOUT_MS,
    output => {
      const records = parseWindowsProcessRows(output);
      return records === undefined ? { ok: false } : { ok: true, value: { observed: true, records } satisfies WindowsProcessTreeObservation };
    },
  );
}

/**
 * Verify recorded PIDs directly: live presence plus creation identity, with no
 * reachability requirement, so a process whose intermediate creator exited
 * first is still reported while it runs.
 */
export function observeWindowsProcesses(query: {
  pids: readonly number[];
  timeoutMs?: number;
}): Promise<WindowsProcessTreeObservation> {
  const pids = [...new Set(query.pids)];
  if (process.platform !== "win32") return Promise.resolve({ observed: false, reason: "not-win32" });
  if (!validPidList(pids, WINDOWS_PROCESS_TREE_MAX_RECORDS)) {
    return Promise.resolve({ observed: false, reason: "identity-invalid" });
  }
  return runWindowsProcessQuery<WindowsProcessTreeObservation>(
    buildWindowsProcessQueryScript({
      mode: "verify",
      pids,
      targets: [],
      commandLines: false,
      timeoutMs: query.timeoutMs ?? WINDOWS_PROCESS_TREE_QUERY_TIMEOUT_MS,
    }),
    query.timeoutMs ?? WINDOWS_PROCESS_TREE_QUERY_TIMEOUT_MS,
    output => {
      const records = parseWindowsProcessRows(output);
      return records === undefined ? { ok: false } : { ok: true, value: { observed: true, records } satisfies WindowsProcessTreeObservation };
    },
  );
}

/**
 * End recorded processes through the handle whose creation identity matched.
 * A PID that cannot be opened, or whose creation ticks differ, is reported and
 * never signalled.
 */
export function terminateWindowsProcesses(query: {
  targets: readonly WindowsProcessIdentityTarget[];
  timeoutMs?: number;
}): Promise<WindowsProcessTerminationObservation> {
  const invalid = query.targets.some(target => !isPositiveProcessId(target.pid) || !isCreationTicks(target.creationTicks));
  const targets = query.targets;
  if (process.platform !== "win32") return Promise.resolve({ observed: false, reason: "not-win32" });
  if (invalid || targets.length === 0 || targets.length > WINDOWS_PROCESS_TREE_MAX_RECORDS
    || new Set(targets.map(target => target.pid)).size !== targets.length) {
    return Promise.resolve({ observed: false, reason: "identity-invalid" });
  }
  return runWindowsProcessQuery<WindowsProcessTerminationObservation>(
    buildWindowsProcessQueryScript({
      mode: "terminate",
      pids: targets.map(target => target.pid),
      targets,
      commandLines: false,
      timeoutMs: query.timeoutMs ?? WINDOWS_PROCESS_TREE_QUERY_TIMEOUT_MS,
    }),
    query.timeoutMs ?? WINDOWS_PROCESS_TREE_QUERY_TIMEOUT_MS,
    output => {
      const outcomes = parseWindowsProcessTerminationRows(output);
      return outcomes === undefined ? { ok: false } : { ok: true, value: { observed: true, outcomes } satisfies WindowsProcessTerminationObservation };
    },
  );
}

function splitRows(output: string): string[] | undefined {
  const text = output.replace(/\r\n/g, "\n").trim();
  if (text === "") return [];
  return text.split("\n");
}

/** Validate discovery or verification rows; any bad row refuses the whole result. */
export function parseWindowsProcessRows(output: string): WindowsProcessRecord[] | undefined {
  const lines = splitRows(output);
  if (lines === undefined) return undefined;
  const records: WindowsProcessRecord[] = [];
  for (const line of lines) {
    const fields = line.split(FIELD_SEPARATOR);
    if (fields[0] !== ROW_MARKER || fields.length < 5) return undefined;
    const pid = Number(fields[1]);
    const parentPid = Number(fields[2]);
    const ticks = fields[3] ?? "";
    if (!isPositiveProcessId(pid) || !isCreationTicks(ticks)) return undefined;
    if (!Number.isSafeInteger(parentPid) || parentPid < 0 || parentPid > MAX_WINDOWS_PROCESS_ID) return undefined;
    if (records.some(record => record.pid === pid)) return undefined;
    records.push({ pid, parentPid, creationTicks: ticks, command: fields.slice(4).join(FIELD_SEPARATOR) });
    if (records.length > WINDOWS_PROCESS_TREE_MAX_RECORDS) return undefined;
  }
  return records;
}

/** Validate the one receipt line per termination target. */
export function parseWindowsProcessTerminationRows(
  output: string,
): Array<{ pid: number; outcome: WindowsProcessTerminationOutcome }> | undefined {
  const lines = splitRows(output);
  if (lines === undefined) return undefined;
  const outcomes: Array<{ pid: number; outcome: WindowsProcessTerminationOutcome }> = [];
  for (const line of lines) {
    const fields = line.split(FIELD_SEPARATOR);
    if (fields.length !== 3 || fields[0] !== KILL_MARKER) return undefined;
    const pid = Number(fields[1]);
    const outcome = fields[2] as WindowsProcessTerminationOutcome;
    if (!isPositiveProcessId(pid) || !WINDOWS_PROCESS_TERMINATION_OUTCOMES.includes(outcome)) return undefined;
    if (outcomes.some(entry => entry.pid === pid)) return undefined;
    outcomes.push({ pid, outcome });
    if (outcomes.length > WINDOWS_PROCESS_TREE_MAX_RECORDS) return undefined;
  }
  return outcomes;
}

/** Printable, bounded form of one observation, for a fixture's own assertion. */
export function describeWindowsProcessTreeObservation(
  observation: WindowsProcessTreeObservation | WindowsProcessTerminationObservation,
): string {
  if (observation.observed) {
    const size = "records" in observation ? observation.records.length : observation.outcomes.length;
    return `observed=true count=${size}`;
  }
  return `observed=false reason=${observation.reason}`;
}
