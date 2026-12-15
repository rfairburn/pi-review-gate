/**
 * Native Windows half of the peer-state protection policy (Refs #480).
 *
 * NTFS protection is proven from the actual security descriptor: owner SID, the
 * DACL's ACE SIDs, and the numeric `FileSystemRights` masks read through
 * `System.Security.AccessControl` (`FileSystemInfo.GetAccessControl`) by a
 * fixed, trusted system PowerShell. Mode bits, `fs.access`, canonicalized paths
 * and localized `icacls` text prove nothing here, so none of them are consulted.
 *
 * Failure is always the caller's fixed error: no raw native output, exit code,
 * path, SID, or interpreter diagnostic is ever propagated.
 *
 * Every helper round trip also has an awaited variant for callers that must
 * not block their event loop: the `executeAsync` probe seam, the production
 * `productionWindowsAclExecutorAsync` (`child_process.spawn`, never a shell),
 * and the optional `*Async` native-artifact policy members. The async round
 * trip has exactly the same bounds as the sync one — the same trusted
 * interpreter resolution, fixed argv, cwd, env, stdin request,
 * `ACL_HELPER_TIMEOUT_MS` wall clock, and `ACL_HELPER_MAX_OUTPUT_BYTES` stdout
 * bound — and it settles only once the child has exited and its stdio closed:
 * a timeout kill, an over-bound response, or any spawn or IO failure resolves
 * the same killed-child status the sync path maps to the same fixed refusal.
 *
 * Rights are real `ACCESS_MASK` values: the helper normalizes each ACE mask to
 * an unsigned 32-bit integer (the .NET `FileSystemRights` enum is `Int32`, so
 * `GENERIC_READ` arrives as a negative `int64` unless it is re-masked), and
 * nothing wider than 32 bits or outside the documented bit set is accepted.
 * Untrusted principals are checked against an allow-list of known read,
 * traverse, synchronize and read-control rights, never against a deny-list:
 * any unknown, security, write, delete, ACL, or ownership right — inherit-only
 * included — is a refusal.
 *
 * Trust boundary, stated honestly:
 * - The current account and the OS-privileged set below (LocalSystem and the
 *   built-in Administrators alias) are trusted. Any other SID — Users,
 *   Authenticated Users, Everyone, other accounts, or unknown SIDs — is
 *   untrusted and may hold only the documented read-only mask below.
 * - An administrator, `SYSTEM`, or a process already running as the same
 *   account can always read these files. This policy proves protection against
 *   other accounts and untrusted authorities, not against the account itself or
 *   OS-privileged accounts.
 * - One narrower read-only proof exists for EXISTING higher ancestors above a
 *   native MCP artifact parent (`assertReplacementProtectedAncestor`). It
 *   additionally admits `NT SERVICE\TrustedInstaller` as an owner and an
 *   untrusted `FILE_ADD_SUBDIRECTORY` grant (new siblings only, never
 *   replacement of an existing entry), and it does not count inherit-only ACEs
 *   because every existing descendant is proven separately. It changes none
 *   of the parent, private, or protect rules.
 * - The interpreter path is derived from the inherited host process
 *   `SystemRoot`/`WINDIR`. That inherited value is a trusted *configuration*
 *   assumption inside the same-account boundary — the same launcher could point
 *   `SystemRoot` anywhere — and `statSync().isFile()` only proves that a regular
 *   file exists at a fixed absolute location. Neither is a cryptographic OS
 *   signature proof, and this module neither checks nor claims one.
 * - Editing a DACL does not revoke a handle another process already opened.
 *   That is why existing unsafe objects are refused and never repaired; only
 *   objects the caller has just created are given a private DACL, and the
 *   parent is checked first so no untrusted principal holds child write,
 *   delete-child, change-permissions, or take-ownership authority (including
 *   inherit-only ACEs) across the pre-protection window.
 * - Emptiness and type observations are *eligibility* checks, not a creation
 *   receipt: they keep a used object from being re-ACL'd, while the caller owns
 *   the exclusive-create/inode proof for the object it hands over.
 * - An elevated Windows token can use the built-in Administrators alias as
 *   its default object owner, as observed by the native acceptance run. The
 *   protect path therefore corrects that one creation default: for
 *   the empty object of the expected kind that the caller has just created, it
 *   sets the owner to this exact account in the same descriptor write that
 *   installs the private DACL, then re-reads the descriptor and accepts only that
 *   account as owner before any private byte may be written. This is not an
 *   ownership relaxation: no other pre-protection owner is admitted (LocalSystem,
 *   another account, and unknown SIDs still refuse), no existing object is ever
 *   re-owned or repaired, and the finished private proof stays current-account-only.
 * - NTFS has no link-count analogue to the POSIX `nlink` check. Hard links
 *   share one security descriptor, so a second name cannot carry different
 *   protection; the residual exposure is deletion through another name's
 *   containing directory, which is availability, not disclosure.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, win32 } from "node:path";
import { deflateRawSync } from "node:zlib";
import { peerError } from "./protocol";
import { WindowsArtifactCreatedButUnverifiedError, type PeerStatePermissionPolicy, type WindowsPrivateArtifactDirectoryAsyncReceipt, type WindowsPrivateArtifactIdentity } from "./peer-state-permission-policy";
import { WINDOWS_NATIVE_ARTIFACT_ACL_SCRIPT } from "./windows-native-artifact-acl-script";
import {
	withPeerStorageDiagnostic,
	type PeerStorageReason,
	type PeerStorageScope,
} from "./peer-storage-diagnostics";

/** Fixed helper protocol version carried in every request and response. */
const ACL_HELPER_PROTOCOL = 1;
/** Fixed wall-clock bound for one helper child. */
const ACL_HELPER_TIMEOUT_MS = 15_000;
/** Fixed bound on helper stdout; anything larger is a refusal. */
const ACL_HELPER_MAX_OUTPUT_BYTES = 64 * 1024;
/** Fixed bound on the request path handed to the helper. */
const ACL_HELPER_MAX_PATH_LENGTH = 2_000;
/** Fixed bound on ACEs accepted in one descriptor; a longer DACL is a refusal. */
const MAX_ACE_COUNT = 64;

/** Windows `FileSystemRights` bits read numerically out of the security descriptor. */
const RIGHT = {
	readData: 0x0000_0001,
	writeData: 0x0000_0002,
	appendData: 0x0000_0004,
	readExtendedAttributes: 0x0000_0008,
	writeExtendedAttributes: 0x0000_0010,
	execute: 0x0000_0020,
	deleteChild: 0x0000_0040,
	/** `FILE_READ_ATTRIBUTES`. */
	readAttributes: 0x0000_0080,
	/** `FILE_WRITE_ATTRIBUTES`. */
	writeAttributes: 0x0000_0100,
	delete: 0x0001_0000,
	readControl: 0x0002_0000,
	writeDa: 0x0004_0000,
	writeOwner: 0x0008_0000,
	synchronize: 0x0010_0000,
	/** `FileSystemRights.FullControl`, i.e. the `GENERIC_ALL` encoding. */
	fullControl: 0x1000_0000,
	/**
	 * The other encoding of "full control" seen on real hosts: every specific
	 * NTFS right (as `icacls` `(F)` ACEs and `Modify`-style grants carry it).
	 * Both forms must be understood, because a rule created through .NET reports
	 * `GENERIC_ALL` while a tool-created one reports the specific mask.
	 */
	specificFullControl: 0x001f_01ff,
	genericExecute: 0x2000_0000,
	genericWrite: 0x4000_0000,
	genericRead: 0x8000_0000,
	/** `ACCESS_SYSTEM_SECURITY`: read *and rewrite* the SACL. Never trust it. */
	accessSystemSecurity: 0x0100_0000,
	/** `MaximumAllowed`: expands to an unknown mask, so it is never relied upon. */
	maximumAllowed: 0x0200_0000,
} as const;

/**
 * Every documented `ACCESS_MASK` bit for file objects. A mask carrying any other
 * bit is not an access mask this module understands, so it is a refusal rather
 * than silently ignored authority. Everything is bounded to 32 bits: wider
 * values are rejected during evidence parsing.
 */
export const KNOWN_ACCESS_MASK
	= RIGHT.readData
	| RIGHT.writeData
	| RIGHT.appendData
	| RIGHT.readExtendedAttributes
	| RIGHT.writeExtendedAttributes
	| RIGHT.execute
	| RIGHT.deleteChild
	| RIGHT.readAttributes
	| RIGHT.writeAttributes
	| RIGHT.delete
	| RIGHT.readControl
	| RIGHT.writeDa
	| RIGHT.writeOwner
	| RIGHT.synchronize
	| RIGHT.accessSystemSecurity
	| RIGHT.maximumAllowed
	| RIGHT.fullControl
	| RIGHT.genericExecute
	| RIGHT.genericWrite
	| RIGHT.genericRead;

/**
 * The only rights an untrusted principal may hold on a parent: reading and
 * traversing the directory itself, plus the two documented generic read-only
 * encodings (`GENERIC_READ`, `GENERIC_EXECUTE`). `FILE_READ_DATA`, `FILE_EXECUTE`,
 * `FILE_READ_ATTRIBUTES`, `FILE_READ_EA`, `READ_CONTROL` and `SYNCHRONIZE` are
 * exactly what those generics expand to. Write, append, delete, delete-child,
 * change-permissions, take-ownership, `ACCESS_SYSTEM_SECURITY`, `MaximumAllowed`
 * and every other — including unknown — bit is a refusal, whether the ACE
 * applies to this object or is inherit-only (an inherit-only grant lands on the
 * children created in the pre-protection window).
 */
const UNTRUSTED_PARENT_PERMITTED_RIGHTS
	= RIGHT.readData
	| RIGHT.readExtendedAttributes
	| RIGHT.execute
	| RIGHT.readAttributes
	| RIGHT.readControl
	| RIGHT.synchronize
	| RIGHT.genericRead
	| RIGHT.genericExecute;

