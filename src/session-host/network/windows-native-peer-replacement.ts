/**
 * One-shot native replacement of an existing Windows peer document (issue #833).
 *
 * Both protected Network stores publish a replaced document by renaming a
 * fully written, protected, receipt-fenced temporary over the committed
 * destination. On Windows, `renameSync` maps `ERROR_ACCESS_DENIED` to EPERM
 * whenever another process still holds the destination open — observed on
 * Windows System just after the store's rename — which fails a legitimate
 * publication even though nothing on disk is unsafe.
 *
 * The one supported Windows answer is the `FileRenameInfoEx` operation,
 * issued as `NtSetInformationFile` with `FileRenameInformationEx` (NT class
 * 65, the native form of Win32 class 22) because the Win32 wrapper does not
 * support a target relative to a directory handle, and flags 3
 * (`FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS`):
 * one atomic replace that succeeds even while an ordinary reader holds the
 * old destination, so that reader keeps reading the old bytes through its
 * already-open handle while every new open sees the new document. The fixed
 * trusted system interpreter opens the staged file and the existing
 * destination through one bound directory handle, re-proves the directory,
 * source, and destination identities against the caller's receipts
 * immediately before the replace — the rename buffer is assembled against
 * the bound directory before those final checks, and the verified
 * destination handle is held open through the one native call and closed
 * with a checked status immediately after it — names the destination leaf
 * relative to that handle, issues the replace exactly once, and then
 * re-opens the destination through the same handle to prove it is now the
 * staged object.
 *
 * Fail closed everywhere: a fixed system executable, a constant script sent
 * only as an encoded command, structured identity data on stdin only (never
 * shell interpolation, path data through no argv, and never file contents),
 * bounded request and stdout, one fixed wall clock, no retries, and no
 * fallback. The return is `true` only for a helper-verified replacement;
 * every other outcome — an unresolvable interpreter, timeout, reparse point,
 * identity or link mismatch, native refusal, malformed request or output —
 * is `false`. The caller still owns the post-publication receipt/ACL proof
 * and the poison decision, exactly as it does around `renameSync`.
 */
import { dirname, isAbsolute, win32 } from "node:path";

import type { WindowsPrivateArtifactIdentity } from "./peer-state-permission-policy";
import {
	encodeWindowsHelperRequest,
	productionWindowsAclExecutor,
	resolveTrustedSystemPowerShell,
	type WindowsAclExecutor,
} from "./peer-state-windows-permissions";

/** Fixed helper protocol version carried in the request. */
const REPLACEMENT_PROTOCOL = 1;
/** Fixed wall-clock bound for one helper child. */
const REPLACEMENT_TIMEOUT_MS = 15_000;
/** Fixed bound on helper stdout; anything larger is a refusal. */
const REPLACEMENT_MAX_OUTPUT_BYTES = 64 * 1024;
/** Fixed bound on the request path and the request body. */
const REPLACEMENT_MAX_PATH_LENGTH = 2_000;
const REPLACEMENT_MAX_INPUT_LENGTH = 8_192;
/** A conservative leaf-name bound shared with the helper's own regex. */
const REPLACEMENT_LEAF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/**
 * The one fixed helper script. Its text is a constant sent only as an
 * encoded command; the request travels on stdin as pure-ASCII JSON and the
 * script performs no creation, no retry, and no fallback. Exit 0 is emitted
 * only after the destination has been re-proven as the staged object, and no
 * output is ever written. Exit classes are bounded diagnostics for logs-free
 * operators only: the caller decides from its own post-state receipts.
 */
