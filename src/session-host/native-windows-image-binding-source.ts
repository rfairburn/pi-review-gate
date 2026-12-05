/**
 * #911/#912 (Windows slice): the SHARED, audited Windows PowerShell 5.1 source
 * fragments and pin grammar that bind one exact running process instance to
 * one exact held image file object through
 * `NtQueryInformationProcess(ProcessImageFileMapping = 44)`.
 *
 * ## Why a shared component
 *
 * Two inert helpers need the very same kernel-attested binding: the
 * query-only class-44 image prover and the borrowed
 * inbox transport (the inert one-write borrowed-daemon helper), which
 * must hold that binding while it attributes a pipe server and makes one
 * bounded write. Copying the source, or deriving one helper by rewriting the
 * other's rendered text at runtime, would let the two drift apart silently.
 * Instead each helper is COMPOSED, at module load, from these fixed fragments
 * plus its own fixed preamble and tail; the only runtime rendering is the
 * existing single-pass decimal/base64 placeholder substitution.
 *
 * The composition is byte-for-byte the query-only prover's previous source
 * (pinned by its SHA in the tests), so moving the text here changed no
 * behaviour of that primitive.
 *
 * ## Contract each fragment assumes (provided by the composing helper)
 *
 * - `$ErrorActionPreference='Stop'`, `$Z=[IntPtr]::Zero`, `$Clock` / `$Budget`;
 * - `$Owned`, a `List[IntPtr]` of every handle the helper must release;
 * - `ImRefuse <stage>` (release and emit one closed refusal, then exit) and
 *   `ImDeadline` (refuse `deadline` once the helper budget has elapsed);
 * - the interop prologue/epilogue run inside the helper's own
 *   `try{...}catch{ImRefuse 'interop-define'}`, and a helper may add its own
 *   `ImDef $TK ...` lines between them (never a different access mask).
 *
 * After {@link WINDOWS_IMAGE_BINDING_PS_HOLD} the helper holds, in `$Owned`:
 * `$Hp` (the pinned process, `PROCESS_QUERY_INFORMATION | SYNCHRONIZE` only),
 * every ancestor directory and `$Hf` (the image, `FILE_EXECUTE | SYNCHRONIZE |
 * FILE_READ_ATTRIBUTES`, READ-only sharing, never following a reparse point),
 * and class 44 returned exact `STATUS_SUCCESS` for THAT held `$Hf`.
 *
 * ## Inert
 *
 * Pure strings and a pure parser: nothing here spawns, opens, or calls native
 * code. No product path imports it.
 */
import { windowsClaudeTranscriptAncestors } from "./native-windows-claude-transcript-reader";

/** The measured `PROCESSINFOCLASS` value (`ProcessImageFileMapping`). */
export const WINDOWS_IMAGE_BINDING_CLASS = 44;

const I64_MAX = 0x7fff_ffff_ffff_ffffn;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const U32_MAX = 0xffff_ffffn;
/** FILETIME ticks (100 ns since 1601) at the Unix epoch. */
const UNIX_EPOCH_TICKS = 116_444_736_000_000_000n;

/* ------------------------------------------------------------------- pin */

/**
 * The pinned identity: the exact process instance (PID plus kernel creation
 * FILETIME) and the trusted image with its libuv-shaped fingerprint (Node
 * `fs.stat(..., { bigint: true })` on Windows: `dev` is the 32-bit volume
 * serial, `ino` the 64-bit file index, `mtimeNs` / `ctimeNs` the last-write /
 * change FILETIMEs in Unix nanoseconds) and its creation FILETIME. Every field
 * is a canonical decimal string.
 */
export interface WindowsImageBindingPin {
  readonly pid: string;
  readonly createdTicks: string;
  readonly imagePath: string;
  readonly imageDev: string;
  readonly imageIno: string;
  readonly imageSize: string;
  readonly imageMtimeNs: string;
  readonly imageCtimeNs: string;
  readonly imageBirthTicks: string;
}