/**
 * The untrusted allowance on an EXISTING higher ancestor of a Windows native
 * MCP artifact parent ({@link classifyReplacementProtectedAncestorAclEvidence}):
 * the parent read-only allow-list plus exactly one extra right,
 * `FILE_ADD_SUBDIRECTORY` (`0x4`, the directory meaning of `FILE_APPEND_DATA`).
 * That right only creates a NEW subdirectory under a name that does not yet
 * exist; it cannot remove, rename over, or replace an existing entry, which
 * needs `DELETE` on that entry or `FILE_DELETE_CHILD` on this directory (both
 * still refused here, and the existing entry's own descriptor is proven
 * separately). `FILE_ADD_FILE` (`0x2`), `GENERIC_WRITE`/`GENERIC_ALL`,
 * attribute/EA writes, and every delete, ACL, ownership, security, or unknown
 * bit stay refused.
 */
const UNTRUSTED_ANCESTOR_PERMITTED_RIGHTS = UNTRUSTED_PARENT_PERMITTED_RIGHTS | RIGHT.appendData;

/** Rights the current account must hold on an owner-controlled parent. */
const PARENT_REQUIRED_RIGHTS
	= RIGHT.readData
	| RIGHT.execute
	| RIGHT.readAttributes
	| RIGHT.writeData
	| RIGHT.appendData
	| RIGHT.deleteChild;

/** Rights the current account must hold on a private directory. */
const PRIVATE_DIRECTORY_REQUIRED_RIGHTS
	= RIGHT.readData
	| RIGHT.writeData
	| RIGHT.appendData
	| RIGHT.readExtendedAttributes
	| RIGHT.writeExtendedAttributes
	| RIGHT.execute
	| RIGHT.deleteChild
	| RIGHT.readAttributes
	| RIGHT.writeAttributes
	| RIGHT.delete
	| RIGHT.readControl;

/** Rights the current account must hold on a private file. */
const PRIVATE_FILE_REQUIRED_RIGHTS
	= RIGHT.readData
	| RIGHT.writeData
	| RIGHT.readExtendedAttributes
	| RIGHT.writeExtendedAttributes
	| RIGHT.readAttributes
	| RIGHT.writeAttributes
	| RIGHT.delete
	| RIGHT.readControl;

/**
 * Explicitly justified OS-privileged SIDs, in addition to the current account.
 * LocalSystem and the built-in Administrators alias are permitted because NTFS
 * backup, restore, and volume administration depend on them on every Windows
 * host; refusing them would make real hosts unusable rather than safer. No
 * other well-known group is trusted, and the allowance is fixed — never
 * configurable and never extended by display-name or localized-string lookup.
 */
const OS_PRIVILEGED_SIDS: readonly string[] = ["S-1-5-18", "S-1-5-32-544"];

/**
 * `NT SERVICE\TrustedInstaller`, the fixed service SID Windows Setup and
 * servicing use as the owner of system directories such as a drive root. It is
 * admitted ONLY as the owner of an existing higher ancestor in
 * {@link classifyReplacementProtectedAncestorAclEvidence}; it is never a
 * trusted ACE holder and never acceptable for any parent, private object, or
 * protect path.
 */
const TRUSTED_INSTALLER_SID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";

const SID_PATTERN = /^S-\d(?:-\d{1,10}){1,16}$/u;

/**
 * `PropagationFlags.InheritOnly`. Such an ACE grants rights to descendants and
 * not to the inspected object, so it can never prove usable authority over that
 * object. It still counts when looking for untrusted authority, because an
 * inherit-only grant lands on the children created inside the object.
 */
const PROPAGATE_INHERIT_ONLY = 2;

/** One enumerated ACE, with numeric rights — never a rendered ACL string. */
export interface WindowsAclAceEvidence {
	sid: string;
	aceType: "allow" | "deny";
	rights: number;
	inherit: number;
	propagate: number;
	inherited: boolean;
}

/** One security-descriptor observation for the exact object at a path. */
export interface WindowsAclEvidence {
	isDirectory: boolean;
	isReparsePoint: boolean;
	/** Directory entry count, or -1 when the object is not a directory. */
	entryCount: number;
	/** Byte length, or 0 when the object is not a regular file. */
	fileLength: number;
	ownerSid: string;
	/** False for a missing or null (full-grant) DACL. */
	daclPresent: boolean;
	daclProtected: boolean;
	/**
	 * Raw DACL ACE counts read from the self-relative descriptor itself: total,
	 * plain allow (`AceType` 0), plain deny (1), and every other — object,
	 * callback/conditional, audit, or unknown — type. The enumerated `aces` array
	 * must account for exactly these entries, so an ACE that `GetAccessRules`
	 * omitted, invented, or could not model refuses the descriptor instead of
	 * being silently absent from the proof.
	 */
	daclAceCount: number;
	daclAllowCount: number;
	daclDenyCount: number;
	daclOtherCount: number;
	aces: WindowsAclAceEvidence[];
	parentExists: boolean;
	parentIsReparsePoint: boolean;
}

/**
 * The descriptor-only part of {@link WindowsAclEvidence}: everything except the
 * directory entry count. The bounded attach-route reader (#912) collects it
 * from one held no-follow native handle without listing any directory; the
 * entry count belongs to creation eligibility on the writer path only.
 */
export type WindowsAclDescriptorEvidence = Omit<WindowsAclEvidence, "entryCount">;

/** Bounded child observation used at the trusted-helper seam. */
export interface WindowsAclChildResult {
	status: number | null;
	stdout: string;
}