export const WINDOWS_NATIVE_PEER_REPLACEMENT_SCRIPT = `
$ErrorActionPreference='Stop'
$dirHandle=[IntPtr]::Zero
$sourceHandle=[IntPtr]::Zero
$probeHandle=[IntPtr]::Zero
$verifyHandle=[IntPtr]::Zero
$native=$null
$memory=[Collections.Generic.List[IntPtr]]::new()
$attempted=$false
try {
  try { [Console]::InputEncoding=[Text.UTF8Encoding]::new($false) } catch { }
  $raw=[Console]::In.ReadToEnd()
  if($raw.Length -eq 0 -or $raw.Length -gt 8192){exit 2}
  $r=$raw|ConvertFrom-Json
  $p=[string]$r.path
  if($r.v -ne ${REPLACEMENT_PROTOCOL} -or $r.op -cne 'replace-file' -or $p -notmatch '^[A-Za-z]:[\\\\/]'){exit 2}
  if($r.dir.dev -notmatch '^[1-9][0-9]{0,19}$' -or $r.dir.ino -notmatch '^[1-9][0-9]{0,19}$'){exit 2}
  foreach($side in @('source','destination')){
    $o=$r.$side
    if($o.name -isnot [string] -or $o.name -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\\z'){exit 2}
    if($o.dev -notmatch '^[1-9][0-9]{0,19}$' -or $o.ino -notmatch '^[1-9][0-9]{0,19}$'){exit 2}
    if($side -ceq 'source' -and $o.size -notmatch '^[1-9][0-9]{0,19}$'){exit 2}
  }
  $name=[Reflection.AssemblyName]::new('PrgNativePeerReplace')
  if($PSVersionTable.PSEdition -eq 'Core'){$asm=[Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly($name,[Reflection.Emit.AssemblyBuilderAccess]::Run)}else{$asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly($name,[Reflection.Emit.AssemblyBuilderAccess]::Run)}
  $t=$asm.DefineDynamicModule('Native').DefineType('PrgNativePeerReplaceNative',[Reflection.TypeAttributes]'Public, Sealed, Abstract')
  $a=[Reflection.MethodAttributes]'Public, Static, PinvokeImpl'; $ref=[IntPtr].MakeByRefType()
  foreach($d in @(
    @('kernel32.dll','GetFileInformationByHandle',[bool],[Type[]]@([IntPtr],[byte[]])),
    @('kernel32.dll','GetFileInformationByHandleEx',[bool],[Type[]]@([IntPtr],[uint32],[byte[]],[uint32])),
    @('kernel32.dll','CloseHandle',[bool],[Type[]]@([IntPtr])),
    @('ntdll.dll','NtCreateFile',[int],[Type[]]@($ref,[uint32],[IntPtr],[IntPtr],[IntPtr],[uint32],[uint32],[uint32],[uint32],[IntPtr],[uint32])),
    @('ntdll.dll','NtSetInformationFile',[int],[Type[]]@([IntPtr],[IntPtr],[IntPtr],[uint32],[uint32]))
  )){
    $m=$t.DefinePInvokeMethod($d[1],$d[0],$a,[Reflection.CallingConventions]::Standard,$d[2],$d[3],[Runtime.InteropServices.CallingConvention]::Winapi,[Runtime.InteropServices.CharSet]::Unicode)
    $m.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
  }
  $native=$t.CreateType(); $z=[IntPtr]::Zero; $bad=[IntPtr]::new(-1); $width=[IntPtr]::Size
  function Zero-Buffer([int]$size){
    $ptr=[Runtime.InteropServices.Marshal]::AllocHGlobal($size);$memory.Add($ptr)
    [Runtime.InteropServices.Marshal]::Copy([byte[]]::new($size),0,$ptr,$size);return $ptr
  }
  function Open-Bound([IntPtr]$root,[string]$name,[bool]$directory,[uint32]$rights,[uint32]$share){
    $text=[Runtime.InteropServices.Marshal]::StringToHGlobalUni($name);$memory.Add($text)
    $unicode=Zero-Buffer (2*$width)
    [Runtime.InteropServices.Marshal]::WriteInt16($unicode,0,2*$name.Length)
    [Runtime.InteropServices.Marshal]::WriteInt16($unicode,2,(2*$name.Length)+2)
    [Runtime.InteropServices.Marshal]::WriteIntPtr($unicode,$width,$text)
    $attrs=Zero-Buffer (6*$width)
    [Runtime.InteropServices.Marshal]::WriteInt32($attrs,0,6*$width)
    [Runtime.InteropServices.Marshal]::WriteIntPtr($attrs,$width,$root)
    [Runtime.InteropServices.Marshal]::WriteIntPtr($attrs,2*$width,$unicode)
    [Runtime.InteropServices.Marshal]::WriteInt32($attrs,3*$width,0x40)
    $ios=Zero-Buffer (2*$width)
    # FILE_DIRECTORY_FILE or FILE_NON_DIRECTORY_FILE, synchronous IO, and no
    # reparse traversal of the leaf. Disposition OPEN: this helper never
    # creates, truncates, or writes; a missing object is an open failure.
    $opts=if($directory){0x200021}else{0x200060}
    $created=$z
    if($native::NtCreateFile([ref]$created,$rights,$attrs,$ios,$z,0,$share,1,$opts,$z,0) -ne 0){exit 6}
    return $created
  }
  function Read-Object([IntPtr]$h,[bool]$directory){
    if($h -eq $z -or $h -eq $bad){exit 6}
    $info=[byte[]]::new(52)
    if(-not $native::GetFileInformationByHandle($h,$info)){exit 3}
    $flags=[BitConverter]::ToUInt32($info,0)
    if(($flags -band 0x400) -ne 0 -or (($flags -band 0x10) -ne 0) -ne $directory){exit 5}
    $id=[string](([uint64][BitConverter]::ToUInt32($info,44) -shl 32) -bor [uint64][BitConverter]::ToUInt32($info,48))
    $volume=[string][BitConverter]::ToUInt32($info,28)
    $fileIdInfo=[byte[]]::new(24); $wideVolume=''
    if($native::GetFileInformationByHandleEx($h,18,$fileIdInfo,24)){$wideVolume=[string][BitConverter]::ToUInt64($fileIdInfo,0)}
    return @{ino=$id;volume=$volume;wideVolume=$wideVolume;info=$info}
  }
  function Matches-Object($facts,$expected){
    return $facts.ino -ceq [string]$expected.ino -and ($facts.volume -ceq [string]$expected.dev -or $facts.wideVolume -ceq [string]$expected.dev)
  }
  function Get-Size($facts){
    return ([int64][BitConverter]::ToUInt32($facts.info,32) * 4294967296L)+[int64][BitConverter]::ToUInt32($facts.info,36)
  }
  # Re-prove the bound directory, the staged source, and the existing
  # destination immediately before the replace, all through handles bound to
  # this one directory object. Source share excludes FILE_SHARE_DELETE so no
  # concurrent remover can claim a delete handle over the staged object.
  $dirHandle=Open-Bound $z ('\\??\\'+$p.Replace('/','\\')) $true 0x1200A0 3
  if(-not (Matches-Object (Read-Object $dirHandle $true) $r.dir)){exit 5}
  # FileRenameInformationEx (NT class 65, Win32 class 22): ULONG Flags at 0, the bound
  # directory's RootDirectory HANDLE at pointer width, ULONG FileNameLength
  # at 2*width, then the UTF-16 destination leaf relative to that bound
  # handle. Flags is 3 (REPLACE_IF_EXISTS plus POSIX_SEMANTICS). The buffer
  # is assembled now, against the just-verified bound directory and from
  # already-validated request fields, so nothing between the final identity
  # checks and the native call needs to happen. The replace is issued
  # exactly once: no retry and no weaker fallback.
  $nameBytes=[Text.Encoding]::Unicode.GetBytes([string]$r.destination.name)
  $nameOffset=2*$width+4
  $length=$nameOffset+$nameBytes.Length
  $rename=Zero-Buffer $length; $ios=Zero-Buffer (2*$width)
  [Runtime.InteropServices.Marshal]::WriteInt32($rename,0,3)
  [Runtime.InteropServices.Marshal]::WriteIntPtr($rename,$width,$dirHandle)
  [Runtime.InteropServices.Marshal]::WriteInt32($rename,2*$width,$nameBytes.Length)
  [Runtime.InteropServices.Marshal]::Copy($nameBytes,0,[IntPtr]::Add($rename,$nameOffset),$nameBytes.Length)
  $sourceHandle=Open-Bound $dirHandle ([string]$r.source.name) $false 0x130180 3
  $sourceFacts=Read-Object $sourceHandle $false
  if(-not (Matches-Object $sourceFacts $r.source) -or [BitConverter]::ToUInt32($sourceFacts.info,40) -ne 1 -or (Get-Size $sourceFacts) -ne [int64]$r.source.size){exit 5}
  $probeHandle=Open-Bound $dirHandle ([string]$r.destination.name) $false 0x120080 7
  $destinationFacts=Read-Object $probeHandle $false
  if(-not (Matches-Object $destinationFacts $r.destination) -or [BitConverter]::ToUInt32($destinationFacts.info,40) -ne 1){exit 5}
  # The verified destination handle (share 7) stays open through exactly this
  # one native replace, which narrows the verify-to-commit gap. It does not
  # lock the destination name: the kernel still resolves the leaf relative to
  # the bound directory. It is closed with a checked status immediately after
  # a successful call, and by the finally on every failure path.
  $attempted=$true
  if($native::NtSetInformationFile($sourceHandle,$ios,$rename,$length,65) -ne 0){exit 6}
  if(-not $native::CloseHandle($probeHandle)){exit 6}; $probeHandle=$z
  if(-not $native::CloseHandle($sourceHandle)){exit 6}; $sourceHandle=$z
  # Post-replace proof: the destination name now resolves, through the same
  # bound directory, to the staged object's exact identity, size, and link
  # count. Anything else is uncertainty, never a silent success.
  $verifyHandle=Open-Bound $dirHandle ([string]$r.destination.name) $false 0x120080 7
  $verifyFacts=Read-Object $verifyHandle $false
  if(-not (Matches-Object $verifyFacts $r.source) -or [BitConverter]::ToUInt32($verifyFacts.info,40) -ne 1 -or (Get-Size $verifyFacts) -ne [int64]$r.source.size){exit 7}
  if(-not $native::CloseHandle($verifyHandle)){exit 6}; $verifyHandle=$z
  exit 0
} catch {
  if($attempted){exit 7}else{exit 3}
} finally {
  if($null -ne $native){
    if($probeHandle -ne [IntPtr]::Zero){[void]$native::CloseHandle($probeHandle)}
    if($verifyHandle -ne [IntPtr]::Zero){[void]$native::CloseHandle($verifyHandle)}
    if($sourceHandle -ne [IntPtr]::Zero -and $sourceHandle -ne [IntPtr]::new(-1)){[void]$native::CloseHandle($sourceHandle)}
    if($dirHandle -ne [IntPtr]::Zero -and $dirHandle -ne [IntPtr]::new(-1)){[void]$native::CloseHandle($dirHandle)}
  }
  foreach($ptr in $memory){[Runtime.InteropServices.Marshal]::FreeHGlobal($ptr)}
}
`;