/** The only accepted pin keys. */
export const WINDOWS_IMAGE_BINDING_PIN_FIELDS = Object.freeze([
  "pid",
  "createdTicks",
  "imagePath",
  "imageDev",
  "imageIno",
  "imageSize",
  "imageMtimeNs",
  "imageCtimeNs",
  "imageBirthTicks",
] as const satisfies readonly (keyof WindowsImageBindingPin)[]);

/** The helper's exact expectations, derived from a validated pin. */
export interface WindowsImageBindingExpectation {
  readonly pid: string;
  readonly createdTicks: string;
  readonly imagePath: string;
  /** The drive root and every ancestor directory, drive root first. */
  readonly imageAncestors: readonly string[];
  readonly volumeSerial: string;
  readonly fileIndex: string;
  readonly size: string;
  readonly birthTicks: string;
  readonly lastWriteTicks: string;
  readonly changeTicks: string;
}

const PID = /^[1-9][0-9]{0,9}$/u;
const TICKS = /^[1-9][0-9]{0,18}$/u;
const DECIMAL = /^(?:0|[1-9][0-9]{0,19})$/u;

function unixNsToTicks(ns: string): string | null {
  if (!TICKS.test(ns)) return null;
  const value = BigInt(ns);
  if (value % 100n !== 0n) return null;
  const ticks = value / 100n + UNIX_EPOCH_TICKS;
  return ticks <= I64_MAX ? String(ticks) : null;
}

/**
 * Validate one pin completely, with no coercion and no default: exactly the
 * nine own enumerable string data properties, each in its exact grammar. The
 * returned pin is the frozen validated snapshot with its derived helper
 * expectations; `null` refuses. Never throws.
 */
export function parseWindowsImageBindingPin(
  value: unknown,
): { readonly pin: WindowsImageBindingPin; readonly expect: WindowsImageBindingExpectation } | null {
  if (typeof value !== "object" || value === null) return null;
  const record: Record<string, string> = Object.create(null);
  try {
    // Inside the guard: `Array.isArray` throws for a revoked proxy.
    if (Array.isArray(value)) return null;
    if (Reflect.ownKeys(value).length !== WINDOWS_IMAGE_BINDING_PIN_FIELDS.length) return null;
    for (const field of WINDOWS_IMAGE_BINDING_PIN_FIELDS) {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "string") return null;
      record[field] = descriptor.value;
    }
  } catch {
    return null;
  }
  const pin = record as unknown as WindowsImageBindingPin;
  if (!PID.test(pin.pid) || Number(pin.pid) > 2_147_483_647) return null;
  if (!TICKS.test(pin.createdTicks) || BigInt(pin.createdTicks) > I64_MAX) return null;
  const imageAncestors = windowsClaudeTranscriptAncestors(pin.imagePath);
  if (imageAncestors === null || !/\.exe$/iu.test(pin.imagePath)) return null;
  if (!DECIMAL.test(pin.imageDev) || BigInt(pin.imageDev) > U32_MAX) return null;
  if (!DECIMAL.test(pin.imageIno) || BigInt(pin.imageIno) > U64_MAX || pin.imageIno === "0") return null;
  if (!DECIMAL.test(pin.imageSize) || BigInt(pin.imageSize) > I64_MAX || pin.imageSize === "0") return null;
  if (!TICKS.test(pin.imageBirthTicks) || BigInt(pin.imageBirthTicks) > I64_MAX) return null;
  // The image must be able to predate the process it is claimed to back.
  if (BigInt(pin.imageBirthTicks) > BigInt(pin.createdTicks)) return null;
  const lastWriteTicks = unixNsToTicks(pin.imageMtimeNs);
  const changeTicks = unixNsToTicks(pin.imageCtimeNs);
  if (lastWriteTicks === null || changeTicks === null) return null;
  return {
    pin: Object.freeze({ ...record }) as unknown as WindowsImageBindingPin,
    expect: Object.freeze({
      pid: pin.pid,
      createdTicks: pin.createdTicks,
      imagePath: pin.imagePath,
      imageAncestors,
      volumeSerial: pin.imageDev,
      fileIndex: pin.imageIno,
      size: pin.imageSize,
      birthTicks: pin.imageBirthTicks,
      lastWriteTicks,
      changeTicks,
    }),
  };
}