export interface WindowsAclSpawnOptions {
	input: string;
	timeoutMs: number;
	maxBufferBytes: number;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

/** Test seam at the single trusted-helper spawn point. */
export type WindowsAclExecutor = (
	file: string,
	args: readonly string[],
	options: WindowsAclSpawnOptions,
) => WindowsAclChildResult;

/**
 * Awaited variant of {@link WindowsAclExecutor}: the same file, argv, cwd, env,
 * stdin input, wall-clock bound, and stdout bound, but the caller awaits the
 * round trip instead of blocking. It must resolve, never reject with a raw
 * diagnostic: a spawn failure, a stdin write failure, a timeout kill, or an
 * over-bound stdout all resolve `status: null`, the same killed-child status
 * the sync path maps to the same fixed refusal.
 */
export type WindowsAclAsyncExecutor = (
	file: string,
	args: readonly string[],
	options: WindowsAclSpawnOptions,
) => Promise<WindowsAclChildResult>;

export interface WindowsPeerStatePermissionProbe {
	/** Test seam: substitute the bounded helper child (production: `spawnSync`). */
	execute?: WindowsAclExecutor;
	/** Test seam: substitute the awaited bounded helper child (production: `spawn`). */
	executeAsync?: WindowsAclAsyncExecutor;
	/** Test seam: substitute trusted system-binary resolution (production: system root lookup). */
	resolveExecutable?: () => string | null;
}

/**
 * The one fixed helper script. Its text is a constant: the operation and path
 * travel only as JSON on stdin, and the response is JSON on stdout. Nothing is
 * ever interpolated into the script, no profile is loaded, nothing is
 * interactive, and any unexpected condition exits without writing output.
 */
const ACL_HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
	# The request is pure ASCII (the caller escapes non-ASCII path data), and the
	# console/OEM input codepage is not a safe way to read it: pin UTF-8 so a
	# non-ASCII byte can never be silently reinterpreted as a different path. A
	# host without a usable console handle may refuse the assignment; the request
	# is ASCII, which every codepage decodes identically, so that is not fatal.
	try { [Console]::InputEncoding = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList $false } catch { }
	$raw = [Console]::In.ReadToEnd()
	if ($raw.Length -eq 0 -or $raw.Length -gt 8192) { exit 2 }
	$req = $raw | ConvertFrom-Json
	if ($req.v -ne ${ACL_HELPER_PROTOCOL}) { exit 2 }
	$op = [string]$req.op
	$path = [string]$req.path
	$kind = [string]$req.kind
	if ($path.Length -eq 0 -or $path.Length -gt ${ACL_HELPER_MAX_PATH_LENGTH}) { exit 2 }
	if (-not [System.IO.Path]::IsPathRooted($path)) { exit 2 }
	if ($op -ne 'inspect' -and $op -ne 'protect') { exit 2 }
	if ($op -eq 'protect' -and $kind -ne 'dir' -and $kind -ne 'file') { exit 2 }
	$current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
	# Access alone does not load ownership, so Owner and Group are requested too.
	$sections = [System.Security.AccessControl.AccessControlSections]::Access -bor [System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group
	function Read-Evidence([string]$targetPath) {
		$directory = New-Object System.IO.DirectoryInfo($targetPath)
		if ($directory.Exists) {
			$entry = $directory
			$isDirectory = $true
			$parent = $directory.Parent
		} else {
			$file = New-Object System.IO.FileInfo($targetPath)
			if (-not $file.Exists) { return $null }
			$entry = $file
			$isDirectory = $false
			# FileInfo exposes Directory, not Parent.
			$parent = $file.Directory
		}
		$attributes = $entry.Attributes
		$isReparse = ($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
		$entryCount = -1
		$length = 0
		if ($isDirectory) { $entryCount = @([System.IO.Directory]::GetFileSystemEntries($targetPath)).Length } else { $length = $entry.Length }
		$parentExists = $false
		$parentReparse = $false
		if ($null -ne $parent) {
			$parentExists = $true
			$parentReparse = ($parent.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
		}
		$security = $entry.GetAccessControl($sections)
		$owner = $security.GetOwner([System.Security.Principal.SecurityIdentifier])
		# DACL presence and protection come from the self-relative descriptor's control
		# flags (SE_DACL_PRESENT = 0x0004, SE_DACL_PROTECTED = 0x1000), which is the only
		# public way to tell "empty DACL" apart from "no DACL at all". 0x0010 is
		# SE_SACL_PRESENT and must never be mistaken for DACL protection.
		$descriptor = New-Object System.Security.AccessControl.RawSecurityDescriptor($security.GetSecurityDescriptorBinaryForm(), 0)
		$daclPresent = (([int]$descriptor.ControlFlags -band 4) -ne 0) -and ($null -ne $descriptor.DiscretionaryAcl)
		$daclProtected = ([int]$descriptor.ControlFlags -band 4096) -ne 0
		$aces = @()
		foreach ($rule in $security.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
			$grant = 'deny'
			if ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow) { $grant = 'allow' }
			# FileSystemRights is an Int32 enum, so a mask with bit 31 set (for example
			# GENERIC_READ, 0x80000000) casts to a negative int64. Re-mask to the low 32
			# bits so the caller receives a real unsigned ACCESS_MASK and never has to
			# guess at sign extension.
			$mask = ([int64]$rule.FileSystemRights) -band 4294967295
			$aces += [pscustomobject]@{
				sid = [string]$rule.IdentityReference.Value
				aceType = $grant
				rights = $mask
				inherit = [int]$rule.InheritanceFlags
				propagate = [int]$rule.PropagationFlags
				inherited = [bool]$rule.IsInherited
			}
		}
		# The raw DACL is the authority on what the descriptor contains. Counting the raw
		# entries by numeric AceType lets the caller prove the enumeration above was
		# complete: an object, callback, audit, or unknown ACE must never be dropped by
		# GetAccessRules and then blessed as a full proof. Scalars are used because a
		# one-element PowerShell array is not reliably distinct in JSON.
		$aceCount = 0
		$allowCount = 0
		$denyCount = 0
		$otherCount = 0
		if ($null -ne $descriptor.DiscretionaryAcl) {
			foreach ($rawAce in $descriptor.DiscretionaryAcl) {
				$aceCount += 1
				$rawType = [int]$rawAce.AceType
				if ($rawType -eq 0) { $allowCount += 1 } elseif ($rawType -eq 1) { $denyCount += 1 } else { $otherCount += 1 }
			}
		}
		return [pscustomobject]@{
			isDirectory = $isDirectory
			isReparsePoint = $isReparse
			entryCount = $entryCount
			fileLength = $length
			ownerSid = [string]$owner.Value
			daclPresent = [bool]$daclPresent
			daclProtected = [bool]$daclProtected
			daclAceCount = $aceCount
			daclAllowCount = $allowCount
			daclDenyCount = $denyCount
			daclOtherCount = $otherCount
			aces = [object[]]@($aces)
			parentExists = $parentExists
			parentIsReparsePoint = $parentReparse
		}
	}
	if ($op -eq 'protect') {
		$before = Read-Evidence $path
		if ($null -eq $before) { exit 4 }
		if ($before.isDirectory -ne ($kind -eq 'dir')) { exit 5 }
		if ($before.isReparsePoint) { exit 5 }
		# Type and emptiness are checked before owner correction. They are eligibility
		# checks only: the caller still owns the exclusive-create and inode receipt.
		if ($kind -eq 'dir' -and $before.entryCount -ne 0) { exit 5 }
		if ($kind -eq 'file' -and $before.fileLength -ne 0) { exit 5 }
		$identity = New-Object System.Security.Principal.SecurityIdentifier($current)
		# An elevated token can make Administrators the default owner of a fresh object,
		# as observed on the native runner before any private DACL exists. Correcting
		# that creation default is the only ownership change this module ever
		# makes and it is reachable only here: the caller positively proved it exclusively
		# created this empty object under a parent already proven safe, and the admitted SID
		# is the fixed alias already inside the OS-privileged trust boundary. Any other
		# pre-protection owner - LocalSystem, another account, an unknown SID - still exits 5
		# with the descriptor untouched, and the proof below still accepts one owner only.
		$takeCreatedOwner = $before.ownerSid -ne $current
		if ($takeCreatedOwner -and $before.ownerSid -ne 'S-1-5-32-544') { exit 5 }
		if ($kind -eq 'dir') {
			$target = New-Object System.IO.DirectoryInfo($path)
			$inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
		} else {
			$target = New-Object System.IO.FileInfo($path)
			$inheritance = [System.Security.AccessControl.InheritanceFlags]::None
		}
		$security = $target.GetAccessControl($sections)
		# Ownership is corrected in the same descriptor write that installs the private
		# DACL, so no window exists in which the object is private but still owned by the
		# alias; the re-read below is what proves the correction actually landed.
		if ($takeCreatedOwner) { $security.SetOwner($identity) }
		$security.SetAccessRuleProtection($true, $false)
		foreach ($existing in @($security.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))) {
			[void]$security.RemoveAccessRuleSpecific($existing)
		}
		foreach ($trusted in @($current, 'S-1-5-18', 'S-1-5-32-544')) {
			$trustedIdentity = New-Object System.Security.Principal.SecurityIdentifier($trusted)
			$rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
				$trustedIdentity,
				[System.Security.AccessControl.FileSystemRights]::FullControl,
				$inheritance,
				[System.Security.AccessControl.PropagationFlags]::None,
				[System.Security.AccessControl.AccessControlType]::Allow)
			$security.AddAccessRule($rule)
		}
		$target.SetAccessControl($security)
	}
	$evidence = Read-Evidence $path
	if ($null -eq $evidence) { exit 4 }
	$response = [pscustomobject]@{ v = ${ACL_HELPER_PROTOCOL}; ok = $true; currentSid = $current; evidence = $evidence }
	[Console]::Out.Write(($response | ConvertTo-Json -Compress -Depth 6))
	[Console]::Out.Flush()
	exit 0
} catch {
	# Fixed exit classes only, never the exception text: 4 = the object is gone,
	# 6 = the operating system refused access or an IO failure occurred, 3 =
	# anything else (unprovable). PowerShell wraps .NET failures, so the inner
	# chain is walked.
	$failure = $_.Exception
	while ($null -ne $failure) {
		if ($failure -is [System.IO.FileNotFoundException] -or $failure -is [System.IO.DirectoryNotFoundException]) { exit 4 }
		if ($failure -is [System.UnauthorizedAccessException] -or $failure -is [System.Security.AccessControl.PrivilegeNotHeldException] -or $failure -is [System.IO.IOException]) { exit 6 }
		$failure = $failure.InnerException
	}
	exit 3
}
`;

/** Base64 UTF-16LE form of the fixed script; computed once, with no IO. */
const ACL_HELPER_ENCODED_COMMAND = Buffer.from(ACL_HELPER_SCRIPT, "utf16le").toString("base64");
// Compress only the fixed helper, not the request. UTF-16/base64 of the full
// script would exceed CreateProcessW's command-line bound; stdin stays JSON.
const NATIVE_ARTIFACT_ACL_SCRIPT_DATA = deflateRawSync(WINDOWS_NATIVE_ARTIFACT_ACL_SCRIPT).toString("base64");
const NATIVE_ARTIFACT_ACL_ENCODED_COMMAND = Buffer.from(
	`$b=[Convert]::FromBase64String('${NATIVE_ARTIFACT_ACL_SCRIPT_DATA}');` +
	`$m=[IO.MemoryStream]::new($b);$z=[IO.Compression.DeflateStream]::new($m,[IO.Compression.CompressionMode]::Decompress);` +
	`$r=[IO.StreamReader]::new($z);try{$s=$r.ReadToEnd()}finally{$r.Dispose()};` +
	`& ([scriptblock]::Create($s))`, "utf16le",
).toString("base64");

/** The production bounded helper child (shared with the remediation helper). */
export const productionWindowsAclExecutor: WindowsAclExecutor = (file, args, options) => {
	const result = spawnSync(file, [...args], {
		input: options.input,
		encoding: "utf8",
		timeout: options.timeoutMs,
		maxBuffer: options.maxBufferBytes,
		cwd: options.cwd,
		env: options.env,
		windowsHide: true,
		stdio: ["pipe", "pipe", "pipe"],
	});
	return { status: result.status, stdout: typeof result.stdout === "string" ? result.stdout : "" };
};

/**
 * The awaited production bounded helper child: the same trusted file, argv,
 * cwd, env, stdin input, wall-clock bound, and stdout bound as
 * {@link productionWindowsAclExecutor}, through `child_process.spawn` (never a
 * shell) so the caller's event loop keeps running while the child works. It
 * settles exactly once, only after the child has exited and its stdio closed,
 * with the timer and listeners cleared. A timeout kill, an over-bound stdout,
 * a spawn failure, or a stdin write failure resolves `status: null` — the same
 * status `spawnSync` reports for a killed child, which the caller maps to its
 * fixed refusal — and never rejects with a raw diagnostic. stderr is drained
 * and discarded.
 */
export const productionWindowsAclExecutorAsync: WindowsAclAsyncExecutor = (file, args, options) =>
	new Promise<WindowsAclChildResult>((resolve) => {
		let child: ChildProcess;
		try {
			child = spawn(file, [...args], {
				cwd: options.cwd,
				env: options.env,
				windowsHide: true,
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch {
			// No spawn at all: the same fixed refusal status a killed child yields.
			resolve({ status: null, stdout: "" });
			return;
		}
		let settled = false;
		let forcedNull = false;
		let exitCode: number | null = null;
		let stdoutBytes = 0;
		const chunks: Buffer[] = [];
		const settle = (): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			// Only the data listeners go. The no-op error listeners stay attached for
			// the streams' remaining lifetime: a late EPIPE or destroy error after a
			// spawn failure or kill must never become an uncaught exception in the
			// host process.
			child.stdout?.removeAllListeners("data");
			child.stderr?.removeAllListeners("data");
			resolve({
				status: forcedNull || exitCode === null ? null : exitCode,
				stdout: Buffer.concat(chunks).toString("utf8"),
			});
		};
		const kill = (): void => {
			try {
				child.kill();
			} catch {
				// Already dead with no close to wait for.
				settle();
				return;
			}
			// A killed child may leave inherited stdio handles in another process;
			// destroying this side's ends guarantees `close` follows the child's
			// exit, so settlement cannot stay pending past the bound.
			child.stdin?.destroy();
			child.stdout?.destroy();
			child.stderr?.destroy();
		};
		// The same fixed wall-clock bound as the sync `timeout` option: on expiry
		// kill the child and resolve the killed-child status.
		const timer = setTimeout(() => {
			forcedNull = true;
			kill();
		}, options.timeoutMs);
		child.stdout?.on("data", (chunk: Buffer) => {
			const remaining = options.maxBufferBytes - stdoutBytes;
			if (chunk.length > remaining) {
				// The same bound as the sync `maxBuffer`: `spawnSync` returns the
				// output captured up to that bound along with the killed status,
				// and `finishAclHelperChild` depends on that captured prefix to
				// detect the created-object marker. Keep the bounded prefix, drop
				// only the excess, and kill the child for the fixed refusal.
				if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
				stdoutBytes = options.maxBufferBytes;
				forcedNull = true;
				kill();
				return;
			}
			stdoutBytes += chunk.length;
			chunks.push(chunk);
		});
		child.stdout?.on("error", () => { forcedNull = true; });
		child.stderr?.on("data", () => { /* Drained and discarded, never surfaced. */ });
		child.stderr?.on("error", () => { forcedNull = true; });
		child.stdin?.on("error", () => { forcedNull = true; });
		try {
			child.stdin?.end(options.input);
		} catch {
			forcedNull = true;
		}
		child.on("error", () => {
			forcedNull = true;
			// A spawn failure has no child to wait for: settle now.
			if (child.pid === undefined) settle();
		});
		child.on("close", (code) => {
			exitCode = code;
			settle();
		});
	});

/**
 * Resolve the interpreter from the inherited host process system root, at fixed
 * absolute system paths only — never from PATH and never relative to the
 * caller's working directory.
 *
 * This is a bounded trust *assumption*, not a proof: `SystemRoot`/`WINDIR` are
 * inherited environment values inside the same-account boundary, and
 * `statSync().isFile()` only shows a regular file exists at that fixed path. It
 * is not an OS signature, publisher, or owner check, and nothing here would
 * survive a compromised or deliberately repointed system root.
 */
export function resolveTrustedSystemPowerShell(): string | null {
	const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
	if (!systemRoot || !isAbsolute(systemRoot)) return null;
	const system32 = join(systemRoot, "System32");
	for (const candidate of [
		join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"),
		join(system32, "WindowsPowerShell", "v1.0", "pwsh.exe"),
	]) {
		try {
			if (statSync(candidate).isFile()) return candidate;
		} catch {
			// Try the next fixed system location.
		}
	}
	return null;
}

function isSid(value: unknown): value is string {
	return typeof value === "string" && SID_PATTERN.test(value);
}

function isBoolean(value: unknown): value is boolean {
	return value === true || value === false;
}

/** A real `ACCESS_MASK`: an unsigned 32-bit integer, never a wider 48-bit value. */
function isAccessMask(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff;
}

/** Small non-negative flags field (inheritance/propagation flags, AceType). */
function isBoundedCount(value: unknown, maximum: number): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

/** A real byte/entry count, never a mask: any non-negative safe integer. */
function isNonNegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Strict shape check for one helper ACE record; anything unknown fails closed. */
function parseAce(value: unknown): WindowsAclAceEvidence | null {
	if (typeof value !== "object" || value === null) return null;
	const record = value as Record<string, unknown>;
	if (!isSid(record.sid)) return null;
	if (record.aceType !== "allow" && record.aceType !== "deny") return null;
	if (!isAccessMask(record.rights) || record.rights === 0) return null;
	if (!isBoundedCount(record.inherit, 0xf) || !isBoundedCount(record.propagate, 0x3)) return null;
	if (!isBoolean(record.inherited)) return null;
	return {
		sid: record.sid.toUpperCase(),
		aceType: record.aceType,
		rights: record.rights,
		inherit: record.inherit,
		propagate: record.propagate,
		inherited: record.inherited,
	};
}

/** Strict shape check for one helper evidence record; anything unknown fails closed. */
export function parseWindowsAclEvidence(value: unknown): WindowsAclEvidence | null {
	if (typeof value !== "object" || value === null) return null;
	const record = value as Record<string, unknown>;
	if (record.entryCount !== -1 && !isNonNegativeInteger(record.entryCount)) return null;
	const descriptor = parseWindowsAclDescriptorEvidence(value, true);
	if (descriptor === null) return null;
	// Same field order as always: the entry count follows the object type.
	const { isDirectory, isReparsePoint, ...rest } = descriptor;
	return { isDirectory, isReparsePoint, entryCount: record.entryCount as number, ...rest };
}

const DESCRIPTOR_EVIDENCE_KEYS: ReadonlySet<string> = new Set([
	"isDirectory", "isReparsePoint", "fileLength", "ownerSid", "daclPresent", "daclProtected", "daclAceCount",
	"daclAllowCount", "daclDenyCount", "daclOtherCount", "aces", "parentExists", "parentIsReparsePoint",
]);

/**
 * Strict shape check for one descriptor-only evidence record (no entry count):
 * the same field, SID, mask, and raw-count reconciliation rules as
 * {@link parseWindowsAclEvidence}. Unless `allowEntryCount` is set (the full
 * evidence parser), a record carrying any field outside the descriptor shape
 * is refused.
 */
export function parseWindowsAclDescriptorEvidence(value: unknown, allowEntryCount = false): WindowsAclDescriptorEvidence | null {
	if (typeof value !== "object" || value === null) return null;
	const record = value as Record<string, unknown>;
	if (!allowEntryCount && Object.keys(record).some((key) => !DESCRIPTOR_EVIDENCE_KEYS.has(key))) return null;
	if (!isBoolean(record.isDirectory) || !isBoolean(record.isReparsePoint)) return null;
	if (!isNonNegativeInteger(record.fileLength)) return null;
	if (!isSid(record.ownerSid)) return null;
	if (!isBoolean(record.daclPresent) || !isBoolean(record.daclProtected)) return null;
	if (!isBoolean(record.parentExists) || !isBoolean(record.parentIsReparsePoint)) return null;
	if (!isBoundedCount(record.daclAceCount, MAX_ACE_COUNT)) return null;
	if (!isBoundedCount(record.daclAllowCount, MAX_ACE_COUNT)) return null;
	if (!isBoundedCount(record.daclDenyCount, MAX_ACE_COUNT)) return null;
	if (!isBoundedCount(record.daclOtherCount, MAX_ACE_COUNT)) return null;
	const daclAceCount = record.daclAceCount;
	const daclAllowCount = record.daclAllowCount;
	const daclDenyCount = record.daclDenyCount;
	const daclOtherCount = record.daclOtherCount;
	if (daclAllowCount + daclDenyCount + daclOtherCount !== daclAceCount) return null;
	// A one-element PowerShell array is not reliably distinct from a scalar in JSON,
	// so a single ACE may arrive unwrapped. The raw count above still has to agree,
	// which keeps the reconciliation exact rather than lenient.
	const rawAces: unknown[] = Array.isArray(record.aces)
		? record.aces
		: record.aces === undefined || record.aces === null
			? []
			: [record.aces];
	if (rawAces.length === 0 || rawAces.length > MAX_ACE_COUNT || rawAces.length !== daclAceCount) return null;
	const aces: WindowsAclAceEvidence[] = [];
	for (const entry of rawAces) {
		const ace = parseAce(entry);
		if (ace === null) return null;
		aces.push(ace);
	}
	return {
		isDirectory: record.isDirectory,
		isReparsePoint: record.isReparsePoint,
		fileLength: record.fileLength as number,
		ownerSid: (record.ownerSid as string).toUpperCase(),
		daclPresent: record.daclPresent,
		daclProtected: record.daclProtected,
		daclAceCount,
		daclAllowCount,
		daclDenyCount,
		daclOtherCount,
		aces,
		parentExists: record.parentExists,
		parentIsReparsePoint: record.parentIsReparsePoint,
	};
}

type AclHelperResult = { evidence: WindowsAclEvidence; currentSid: string; identity?: unknown };

function parseHelperResponse(stdout: string): AclHelperResult | null {
	if (stdout.length === 0 || stdout.length > ACL_HELPER_MAX_OUTPUT_BYTES) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const record = parsed as Record<string, unknown>;
	if (record.v !== ACL_HELPER_PROTOCOL || record.ok !== true) return null;
	if (!isSid(record.currentSid)) return null;
	const currentSid = (record.currentSid as string).toUpperCase();
	const evidence = parseWindowsAclEvidence(record.evidence);
	return evidence === null ? null : { evidence, currentSid, identity: record.identity };
}

/** Rights test: `FullControl`/`GENERIC_ALL` subsumes the required mask. */
function rightsSatisfy(rights: number, required: number): boolean {
	if ((rights & RIGHT.fullControl) !== 0) return true;
	return (rights & required) === required;
}

function trustedSid(sid: string, currentSid: string): boolean {
	return sid === currentSid || OS_PRIVILEGED_SIDS.includes(sid);
}

/** False when an ACE carries any bit outside the documented 32-bit access mask. */
function isKnownAccessMask(rights: number): boolean {
	return (rights & ~KNOWN_ACCESS_MASK) === 0;
}

/**
 * The allow-list test for an untrusted principal: every bit must be a known
 * read/traverse/synchronize/read-control right. A single unknown, security,
 * write, delete, ACL, or ownership bit refuses the whole descriptor.
 */
function untrustedRightsPermissible(rights: number): boolean {
	return (rights & ~UNTRUSTED_PARENT_PERMITTED_RIGHTS) === 0;
}

/**
 * Prove the descriptor enumeration is complete: every raw DACL ACE must be a
 * plain allow or deny entry that `GetAccessRules` reported. Object-specific,
 * callback/conditional, audit, or unknown ACE types could carry authority this
 * module cannot model, so their presence — or any count mismatch — is a
 * refusal rather than a silently omitted part of the proof.
 */
function aclEnumerationIsComplete(evidence: WindowsAclDescriptorEvidence): boolean {
	// 0 = AccessAllowed and 1 = AccessDenied in a DACL; anything else is a type this
	// module cannot model, so no allow-listed remainder can make the descriptor safe.
	if (evidence.daclOtherCount !== 0) return false;
	if (evidence.daclAceCount !== evidence.aces.length) return false;
	const allow = evidence.aces.filter((ace) => ace.aceType === "allow").length;
	const deny = evidence.aces.length - allow;
	return evidence.daclAllowCount === allow && evidence.daclDenyCount === deny;
}

/**
 * True only when every DACL entry is a plain allow/deny ACE that the evidence
 * fully enumerates and every mask uses documented bits. Anything else is an ACL
 * this module cannot model, which the remediation backend refuses rather than
 * overwrites.
 */
export function isModelledWindowsAcl(evidence: WindowsAclEvidence): boolean {
	if (!evidence.daclPresent) return true;
	if (!aclEnumerationIsComplete(evidence)) return false;
	return evidence.aces.every((ace) => isKnownAccessMask(ace.rights));
}

/**
 * Prove an owner-controlled parent from real descriptor evidence: a real
 * non-reparse directory, owned by the current account or an OS-privileged
 * account, with a present DACL whose untrusted ACEs — inherited or inherit-only
 * alike — stay inside the documented read-only allow-list. Public
 * read/traverse access is permissible here, so read-only ACEs for other
 * principals do not fail the check; any write, delete, ACL, ownership,
 * security, or unknown right does.
 *
 * A refusal is the whole response: an unsafe existing parent is never repaired,
 * because an ACL edit also would not revoke a handle an untrusted process
 * already holds open on it.
 */
export function verifyOwnerControlledAclEvidence(evidence: WindowsAclEvidence, currentSid: string): boolean {
	return classifyOwnerControlledAclEvidence(evidence, currentSid) === null;
}

/**
 * The same owner-controlled proof as {@link verifyOwnerControlledAclEvidence},
 * returning the fixed reason of the first failed check, or `null` on success.
 * The order of checks is the order of the boolean proof; the reason never
 * changes whether the descriptor passes.
 */
export function classifyOwnerControlledAclEvidence(
	evidence: WindowsAclDescriptorEvidence,
	currentSid: string,
): PeerStorageReason | null {
	if (!evidence.isDirectory || evidence.isReparsePoint) return "unsafe-object";
	if (!evidence.daclPresent || evidence.aces.length === 0) return "unsafe-permissions";
	if (!aclEnumerationIsComplete(evidence)) return "protection-unsupported";
	if (!trustedSid(evidence.ownerSid, currentSid)) return "foreign-owner";
	let ownerAuthority = false;
	for (const ace of evidence.aces) {
		// Unknown bits never pass, whichever principal holds them.
		if (!isKnownAccessMask(ace.rights)) return "protection-unsupported";
		if (ace.aceType !== "allow") return "unsafe-permissions";
		if (!trustedSid(ace.sid, currentSid)) {
			// Inherit-only grants are evaluated too: they land on children.
			if (!untrustedRightsPermissible(ace.rights)) return "unsafe-permissions";
			continue;
		}
		if (ace.sid === currentSid
			&& (ace.propagate & PROPAGATE_INHERIT_ONLY) === 0
			&& rightsSatisfy(ace.rights, PARENT_REQUIRED_RIGHTS)) {
			ownerAuthority = true;
		}
	}
	// An OS-privileged owner, or an account grant that applies only to
	// descendants, is not proof that this account can manage this directory.
	return ownerAuthority ? null : "unsafe-permissions";
}

/**
 * Read-only proof for an EXISTING higher path component above a Windows native
 * MCP artifact parent: no untrusted principal can replace, rename, or redirect
 * this directory or any of its existing entries, and no untrusted principal can
 * rewrite its descriptor. Unlike {@link classifyOwnerControlledAclEvidence}, the
 * current account needs no authority here — nothing is ever created in a higher
 * ancestor — so a drive root or profiles directory owned and managed by the OS
 * qualifies. The caller proves each existing descendant on its own, top-down,
 * and the immediate artifact parent still needs the unchanged owner-controlled
 * proof.
 *
 * The descriptor must be a real non-reparse directory with a present,
 * completely enumerated DACL of plain allow entries using documented bits. Its
 * owner (who implicitly holds `WRITE_DAC`) must be the current account, an
 * OS-privileged SID, or `NT SERVICE\TrustedInstaller`. Each untrusted ACE that
 * applies to this object may hold only the read-only parent allow-list plus
 * `FILE_ADD_SUBDIRECTORY` (see {@link UNTRUSTED_ANCESTOR_PERMITTED_RIGHTS}). An
 * inherit-only ACE grants nothing to this object, so it is not counted here:
 * it reaches only descendants, and every existing descendant on the chain is
 * proven from its own effective (direct and inherited) DACL, while new
 * siblings are never used. Unknown bits refuse whichever ACE carries them, and
 * any deny entry refuses the descriptor rather than being reasoned about.
 */
export function classifyReplacementProtectedAncestorAclEvidence(
	evidence: WindowsAclDescriptorEvidence,
	currentSid: string,
): PeerStorageReason | null {
	if (!evidence.isDirectory || evidence.isReparsePoint) return "unsafe-object";
	if (!evidence.daclPresent || evidence.aces.length === 0) return "unsafe-permissions";
	if (!aclEnumerationIsComplete(evidence)) return "protection-unsupported";
	if (!trustedSid(evidence.ownerSid, currentSid) && evidence.ownerSid !== TRUSTED_INSTALLER_SID) return "foreign-owner";
	for (const ace of evidence.aces) {
		if (!isKnownAccessMask(ace.rights)) return "protection-unsupported";
		if (ace.aceType !== "allow") return "unsafe-permissions";
		if (trustedSid(ace.sid, currentSid)) continue;
		// Applies only to descendants, each of which is proven on its own.
		if ((ace.propagate & PROPAGATE_INHERIT_ONLY) !== 0) continue;
		if ((ace.rights & ~UNTRUSTED_ANCESTOR_PERMITTED_RIGHTS) !== 0) return "unsafe-permissions";
	}
	return null;
}

/**
 * #682: read-only proof for ONE EXISTING executable file that no untrusted
 * principal can modify, replace, or re-permission — the Windows counterpart of
 * the macOS trusted-path target rule for the Windows Claude callback lane. It
 * vouches only for this file's own descriptor; the caller proves every
 * ancestor with {@link classifyReplacementProtectedAncestorAclEvidence},
 * top-down, so the file cannot be renamed over or removed through its parent.
 *
 * The descriptor must be a real non-reparse regular file with a present,
 * completely enumerated DACL of plain allow entries using documented bits. Its
 * owner (who implicitly holds `WRITE_DAC`) must be the current account, an
 * OS-privileged SID, or `NT SERVICE\TrustedInstaller`. Each untrusted ACE that
 * applies to this object may hold only the read-only allow-list (read, execute,
 * attributes, EA, `READ_CONTROL`, `SYNCHRONIZE`, and the generic read/execute
 * encodings): any write, append, delete, permission, ownership, security, or
 * unknown bit refuses. An inherit-only ACE grants nothing to a file. The
 * current account needs no authority here; nothing is ever written.
 */
export function classifyProtectedExecutableAclEvidence(
	evidence: WindowsAclEvidence,
	currentSid: string,
): PeerStorageReason | null {
	if (evidence.isDirectory || evidence.isReparsePoint || evidence.fileLength < 0) return "unsafe-object";
	if (!evidence.daclPresent || evidence.aces.length === 0) return "unsafe-permissions";
	if (!aclEnumerationIsComplete(evidence)) return "protection-unsupported";
	if (!trustedSid(evidence.ownerSid, currentSid) && evidence.ownerSid !== TRUSTED_INSTALLER_SID) return "foreign-owner";
	for (const ace of evidence.aces) {
		if (!isKnownAccessMask(ace.rights)) return "protection-unsupported";
		if (ace.aceType !== "allow") return "unsafe-permissions";
		if (trustedSid(ace.sid, currentSid)) continue;
		if ((ace.propagate & PROPAGATE_INHERIT_ONLY) !== 0) continue;
		if (!untrustedRightsPermissible(ace.rights)) return "unsafe-permissions";
	}
	return null;
}

/**
 * Prove genuine privacy for one exact object: real non-reparse type, owned by
 * the current account, a present (never null) DACL with at least one ACE, the
 * DACL protected against later inherited broadening, no deny ACE, and no
 * principal other than the current account or a justified OS-privileged SID.
 * Empty ACE enumeration is never a pass: the current account's own usable
 * rights must be positively present, and an inherit-only grant does not qualify
 * because it grants nothing to this object.
 */
export function verifyPrivateAclEvidence(
	evidence: WindowsAclEvidence,
	currentSid: string,
	kind: "dir" | "file",
): boolean {
	return classifyPrivateAclEvidence(evidence, currentSid, kind) === null;
}

/**
 * The same private proof as {@link verifyPrivateAclEvidence}, returning the
 * fixed reason of the first failed check, or `null` on success.
 */
export function classifyPrivateAclEvidence(
	evidence: WindowsAclEvidence,
	currentSid: string,
	kind: "dir" | "file",
): PeerStorageReason | null {
	if (kind === "dir" && evidence.entryCount < 0) return "unsafe-object";
	return classifyPrivateDescriptorEvidence(evidence, currentSid, kind);
}

/**
 * The descriptor half of {@link classifyPrivateAclEvidence}, for evidence taken
 * without a directory listing (#912 bounded attach-route reader): every rule of
 * the private proof except the directory entry-count sanity check, in the same
 * order. {@link classifyPrivateAclEvidence} is exactly the entry-count check
 * followed by this, so the writer path's verdicts are unchanged.
 */
export function classifyPrivateDescriptorEvidence(
	evidence: WindowsAclDescriptorEvidence,
	currentSid: string,
	kind: "dir" | "file",
): PeerStorageReason | null {
	return classifyHostDescriptor(evidence, currentSid, kind, false);
}

/**
 * Ordinary children (e.g. the roster and launcher lock) inherit the host's
 * private DACL and may be created by an elevated token. Only use where the
 * entire private parent chain is checked separately. Never for credentials.
 */
export function classifyHostChildDescriptor(
	evidence: WindowsAclDescriptorEvidence,
	currentSid: string,
	kind: "dir" | "file",
): PeerStorageReason | null {
	return classifyHostDescriptor(evidence, currentSid, kind, true);
}

function classifyHostDescriptor(
	evidence: WindowsAclDescriptorEvidence,
	currentSid: string,
	kind: "dir" | "file",
	ordinaryChild: boolean,
): PeerStorageReason | null {
	if (kind === "dir") {
		if (!evidence.isDirectory) return "unsafe-object";
	} else if (evidence.isDirectory || evidence.fileLength < 0) {
		return "unsafe-object";
	}
	if (evidence.isReparsePoint || evidence.parentIsReparsePoint || !evidence.parentExists) return "unsafe-object";
	if (!evidence.daclPresent || (!ordinaryChild && !evidence.daclProtected)) return "unsafe-permissions";
	if (evidence.aces.length === 0) return "unsafe-permissions";
	if (ordinaryChild ? !trustedSid(evidence.ownerSid, currentSid) : evidence.ownerSid !== currentSid) return "foreign-owner";
	if (!aclEnumerationIsComplete(evidence)) return "protection-unsupported";
	const required = kind === "dir" ? PRIVATE_DIRECTORY_REQUIRED_RIGHTS : PRIVATE_FILE_REQUIRED_RIGHTS;
	let accountRights = false;
	for (const ace of evidence.aces) {
		if (!isKnownAccessMask(ace.rights)) return "protection-unsupported";
		if (ace.aceType !== "allow") return "unsafe-permissions";
		if (!trustedSid(ace.sid, currentSid)) return "unsafe-permissions";
		if (ace.sid === currentSid
			&& (ace.propagate & PROPAGATE_INHERIT_ONLY) === 0
			&& rightsSatisfy(ace.rights, required)) accountRights = true;
	}
	return accountRights ? null : "unsafe-permissions";
}

/**
 * Eligibility of a *created* object for protection: it must still be the empty
 * object of the expected kind. This is not a creation receipt — the caller owns
 * the exclusive-create/inode proof — it only keeps a used, replaced, or
 * repurposed object from being re-ACL'd into looking newly protected.
 *
 * Ownership is deliberately not part of eligibility, and this predicate is never
 * a pass on its own: the private proof in {@link verifyPrivateAclEvidence} still
 * accepts only the current account as owner, which is what makes the helper's
 * created-object owner correction provable rather than assumed.
 */
export function verifyCreatedObjectEligibility(
	evidence: WindowsAclEvidence,
	kind: "dir" | "file",
): boolean {
	if (evidence.isReparsePoint) return false;
	if (kind === "dir") return evidence.isDirectory && evidence.entryCount === 0;
	return !evidence.isDirectory && evidence.fileLength === 0;
}

/**
 * Encode a helper request as pure ASCII JSON. Path data stays structured JSON —
 * nothing is interpolated into the fixed script and nothing reaches argv — but
 * every non-ASCII *code unit* is escaped, so the request means the same bytes
 * whatever input codepage the Windows console host would otherwise assume.
 *
 * The substitution deliberately runs on UTF-16 code units (no `u` flag): in
 * Unicode mode a supplementary character such as an emoji is one code point
 * beyond `\uffff` and would stay unescaped, leaving non-ASCII bytes to be
 * decoded under the console codepage. Escaping each surrogate separately yields
 * pure ASCII and still round-trips through `JSON.parse` (and PowerShell's
 * `ConvertFrom-Json`) to the exact original string.
 */
export function encodeWindowsHelperRequest(request: Record<string, unknown>): string | null {
	let plain: string;
	try {
		plain = JSON.stringify(request);
	} catch {
		return null;
	}
	if (plain.length === 0) return null;
	return plain.replace(/[\u007f-\uffff]/g, (character) =>
		`\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** A request path must be an absolute Windows path, independent of the host running this code. */