/** Base64 UTF-16LE form of the fixed script; computed once, with no IO. */
const REPLACEMENT_ENCODED_COMMAND = Buffer.from(WINDOWS_NATIVE_PEER_REPLACEMENT_SCRIPT, "utf16le").toString("base64");

/** The fixed argv: the interpreter never sees path or identity data. */
const REPLACEMENT_ARGS: readonly string[] = Object.freeze([
	"-NoLogo",
	"-NoProfile",
	"-NonInteractive",
	"-ExecutionPolicy",
	"Bypass",
	"-EncodedCommand",
	REPLACEMENT_ENCODED_COMMAND,
]);

/** One replace request: everything travels as structured stdin JSON only. */
export interface WindowsNativeFileReplacement {
	/** The bound private directory holding both objects. */
	readonly directory: string;
	/** The receipt this call just fenced for that directory. */
	readonly directoryIdentity: WindowsPrivateArtifactIdentity;
	/** Leaf name of the fully written, protected, receipt-fenced temporary. */
	readonly sourceName: string;
	/** The receipt of that temporary (its fstat at exclusive creation). */
	readonly sourceIdentity: WindowsPrivateArtifactIdentity;
	/** Exact byte length of the staged body. */
	readonly sourceSizeBytes: number;
	/** Leaf name of the existing committed destination. */
	readonly destinationName: string;
	/** The receipt the caller still holds for that destination. */
	readonly destinationIdentity: WindowsPrivateArtifactIdentity;
}