/**
 * The placeholder values {@link WINDOWS_IMAGE_BINDING_PS_HOLD} needs, from one
 * validated expectation: decimals compared ordinally and paths as base64
 * UTF-16LE (a path never appears as text in any source).
 */
export function windowsImageBindingHoldValues(expect: WindowsImageBindingExpectation): Readonly<Record<string, string>> {
  return Object.freeze({
    CLASS: String(WINDOWS_IMAGE_BINDING_CLASS),
    PID: expect.pid,
    CREATED: expect.createdTicks,
    PATH: Buffer.from(expect.imagePath, "utf16le").toString("base64"),
    ANCESTORS: expect.imageAncestors.map((dir) => `'${Buffer.from(dir, "utf16le").toString("base64")}'`).join(","),
    EXP_V: expect.volumeSerial,
    EXP_I: expect.fileIndex,
    EXP_S: expect.size,
    EXP_B: expect.birthTicks,
    EXP_M: expect.lastWriteTicks,
    EXP_C: expect.changeTicks,
  });
}

/* ------------------------------------------------------------- rendering */

/** Single-pass placeholder substitution; an unknown or unused placeholder is a bug. */
export function renderWindowsImageBindingTemplate(template: string, values: Readonly<Record<string, string>>): string {
  const used = new Set<string>();
  const out = template.replace(/__([A-Z0-9_]+)__/gu, (match, key: string) => {
    const value = Object.hasOwn(values, key) ? values[key] : undefined;
    if (value === undefined) throw new Error(`unbound placeholder ${match}`);
    used.add(key);
    return value;
  });
  for (const key of Object.keys(values)) {
    if (!used.has(key)) throw new Error(`unused placeholder value ${key}`);
  }
  return out.trim();
}

/* ------------------------------------------------------------- fragments */

/**
 * Pure helper functions: base64 UTF-16 decode, NUL-terminated wide bytes, the
 * held file's fingerprint and normalized final path, the pin comparison, the
 * process creation FILETIME, and the ONLY wait on the target — a zero-timeout
 * state check.
 */
export const WINDOWS_IMAGE_BINDING_PS_HELPERS = String.raw`
function ImS([string]$s){[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($s))}
function ImW([string]$s){,([Text.Encoding]::Unicode.GetBytes($s+[char]0))}
function ImU64([byte[]]$b,[int]$hi,[int]$lo){[string](([uint64][BitConverter]::ToUInt32($b,$hi) -shl 32) -bor [uint64][BitConverter]::ToUInt32($b,$lo))}
function ImFile([IntPtr]$h){try{$b=[byte[]]::new(52);if(-not $K::GetFileInformationByHandle($h,$b)){return $null};$x=[byte[]]::new(40);if(-not $K::GetFileInformationByHandleEx($h,0,$x,40)){return $null};@{A=[BitConverter]::ToUInt32($b,0);B=[string][BitConverter]::ToInt64($b,4);M=[string][BitConverter]::ToInt64($b,20);V=[string][BitConverter]::ToUInt32($b,28);S=(ImU64 $b 32 36);I=(ImU64 $b 44 48);C=[string][BitConverter]::ToInt64($x,24)}}catch{return $null}}
function ImFinal([IntPtr]$h){try{$nb=[byte[]]::new(2048);$len=$K::GetFinalPathNameByHandleW($h,$nb,1024,0);if($len -le 0 -or $len -ge 1024){return $null};[Text.Encoding]::Unicode.GetString($nb,0,$len*2)}catch{return $null}}
function ImPinned($f){$null -ne $f -and ($f.A -band 0x450) -eq 0 -and $f.V -ceq $ExpV -and $f.I -ceq $ExpI -and $f.S -ceq $ExpS -and $f.B -ceq $ExpB -and $f.M -ceq $ExpM -and $f.C -ceq $ExpC}
function ImCreated([IntPtr]$h){$c=[long[]]::new(1);$e=[long[]]::new(1);$kt=[long[]]::new(1);$u=[long[]]::new(1);if(-not $K::GetProcessTimes($h,$c,$e,$kt,$u)){return $null};[string]$c[0]}
function ImLive([IntPtr]$h){$K::WaitForSingleObject($h,0) -eq 0x102}
`.trim();