function isWindowsAbsolutePath(value: unknown): value is string {
	return typeof value === "string" && win32.isAbsolute(value);
}

/** One fixed-failure helper round trip; every failure path yields `null`. */
function runAclHelper(
	request: { op: "inspect" | "protect"; path: string; kind?: "dir" | "file" },
	probe: WindowsPeerStatePermissionProbe,
): { evidence: WindowsAclEvidence; currentSid: string } | null {
	const outcome = runAclHelperDetailed(request, probe);
	return outcome.ok ? { evidence: outcome.evidence, currentSid: outcome.currentSid } : null;
}

/** One helper round trip with a fixed refusal class; never a raw native diagnostic. */
type AclHelperOutcome =
	| ({ readonly ok: true } & AclHelperResult)
	| AclHelperFailure;
type AclHelperFailure = { readonly ok: false; readonly reason: PeerStorageReason; readonly created?: true };
const ARTIFACT_CREATED_PREFIX = "PRG_NATIVE_ARTIFACT_CREATED:";

type WireArtifactIdentity = { dev: string; ino: string };
type AclHelperRequest = {
	op: "inspect" | "protect" | "create" | "remove" | "create-child" | "remove-file" | "consume-file";
	path: string;
	kind?: "dir" | "file";
	artifact?: WireArtifactIdentity;
	file?: WireArtifactIdentity;
	name?: string;
};