export interface WindowsNativeReplacementProbe {
	/** Test seam: substitute the bounded helper child (production: `spawnSync`). */
	execute?: WindowsAclExecutor;
	/** Test seam: substitute trusted system-binary resolution (production: system root lookup). */
	resolveExecutable?: () => string | null;
}

/** A Windows absolute path, independent of the host running this code. */
function isWindowsAbsolutePath(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && win32.isAbsolute(value);
}

function identityFields(identity: WindowsPrivateArtifactIdentity): { dev: string; ino: string } | null {
	if (typeof identity?.dev !== "bigint" || identity.dev <= 0n
		|| typeof identity?.ino !== "bigint" || identity.ino <= 0n) {
		return null;
	}
	return { dev: String(identity.dev), ino: String(identity.ino) };
}

/**
 * Issue exactly one native replacement of an existing file and report only
 * whether the helper verified it. Nothing about a failure is propagated: no
 * path, exit class, native diagnostic, or retry. Callers must still run
 * their own post-publication receipt and protection proofs, and must treat
 * every `false` here as "unknown unless my own receipts prove otherwise".
 */
export function windowsNativeReplaceExistingFile(
	request: WindowsNativeFileReplacement,
	probe: WindowsNativeReplacementProbe = {},
): boolean {
	if (!isWindowsAbsolutePath(request.directory) || request.directory.length > REPLACEMENT_MAX_PATH_LENGTH) return false;
	if (typeof request.sourceName !== "string" || !REPLACEMENT_LEAF_PATTERN.test(request.sourceName)) return false;
	if (typeof request.destinationName !== "string" || !REPLACEMENT_LEAF_PATTERN.test(request.destinationName)) return false;
	if (!Number.isSafeInteger(request.sourceSizeBytes) || request.sourceSizeBytes <= 0) return false;
	const directory = identityFields(request.directoryIdentity);
	const source = identityFields(request.sourceIdentity);
	const destination = identityFields(request.destinationIdentity);
	if (directory === null || source === null || destination === null) return false;
	const executable = (probe.resolveExecutable ?? resolveTrustedSystemPowerShell)();
	if (typeof executable !== "string" || executable.length === 0 || !isAbsolute(executable)) return false;
	const input = encodeWindowsHelperRequest({
		v: REPLACEMENT_PROTOCOL,
		op: "replace-file",
		path: request.directory,
		dir: directory,
		source: { name: request.sourceName, dev: source.dev, ino: source.ino, size: String(request.sourceSizeBytes) },
		destination: { name: request.destinationName, dev: destination.dev, ino: destination.ino },
	});
	if (input === null || input.length > REPLACEMENT_MAX_INPUT_LENGTH) return false;
	try {
		const child = (probe.execute ?? productionWindowsAclExecutor)(executable, REPLACEMENT_ARGS, {
			input,
			timeoutMs: REPLACEMENT_TIMEOUT_MS,
			maxBufferBytes: REPLACEMENT_MAX_OUTPUT_BYTES,
			// A trusted working directory: the interpreter's own system folder,
			// never the caller's (possibly account-writable) cwd.
			cwd: dirname(executable),
			env: { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: "1" },
		});
		// Success is exactly a verified exit 0 with no output. A misbehaving
		// seam that throws or misreads is caught below as the same `false`.
		return child.status === 0 && child.stdout === "";
	} catch {
		return false;
	}
}