/** The measured ABI: 64-bit Windows PowerShell 5 on a 64-bit OS (an 8-byte handle buffer). */
export const WINDOWS_IMAGE_BINDING_PS_PLATFORM = String.raw`
if($PSVersionTable.PSVersion.Major -ne 5){ImRefuse 'ps-version'}
if([IntPtr]::Size -ne 8 -or -not [Environment]::Is64BitOperatingSystem -or -not [Environment]::Is64BitProcess){ImRefuse 'bitness'}
`.trim();

/**
 * The in-memory (Reflection.Emit) kernel32 table every binding helper needs,
 * up to but excluding `$K=$TK.CreateType()`. A composing helper may append its
 * own `ImDef $TK 'kernel32.dll' ...` lines after this prologue.
 */
export const WINDOWS_IMAGE_BINDING_PS_INTEROP_PROLOGUE = String.raw`
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgIm'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$Mod=$Asm.DefineDynamicModule('PrgIm')
$DI=[Runtime.InteropServices.DllImportAttribute]
$DC=$DI.GetConstructor([Type[]]@([string]))
$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
function ImDef($tb,[string]$dll,[string]$name,[Type]$ret,[Type[]]$parms){$mb=$tb.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@($dll),$DF,[object[]]@($true,$name)))}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TL=[long[]]
$TK=$Mod.DefineType('PrgImK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
ImDef $TK 'kernel32.dll' 'OpenProcess' $TI @($TN,$TF,$TN)
ImDef $TK 'kernel32.dll' 'GetProcessId' $TN @($TI)
ImDef $TK 'kernel32.dll' 'GetProcessTimes' $TF @($TI,$TL,$TL,$TL,$TL)
ImDef $TK 'kernel32.dll' 'WaitForSingleObject' $TN @($TI,$TN)
ImDef $TK 'kernel32.dll' 'CreateFileW' $TI @($TY,$TN,$TN,$TI,$TN,$TN,$TI)
ImDef $TK 'kernel32.dll' 'GetDriveTypeW' $TN @($TY)
ImDef $TK 'kernel32.dll' 'GetFileType' $TN @($TI)
ImDef $TK 'kernel32.dll' 'GetFileInformationByHandle' $TF @($TI,$TY)
ImDef $TK 'kernel32.dll' 'GetFileInformationByHandleEx' $TF @($TI,$TN,$TY,$TN)
ImDef $TK 'kernel32.dll' 'GetFinalPathNameByHandleW' $TN @($TI,$TY,$TN,$TN)
ImDef $TK 'kernel32.dll' 'CloseHandle' $TF @($TI)
`.trim();

/** Closes the kernel32 table and defines the one ntdll entry point (class 44 only). */
export const WINDOWS_IMAGE_BINDING_PS_INTEROP_EPILOGUE = String.raw`
$K=$TK.CreateType()
$TQ=$Mod.DefineType('PrgImN',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
ImDef $TQ 'ntdll.dll' 'NtQueryInformationProcess' $TN @($TI,$TN,[IntPtr[]],$TN,$TI)
$N=$TQ.CreateType()
`.trim();