function encodeArtifactIdentity(expected: WindowsPrivateArtifactIdentity): WireArtifactIdentity {
	if (typeof expected?.dev !== "bigint" || expected.dev <= 0n || typeof expected.ino !== "bigint" || expected.ino <= 0n) {
		refuseWindows("changed");
	}
	return { dev: String(expected.dev), ino: String(expected.ino) };
}

function isArtifactLeaf(name: string): boolean {
	return typeof name === "string" && name.length > 0 && name.length <= 255
		&& !/[\x00-\x1f<>:"/\\|?*]/u.test(name) && !name.endsWith(".") && !name.endsWith(" ");
}

function matchesNativeArtifactIdentity(identity: unknown, stat: WindowsPrivateArtifactIdentity): boolean {
	const native = identity as { ino?: unknown; volume?: unknown; wideVolume?: unknown } | undefined;
	return stat.dev > 0n && stat.ino > 0n && native?.ino === String(stat.ino)
		&& (native.volume === String(stat.dev) || native.wideVolume === String(stat.dev));
}

/** A fallback receipt for cleanup only, in the native helper's own identity units. */
function nativeArtifactCleanupIdentity(identity: unknown): WireArtifactIdentity | undefined {
	const native = identity as { ino?: unknown; volume?: unknown; wideVolume?: unknown } | undefined;
	const positive = (value: unknown): value is string => typeof value === "string" && /^[1-9][0-9]{0,19}$/u.test(value);
	if (!positive(native?.ino)) return undefined;
	const volume = positive(native.volume) ? native.volume : native.wideVolume;
	return positive(volume) ? { dev: volume, ino: native.ino } : undefined;
}

/**
 * The fixed helper exit classes: 4 means the object disappeared (the caller had
 * just observed it), 5 means a protect target is no longer the eligible created
 * object, 6 means the operating system refused access or an IO
 * failure occurred. Every other failure — a missing or failing interpreter,
 * malformed output, or unprovable evidence — is `protection-unsupported`.
 */
function refusalForHelperStatus(status: number | null): PeerStorageReason {
	if (status === 6) return "unreadable";
	// 4: the object is gone; 5: protect found it is no longer the empty created
	// object of the expected kind or owner. Both mean it changed under the caller.
	if (status === 4 || status === 5) return "changed";
	return "protection-unsupported";
}

function runAclHelperDetailed(
	request: AclHelperRequest,
	probe: WindowsPeerStatePermissionProbe,
): AclHelperOutcome {
	const child = runAclHelperChild(request, probe);
	if (!child.ok) return child;
	const parsed = parseHelperResponse(child.stdout);
	return parsed === null ? { ok: false, reason: "protection-unsupported", created: child.created } : { ok: true, ...parsed };
}

/** The awaited variant of {@link runAclHelperDetailed}: identical plan, identical parsing. */
async function runAclHelperDetailedAsync(
	request: AclHelperRequest,
	probe: WindowsPeerStatePermissionProbe,
): Promise<AclHelperOutcome> {
	const child = await runAclHelperChildAsync(request, probe);
	if (!child.ok) return child;
	const parsed = parseHelperResponse(child.stdout);
	return parsed === null ? { ok: false, reason: "protection-unsupported", created: child.created } : { ok: true, ...parsed };
}

/** The fixed launch plan both round trips share: executable, argv, and bounded options. */
type AclHelperChildPlan = {
	readonly executable: string;
	readonly args: readonly string[];
	readonly options: WindowsAclSpawnOptions;
};

/**
 * Everything about a helper round trip except the child itself, so the sync
 * and async paths cannot drift: request validation, trusted executable
 * resolution, pure-ASCII request encoding, fixed script selection, and the
 * fixed bounds. No child is launched here; the only IO is the trusted
 * interpreter lookup.
 */
function planAclHelperChild(
	request: AclHelperRequest,
	probe: WindowsPeerStatePermissionProbe,
): { readonly ok: true; readonly plan: AclHelperChildPlan } | AclHelperFailure {
	const unsupported: AclHelperFailure = { ok: false, reason: "protection-unsupported" };
	if (typeof request.path !== "string" || request.path.length === 0) return { ok: false, reason: "unsafe-object" };
	if (request.path.length > ACL_HELPER_MAX_PATH_LENGTH || !isWindowsAbsolutePath(request.path)) {
		return { ok: false, reason: "unsafe-object" };
	}
	const executable = (probe.resolveExecutable ?? resolveTrustedSystemPowerShell)();
	if (typeof executable !== "string" || executable.length === 0 || !isAbsolute(executable)) return unsupported;
	const input = encodeWindowsHelperRequest({ v: ACL_HELPER_PROTOCOL, ...request });
	if (input === null || input.length > 8192) return unsupported;
	return {
		ok: true,
		plan: {
			executable,
			args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand",
				request.artifact === undefined && request.op !== "create" ? ACL_HELPER_ENCODED_COMMAND : NATIVE_ARTIFACT_ACL_ENCODED_COMMAND],
			options: {
				input,
				timeoutMs: ACL_HELPER_TIMEOUT_MS,
				maxBufferBytes: ACL_HELPER_MAX_OUTPUT_BYTES,
				// A trusted working directory: the interpreter's own system folder,
				// never the caller's (possibly account-writable) cwd.
				cwd: dirname(executable),
				env: { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: "1" },
			},
		},
	};
}

/**
 * The fixed post-child mapping both round trips share: created-prefix
 * detection, exit-class refusal mapping, and created-prefix stripping. A
 * missing or malformed child result is the same fixed refusal either way.
 */
function finishAclHelperChild(request: AclHelperRequest, child: WindowsAclChildResult | null | undefined):
	| { readonly ok: true; readonly stdout: string; readonly created?: true }
	| AclHelperFailure {
	const unsupported: AclHelperFailure = { ok: false, reason: "protection-unsupported" };
	if (child === null || typeof child !== "object") return unsupported;
	const created = (request.op === "create" || request.op === "create-child")
		&& typeof child.stdout === "string" && child.stdout.startsWith(ARTIFACT_CREATED_PREFIX)
		? true as const : undefined;
	if (child.status !== 0) return { ok: false, reason: refusalForHelperStatus(child.status), created };
	return { ok: true, stdout: created ? child.stdout.slice(ARTIFACT_CREATED_PREFIX.length) : child.stdout, created };
}

function runAclHelperChild(request: AclHelperRequest, probe: WindowsPeerStatePermissionProbe):
	| { readonly ok: true; readonly stdout: string; readonly created?: true }
	| AclHelperFailure {
	const planned = planAclHelperChild(request, probe);
	if (!planned.ok) return planned;
	try {
		const child = (probe.execute ?? productionWindowsAclExecutor)(
			planned.plan.executable,
			planned.plan.args,
			planned.plan.options,
		);
		return finishAclHelperChild(request, child);
	} catch {
		// No spawn, no output, or an interpreter error: fixed refusal only.
		return { ok: false, reason: "protection-unsupported" };
	}
}