/**
 * The binding itself, inside the helper's budget: open the pinned PID
 * query-only and require that exact live instance; hold every ancestor from a
 * local drive root down without crossing a reparse point; hold the pinned
 * image (READ-only sharing, no reparse) and require its exact name, volume,
 * and fingerprint; then ask class 44 with THAT held file handle. Only exact
 * `STATUS_SUCCESS` falls through; the measured `STATUS_UNSUCCESSFUL` is
 * `image-unbound` and every other status `image-query`.
 */
export const WINDOWS_IMAGE_BINDING_PS_HOLD = String.raw`
$Pid0=[int]'__PID__';$ExpCreated='__CREATED__';$Path=ImS '__PATH__';$Anc=@(__ANCESTORS__)
$ExpV='__EXP_V__';$ExpI='__EXP_I__';$ExpS='__EXP_S__';$ExpB='__EXP_B__';$ExpM='__EXP_M__';$ExpC='__EXP_C__'
ImDeadline
$Hp=$K::OpenProcess(0x00100400,$false,$Pid0)
if($Hp -eq $Z){ImRefuse 'process-open'};$Owned.Add($Hp)
if($K::GetProcessId($Hp) -ne $Pid0){ImRefuse 'process-id'}
if((ImCreated $Hp) -cne $ExpCreated){ImRefuse 'process-created'}
if(-not (ImLive $Hp)){ImRefuse 'process-exited'}
ImDeadline
if($K::GetDriveTypeW((ImW (ImS $Anc[0]))) -notin @(2,3,6)){ImRefuse 'image-ancestor'}
$Vol=$null
foreach($Enc in $Anc){ImDeadline;$Want='\\?\'+(ImS $Enc);$Hd=$K::CreateFileW((ImW $Want),0x00100081,1,$Z,3,0x02200000,$Z);if($Hd.ToInt64() -eq -1 -or $Hd -eq $Z){ImRefuse 'image-ancestor'};$Owned.Add($Hd);if($K::GetFileType($Hd) -ne 1){ImRefuse 'image-ancestor'};$Dir=ImFile $Hd;if($null -eq $Dir -or ($Dir.A -band 0x450) -ne 0x10){ImRefuse 'image-ancestor'};if($null -eq $Vol){$Vol=$Dir.V};if($Dir.V -cne $Vol -or -not [string]::Equals((ImFinal $Hd),$Want,[StringComparison]::Ordinal)){ImRefuse 'image-ancestor'}}
ImDeadline
$Leaf='\\?\'+$Path
$Hf=$K::CreateFileW((ImW $Leaf),0x001000A0,1,$Z,3,0x00200000,$Z)
if($Hf.ToInt64() -eq -1 -or $Hf -eq $Z){ImRefuse 'image-open'};$Owned.Add($Hf)
if($K::GetFileType($Hf) -ne 1){ImRefuse 'image-kind'}
$F0=ImFile $Hf
if($null -eq $F0 -or ($F0.A -band 0x450) -ne 0 -or $F0.V -cne $Vol){ImRefuse 'image-kind'}
if(-not [string]::Equals((ImFinal $Hf),$Leaf,[StringComparison]::Ordinal)){ImRefuse 'image-name'}
if(-not (ImPinned $F0)){ImRefuse 'image-fingerprint'}
ImDeadline
$Status=$N::NtQueryInformationProcess($Hp,__CLASS__,[IntPtr[]]@($Hf),8,$Z)
if($Status -ne 0){if($Status -eq -1073741823){ImRefuse 'image-unbound'};ImRefuse 'image-query'}
`.trim();

/** Refusal stages the shared fragments themselves can emit (plus the helper's own). */
export const WINDOWS_IMAGE_BINDING_PS_STAGES = Object.freeze([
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
  "deadline",
] as const);