/**
 * The awaited variant of {@link runAclHelperChild}: the identical plan and the
 * identical mapping, with only the child round trip awaited. A rejecting seam
 * is still the same fixed refusal; no raw diagnostic escapes.
 */
async function runAclHelperChildAsync(request: AclHelperRequest, probe: WindowsPeerStatePermissionProbe):
	Promise<{ readonly ok: true; readonly stdout: string; readonly created?: true } | AclHelperFailure> {
	const planned = planAclHelperChild(request, probe);
	if (!planned.ok) return planned;
	try {
		const child = await (probe.executeAsync ?? productionWindowsAclExecutorAsync)(
			planned.plan.executable,
			planned.plan.args,
			planned.plan.options,
		);
		return finishAclHelperChild(request, child);
	} catch {
		return { ok: false, reason: "protection-unsupported" };
	}
}

/**
 * Read-only observation of one object's real security descriptor, for native
 * acceptance evidence. It never mutates anything and returns `null` whenever
 * nothing is provable; no raw native diagnostic is ever returned.
 */
export function inspectPeerStateAcl(
	target: string,
	probe: WindowsPeerStatePermissionProbe = {},
): { evidence: WindowsAclEvidence; currentSid: string } | null {
	return runAclHelper({ op: "inspect", path: target }, probe);
}

/** The fixed Windows refusal, carrying one fixed reason (see `peer-storage-diagnostics.ts`). */
function refuseWindows(reason: PeerStorageReason, scope: PeerStorageScope = "target"): never {
	throw withPeerStorageDiagnostic(peerError("TRUST_STORE_FAILED"), reason, null, scope);
}

/**
 * Windows policy built on the fixed trusted helper. Every method performs its
 * own real descriptor inspection; nothing is cached, assumed, or inferred from
 * mode bits, and no failure ever repairs an existing object.
 */
export function createWindowsPeerStatePermissions(
	probe: WindowsPeerStatePermissionProbe = {},
): PeerStatePermissionPolicy {
	const inspect = (path: string): AclHelperOutcome => runAclHelperDetailed({ op: "inspect", path }, probe);

	const assertFromEvidence = (
		path: string,
		classify: (evidence: WindowsAclEvidence, currentSid: string) => PeerStorageReason | null,
		scope: PeerStorageScope = "target",
	): void => {
		const observed = inspect(path);
		// No helper evidence: the object was unreadable (access/IO), vanished, or
		// the trusted helper is unavailable or could not prove anything — each a
		// distinct fixed reason.
		if (!observed.ok) refuseWindows(observed.reason, scope);
		const reason = classify(observed.evidence, observed.currentSid);
		if (reason !== null) refuseWindows(reason, scope);
	};

	/**
	 * Apply the private DACL, then prove the descriptor the helper actually left
	 * behind: the object must now be owned by this exact account, carry a protected
	 * private DACL, and still be the empty object of the expected kind. A created
	 * object whose default owner was the built-in Administrators alias is accepted
	 * only once that owner correction is visible in this post-protection evidence;
	 * any other owner, or a correction that did not land, is the fixed refusal, and
	 * the caller writes no private byte until this returns.
	 */
	const protect = (path: string, kind: "dir" | "file"): void => {
		const observed = runAclHelperDetailed({ op: "protect", path, kind }, probe);
		if (!observed.ok) refuseWindows(observed.reason);
		const reason = classifyPrivateAclEvidence(observed.evidence, observed.currentSid, kind);
		if (reason !== null) refuseWindows(reason);
		if (!verifyCreatedObjectEligibility(observed.evidence, kind)) refuseWindows("changed");
	};
	const exactArtifact = (op: "inspect" | "protect", path: string, kind: "dir" | "file", expected: WindowsPrivateArtifactIdentity): void => {
		const observed = runAclHelperDetailed({ op, path, kind, artifact: encodeArtifactIdentity(expected) }, probe);
		if (!observed.ok) refuseWindows(observed.reason);
		const reason = classifyPrivateDescriptorEvidence(observed.evidence, observed.currentSid, kind);
		if (reason !== null) refuseWindows(reason);
		if (op === "protect" && !verifyCreatedObjectEligibility(observed.evidence, kind)) refuseWindows("changed");
	};
	const refuseCreated = (path: string, cleanup: AclHelperRequest | undefined, reason: PeerStorageReason): never => {
		if (cleanup !== undefined && runAclHelperChild(cleanup, probe).ok) refuseWindows(reason);
		throw new WindowsArtifactCreatedButUnverifiedError(path);
	};
	/** The awaited variant of {@link refuseCreated}: identical cleanup attempt, identical error. */
	const refuseCreatedAsync = async (path: string, cleanup: AclHelperRequest | undefined, reason: PeerStorageReason): Promise<never> => {
		if (cleanup !== undefined && (await runAclHelperChildAsync(cleanup, probe)).ok) refuseWindows(reason);
		throw new WindowsArtifactCreatedButUnverifiedError(path);
	};
	const inspectAsync = (path: string): Promise<AclHelperOutcome> => runAclHelperDetailedAsync({ op: "inspect", path }, probe);
	const assertFromEvidenceAsync = async (
		path: string,
		classify: (evidence: WindowsAclEvidence, currentSid: string) => PeerStorageReason | null,
		scope: PeerStorageScope = "target",
	): Promise<void> => {
		const observed = await inspectAsync(path);
		if (!observed.ok) refuseWindows(observed.reason, scope);
		const reason = classify(observed.evidence, observed.currentSid);
		if (reason !== null) refuseWindows(reason, scope);
	};
	const exactArtifactAsync = async (op: "inspect" | "protect", path: string, kind: "dir" | "file", expected: WindowsPrivateArtifactIdentity): Promise<void> => {
		const observed = await runAclHelperDetailedAsync({ op, path, kind, artifact: encodeArtifactIdentity(expected) }, probe);
		if (!observed.ok) refuseWindows(observed.reason);
		const reason = classifyPrivateDescriptorEvidence(observed.evidence, observed.currentSid, kind);
		if (reason !== null) refuseWindows(reason);
		if (op === "protect" && !verifyCreatedObjectEligibility(observed.evidence, kind)) refuseWindows("changed");
	};
	/** The created-directory cleanup request, only when the helper reported a usable native identity. */
	const directoryCleanupRequest = (path: string, identity: unknown): AclHelperRequest | undefined => {
		const cleanupIdentity = nativeArtifactCleanupIdentity(identity);
		return cleanupIdentity === undefined ? undefined
			: { op: "remove", path, kind: "dir", artifact: cleanupIdentity };
	};
	/** The created-directory receipt, only when lstat still proves this exact account-created directory. */
	const createdDirectoryReceipt = (path: string, identity: unknown): WindowsPrivateArtifactIdentity | undefined => {
		try {
			const stat = lstatSync(path, { bigint: true });
			if (stat.isDirectory() && !stat.isSymbolicLink() && matchesNativeArtifactIdentity(identity, stat)) {
				return { dev: stat.dev, ino: stat.ino };
			}
		} catch { /* Never mutate an unverified replacement. */ }
		return undefined;
	};
	/**
	 * Open the just-created child file only after the native creation receipt
	 * still matches: lstat must show a regular file with one link and no bytes
	 * matching the helper identity, then the file is reopened for Node without
	 * create, truncate, or a write and re-proven by fstat. `attemptCleanup`
	 * reports whether the caller's child-cleanup request may still be issued:
	 * only a failed descriptor close refuses it.
	 */
	const openVerifiedChildFile = (childPath: string, createdIdentity: unknown):
		| { readonly ok: true; readonly fd: number }
		| { readonly ok: false; readonly attemptCleanup: boolean } => {
		let fd: number | undefined;
		try {
			const entry = lstatSync(childPath, { bigint: true });
			if (!entry.isFile() || entry.nlink !== 1n || entry.size !== 0n || !matchesNativeArtifactIdentity(createdIdentity, entry)) {
				refuseWindows("changed");
			}
			// Reopen for Node without create, truncate, or a write. The caller
			// gets the descriptor only after matching the native creation receipt.
			fd = openSync(childPath, "r+");
			const stat = fstatSync(fd, { bigint: true });
			if (!stat.isFile() || stat.nlink !== 1n || stat.size !== 0n || stat.dev !== entry.dev || stat.ino !== entry.ino) {
				refuseWindows("changed");
			}
			const opened = fd;
			fd = undefined;
			return { ok: true, fd: opened };
		} catch {
			if (fd !== undefined) {
				try { closeSync(fd); } catch { return { ok: false, attemptCleanup: false }; }
			}
			return { ok: false, attemptCleanup: true };
		}
	};
	/**
	 * The frozen receipt for a verified created artifact directory. Every method
	 * exists in sync and awaited form; each pair performs the identical checks
	 * in the identical order and differs only in awaiting the helper round trip.
	 */
	const buildArtifactReceipt = (path: string, receipt: WindowsPrivateArtifactIdentity): WindowsPrivateArtifactDirectoryAsyncReceipt => {
		const artifact = encodeArtifactIdentity(receipt);
		const childCleanupRequest = (name: string, identity: unknown): AclHelperRequest | undefined => {
			const childIdentity = nativeArtifactCleanupIdentity(identity);
			return childIdentity === undefined ? undefined
				: { op: "remove-file", path, kind: "dir", artifact, name, file: childIdentity };
		};
		const createPrivateFile = (name: string): number => {
			if (!/^[a-z][a-z0-9-]{0,79}\.json$/u.test(name) || !name.endsWith(".json")) refuseWindows("unsafe-object");
			const created = runAclHelperDetailed({ op: "create-child", path, kind: "dir", artifact, name }, probe);
			const childPath = win32.join(path, name);
			if (!created.ok) {
				if (created.created) return refuseCreated(childPath, undefined, created.reason);
				refuseWindows(created.reason);
			}
			const childCleanup = childCleanupRequest(name, created.identity);
			const refusal = classifyPrivateDescriptorEvidence(created.evidence, created.currentSid, "file");
			if (refusal !== null) return refuseCreated(childPath, childCleanup, refusal);
			const opened = openVerifiedChildFile(childPath, created.identity);
			if (!opened.ok) return opened.attemptCleanup ? refuseCreated(childPath, childCleanup, "changed") : refuseCreated(childPath, undefined, "changed");
			return opened.fd;
		};
		const createPrivateFileAsync = async (name: string): Promise<number> => {
			if (!/^[a-z][a-z0-9-]{0,79}\.json$/u.test(name) || !name.endsWith(".json")) refuseWindows("unsafe-object");
			const created = await runAclHelperDetailedAsync({ op: "create-child", path, kind: "dir", artifact, name }, probe);
			const childPath = win32.join(path, name);
			if (!created.ok) {
				if (created.created) return refuseCreatedAsync(childPath, undefined, created.reason);
				refuseWindows(created.reason);
			}
			const childCleanup = childCleanupRequest(name, created.identity);
			const refusal = classifyPrivateDescriptorEvidence(created.evidence, created.currentSid, "file");
			if (refusal !== null) return refuseCreatedAsync(childPath, childCleanup, refusal);
			const opened = openVerifiedChildFile(childPath, created.identity);
			if (!opened.ok) return opened.attemptCleanup ? refuseCreatedAsync(childPath, childCleanup, "changed") : refuseCreatedAsync(childPath, undefined, "changed");
			return opened.fd;
		};
		return Object.freeze({
			path,
			...receipt,
			createPrivateFile,
			createPrivateFileAsync,
			removeFile(name: string, expected: WindowsPrivateArtifactIdentity): void {
				if (!isArtifactLeaf(name)) refuseWindows("unsafe-object");
				const removed = runAclHelperChild({ op: "remove-file", path, kind: "dir", artifact, name, file: encodeArtifactIdentity(expected) }, probe);
				if (!removed.ok) refuseWindows(removed.reason);
			},
			async removeFileAsync(name: string, expected: WindowsPrivateArtifactIdentity): Promise<void> {
				if (!isArtifactLeaf(name)) refuseWindows("unsafe-object");
				const removed = await runAclHelperChildAsync({ op: "remove-file", path, kind: "dir", artifact, name, file: encodeArtifactIdentity(expected) }, probe);
				if (!removed.ok) refuseWindows(removed.reason);
			},
			removeEmpty(): void {
				const removed = runAclHelperChild({ op: "remove", path, kind: "dir", artifact }, probe);
				if (!removed.ok) refuseWindows(removed.reason);
			},
			async removeEmptyAsync(): Promise<void> {
				const removed = await runAclHelperChildAsync({ op: "remove", path, kind: "dir", artifact }, probe);
				if (!removed.ok) refuseWindows(removed.reason);
			},
		});
	};

	return {
		createPrivateArtifactDirectory(prefix) {
			const path = `${prefix}${randomUUID()}`;
			const observed = runAclHelperDetailed({ op: "create", path, kind: "dir" }, probe);
			if (!observed.ok) {
				if (observed.created) return refuseCreated(path, undefined, observed.reason);
				refuseWindows(observed.reason);
			}
			const cleanup = directoryCleanupRequest(path, observed.identity);
			const reason = classifyPrivateDescriptorEvidence(observed.evidence, observed.currentSid, "dir");
			if (reason !== null) return refuseCreated(path, cleanup, reason);
			const receipt = createdDirectoryReceipt(path, observed.identity);
			if (receipt === undefined) return refuseCreated(path, cleanup, "changed");
			return buildArtifactReceipt(path, receipt);
		},
		createPrivateArtifactDirectoryAsync: async (prefix: string) => {
			const path = `${prefix}${randomUUID()}`;
			const observed = await runAclHelperDetailedAsync({ op: "create", path, kind: "dir" }, probe);
			if (!observed.ok) {
				if (observed.created) return refuseCreatedAsync(path, undefined, observed.reason);
				refuseWindows(observed.reason);
			}
			const cleanup = directoryCleanupRequest(path, observed.identity);
			const reason = classifyPrivateDescriptorEvidence(observed.evidence, observed.currentSid, "dir");
			if (reason !== null) return refuseCreatedAsync(path, cleanup, reason);
			const receipt = createdDirectoryReceipt(path, observed.identity);
			if (receipt === undefined) return refuseCreatedAsync(path, cleanup, "changed");
			return buildArtifactReceipt(path, receipt);
		},
		assertOwnerControlledDirectory(path) {
			assertFromEvidence(path, classifyOwnerControlledAclEvidence);
		},
		assertReplacementProtectedAncestor(path) {
			assertFromEvidence(path, classifyReplacementProtectedAncestorAclEvidence);
		},
		assertProtectedExecutable(path) {
			assertFromEvidence(path, classifyProtectedExecutableAclEvidence);
		},
		assertPrivateDirectory(path) {
			assertFromEvidence(path, (evidence, currentSid) => classifyPrivateAclEvidence(evidence, currentSid, "dir"));
		},
		assertPrivateFile(path) {
			assertFromEvidence(path, (evidence, currentSid) => classifyPrivateAclEvidence(evidence, currentSid, "file"));
		},
		protectCreatedDirectory(path) {
			// Parent first: an unsafe parent leaves an untrusted write, delete, or
			// change-permissions window across protection, so it is refused whole.
			// The child itself is never touched, and no secret may be written until
			// the verification below proves the private DACL was really established.
			const parent = parentPath(path);
			assertFromEvidence(parent, classifyOwnerControlledAclEvidence, "parent");
			protect(path, "dir");
		},
		protectCreatedArtifactDirectory(path, expected) {
			exactArtifact("protect", path, "dir", expected);
		},
		protectCreatedArtifactFile(path, expected) {
			exactArtifact("protect", path, "file", expected);
		},
		assertPrivateArtifactDirectory(path, expected) {
			exactArtifact("inspect", path, "dir", expected);
		},
		assertPrivateArtifactFile(path, expected) {
			exactArtifact("inspect", path, "file", expected);
		},
		protectCreatedArtifactDirectoryAsync(path, expected) {
			return exactArtifactAsync("protect", path, "dir", expected);
		},
		protectCreatedArtifactFileAsync(path, expected) {
			return exactArtifactAsync("protect", path, "file", expected);
		},
		assertPrivateArtifactDirectoryAsync(path, expected) {
			return exactArtifactAsync("inspect", path, "dir", expected);
		},
		assertPrivateArtifactFileAsync(path, expected) {
			return exactArtifactAsync("inspect", path, "file", expected);
		},
		assertProtectedExecutableAsync(path) {
			return assertFromEvidenceAsync(path, classifyProtectedExecutableAclEvidence);
		},
		consumePrivateArtifactFile(path, root, file) {
			const name = win32.basename(path);
			if (!isArtifactLeaf(name)) return false;
			try {
				return runAclHelperChild({ op: "consume-file", path: win32.dirname(path), kind: "dir", name,
					artifact: encodeArtifactIdentity(root), file: encodeArtifactIdentity(file) }, probe).ok;
			} catch {
				return false;
			}
		},
		protectCreatedFile(path) {
			const parent = parentPath(path);
			assertFromEvidence(parent, (evidence, currentSid) => classifyPrivateAclEvidence(evidence, currentSid, "dir"), "parent");
			protect(path, "file");
		},
	};
}

/**
 * The real parent directory of an absolute Windows path, as a path the helper
 * resolves the same way.
 *
 * `C:\peers` belongs to `C:\`, not to `C:`: a bare drive letter is a
 * drive-*relative* path that `DirectoryInfo` resolves against the child's own
 * working directory, so deriving `C:` here would inspect (or re-ACL) a
 * different object than the caller's parent. A drive root, a UNC share root, and
 * a root-relative path have no parent this module can prove, so they refuse.
 */
function parentPath(target: string): string {
	if (!isWindowsAbsolutePath(target)) refuseWindows("unsafe-object", "parent");
	const trimmed = target.replace(/[\\/]+$/u, "");
	if (trimmed.replace(/^[\\/]+/u, "").length === 0) refuseWindows("unsafe-object", "parent");
	const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	if (index < 0) refuseWindows("unsafe-object", "parent");
	const candidate = trimmed.slice(0, index);
	// A bare drive letter is drive-relative; the real parent of `C:\peers` is `C:\`.
	if (/^[A-Za-z]:$/u.test(candidate)) return `${candidate}\\`;
	if (candidate.length === 0) refuseWindows("unsafe-object", "parent");
	// `\\server` on its own is not a share root, so nothing above it is provable.
	if (/^[\\/]{2}/u.test(candidate) && !/[\\/]/u.test(candidate.replace(/^[\\/]+/u, ""))) {
		refuseWindows("unsafe-object", "parent");
	}
	return candidate;
}
