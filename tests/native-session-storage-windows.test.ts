/**
 * Native Windows proofs for verified custody over fresh Pi session storage
 * (#914).
 *
 * Every case runs the production helper against synthetic directories under a
 * fresh temporary root this test creates and removes. Nothing outside that root
 * is inspected or modified. The fixed-script, parser, validator, and launch
 * anchoring cases run on every host; the filesystem cases skip elsewhere,
 * because a non-Windows run proves nothing about NTFS, about Windows share-mode
 * enforcement, or about Pi's native RPC storage parity.
 *
 * The custody race case is the one that covers the vulnerability. The probe
 * captures the exact invocation production hands to its transport and returns a
 * failed result, so the helper is then run by this test with that same
 * executable, arguments, working directory, environment, and input. The helper
 * writes one line when it has verified and held every ancestor and has not yet
 * performed the final create; this test watches that line asynchronously, and
 * while the helper is parked there this process - a different process from the
 * one holding the handles - tries to rename and to replace the validated
 * ancestor, then closes stdin so the create can proceed. Both operations need
 * an open of the held directory itself for delete or write access, which the
 * held share mode refuses, so the name stays occupied and the create lands
 * where the validated parent is. The seam is the transport only: the production
 * module, the fixed script, its access masks, and its custody model are
 * untouched, no request field or environment variable selects a seam, and
 * production passes no probe. The awaited child close proves the helper exited
 * successfully, and the rename that succeeds only afterwards shows every owned
 * handle was released.
 *
 * Parent integration command (add to the existing native Windows storage step):
 *   node --test --test-concurrency=1 --test-timeout=240000 dist-test/tests/native-session-storage-windows.test.js
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

type SpawnOptions = {
  input: string;
  timeoutMs: number;
  maxBufferBytes: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
};
type SpawnResult = { status: number | null; stdout: string };
type Probe = {
  spawn?: (file: string, args: string[], options: SpawnOptions) => SpawnResult;
};
type Report = { outcome: "created" | "existing"; volume: "device" | "drive" | null } | null;
type Helper = {
  prepareWindowsNativeSessionDirectory: (target: string, probe?: Probe) => void;
  windowsNativeSessionStorageInternals: {
    FIXED_FAILURE: string;
    HELPER_PROTOCOL: number;
    SYSTEM_ROOT_OBJECT: string;
    WINDOWS_CUSTODY_SCRIPT: string;
    WINDOWS_CUSTODY_ENCODED: string;
    canonicalWindowsTarget: (target: string) => string | null;
    encodeRequest: (request: object) => string;
    parseHelperReport: (stdout: string) => Report;
    resolveSystemPowerShell: () => string | null;
    CUSTODY: {
      desiredAccess: number;
      shareMode: number;
      flagsAndAttributes: number;
      openExisting: number;
      directoryAttribute: number;
      reparseAttribute: number;
    };
  };
};

const MODULE_PATH = join(__dirname, "..", "..", "scripts", "native-session-storage-windows.cjs");
const helper = require(MODULE_PATH) as Helper;
const internals = helper.windowsNativeSessionStorageInternals;

const IS_WINDOWS = process.platform === "win32";
const SKIP = IS_WINDOWS ? false : "native Windows custody proof requires a Windows host";
const FIXED_FAILURE = /could not be prepared safely/u;
const FILE_READ_ATTRIBUTES = 0x00000080;
const FILE_WRITE_DATA = 0x00000002;
const FILE_DELETE_CHILD = 0x00000100;
const DELETE_ACCESS = 0x00010000;
const FILE_SHARE_WRITE = 0x00000002;
const FILE_SHARE_DELETE = 0x00000004;
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
const SYSTEM_POWERSHELL_LAUNCH = "\\\\.\\GLOBALROOT\\SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

function fixtureRoot(t: { after: (fn: () => void) => void }): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "prg-session-custody-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

/** `ERROR_SHARING_VIOLATION` and `ERROR_ACCESS_DENIED` both surface like this. */
function isBlockedBySharing(code: string): boolean {
  return code === "EBUSY" || code === "EPERM";
}

function entriesOf(directory: string): string[] {
  return readdirSync(directory).sort();
}

function codeOf(value: number): string {
  return `0x${value.toString(16)}`;
}

/** Every spelling that must be refused before any filesystem access. */
const UNSAFE_SPELLINGS: unknown[] = [
  "",
  "   ",
  "relative\\dir",
  "C:",
  "C:dir",
  "/posix/dir",
  "\\\\server\\share\\dir",
  "\\\\?\\C:\\dir\\sessions",
  "\\\\.\\C:\\dir\\sessions",
  "\\\\?\\UNC\\server\\share\\dir",
  "C:\\dir\\..\\sessions",
  "C:\\dir\\.\\sessions",
  "C:\\dir\\\\sessions",
  "C:\\dir\\sessions\\",
  "C:\\dir\\sessions.",
  "C:\\dir\\sessions ",
  "C:\\dir\\sessions\t",
  "C:\\dir\\sessions\n",
  "C:\\dir\\\uD800\\sessions",
  "C:\\dir\\\uDC00\\sessions",
  "C:\\dir\\sessions\x00",
  "C:\\dir\\sessions\x1f",
  "C:\\dir\\sessions\x7f",
  "C:\\con\\sessions",
  "C:\\dir\\COM1",
  "C:\\dir\\nul.txt",
  "C:\\dir\\NUL .txt",
  "C:\\dir\\COM¹  .txt",
  "C:\\dir\\COM¹",
  "C:\\dir\\COM².txt",
  "C:\\dir\\LPT³",
  "C:\\dir\\COM₁",
  "C:\\dir\\lpt⁹.log",
  "C:\\dir\\sessions:stream",
  "C:\\dir\\sessions*",
  "C:\\dir\\sessions?",
  "C:\\dir\\sessions|x",
  "C:\\dir\\sessions>y",
  'C:\\dir\\sessions"z',
  "C:/dir/sessions",
  "C:\\",
  "C:\\" + "s".repeat(256),
  "C:\\" + Array(80).fill("s".repeat(30)).join("\\"),
  null,
  undefined,
  42,
  {},
  [],
  true,
];

test("the validator refuses every unsafe Windows spelling before any filesystem access, including the device-name digit spellings", () => {
  for (const value of UNSAFE_SPELLINGS) {
    assert.equal(internals.canonicalWindowsTarget(value as string), null, `must refuse ${JSON.stringify(value)}`);
  }
  // Names that merely resemble a reserved device name stay acceptable.
  const safe: [string, string][] = [
    ["C:\\dir\\normal.COM1", "C:\\dir\\normal.COM1"],
    ["C:\\dir\\comet", "C:\\dir\\comet"],
    ["c:\\dir\\sessions", "C:\\dir\\sessions"],
    ["C:\\dir\\sessions--", "C:\\dir\\sessions--"],
    ["C:\\dir\\s\u00e8s\u03c3-\u76ee\u5f55-\u{1F600}", "C:\\dir\\s\u00e8s\u03c3-\u76ee\u5f55-\u{1F600}"],
    ["C:\\dir\\-\u{1F600}", "C:\\dir\\-\u{1F600}"],
    ["C:\\dir\\COM\u0661.log", "C:\\dir\\COM\u0661.log"],
    ["C:\\dir\\LPT\u0669", "C:\\dir\\LPT\u0669"],
    ["C:\\s\u00e8s\u03c3-\u76ee\u5f55\\sessions", "C:\\s\u00e8s\u03c3-\u76ee\u5f55\\sessions"],
    ["C:\\a\\" + "b".repeat(255), "C:\\a\\" + "b".repeat(255)],
  ];
  for (const [value, canonical] of safe) {
    assert.equal(internals.canonicalWindowsTarget(value), canonical, `must accept ${JSON.stringify(value)}`);
  }
});

test("the fixed helper script is exactly the exported custody constants, with no caller data", () => {
  const decoded = Buffer.from(internals.WINDOWS_CUSTODY_ENCODED, "base64").toString("utf16le");
  assert.equal(decoded, internals.WINDOWS_CUSTODY_SCRIPT, "the encoded helper is the fixed script, byte for byte");
  assert.equal(internals.CUSTODY.desiredAccess & 0x00000001, 0x00000001, "FILE_LIST_DIRECTORY is requested: the open is counted in share-access accounting");
  assert.equal(internals.CUSTODY.desiredAccess & FILE_READ_ATTRIBUTES, FILE_READ_ATTRIBUTES, "FILE_READ_ATTRIBUTES may accompany it");
  assert.equal(internals.CUSTODY.desiredAccess & FILE_WRITE_DATA, 0, "no write access is requested");
  assert.equal(internals.CUSTODY.desiredAccess & FILE_DELETE_CHILD, 0, "no child delete access is requested");
  assert.equal(internals.CUSTODY.desiredAccess & DELETE_ACCESS, 0, "no delete access is requested");
  assert.equal(internals.CUSTODY.shareMode, 0x00000001, "FILE_SHARE_READ only");
  assert.equal(internals.CUSTODY.shareMode & FILE_SHARE_WRITE, 0, "FILE_SHARE_WRITE is disallowed while custody is held");
  assert.equal(internals.CUSTODY.shareMode & FILE_SHARE_DELETE, 0, "FILE_SHARE_DELETE is disallowed while custody is held");
  assert.equal(internals.CUSTODY.flagsAndAttributes & FILE_FLAG_OPEN_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, "names are never followed");
  assert.equal(internals.CUSTODY.flagsAndAttributes & FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_BACKUP_SEMANTICS, "directories can be opened");
  assert.equal(internals.CUSTODY.openExisting, 3, "OPEN_EXISTING: the custody open never creates");
  const custodyOpen = `$script:native::CreateFileW($nativePath, ${codeOf(internals.CUSTODY.desiredAccess)}, ${codeOf(internals.CUSTODY.shareMode)}, [IntPtr]::Zero, ${internals.CUSTODY.openExisting}, ${codeOf(internals.CUSTODY.flagsAndAttributes)}, [IntPtr]::Zero)`;
  assert.ok(decoded.includes(custodyOpen), "the helper performs the custody open with exactly these constants");
  for (const name of ["FILE_LIST_DIRECTORY", "FILE_SHARE_READ", "FILE_FLAG_OPEN_REPARSE_POINT", "FILE_FLAG_BACKUP_SEMANTICS", "ERROR_SHARING_VIOLATION"]) {
    assert.ok(decoded.includes(name), `the fixed script documents ${name}`);
  }
  // The walk: a drive-qualified root, one separator per component, and one
  // addressing only - the stable volume device.
  assert.ok(decoded.includes("$driveRoot = $drive + ':\\'"), "the walk keeps the drive colon");
  assert.ok(decoded.includes("$components = @($target.Substring(3) -split '\\\\')"), "the components are held as an array");
  assert.ok(decoded.includes("($components[0..$index] -join '\\')"), "each ancestor is joined with exactly one separator");
  assert.ok(decoded.includes("($components[0..$last] -join '\\')"), "the final component is joined with exactly one separator");
  assert.ok(decoded.includes("$volumePrefix = '\\\\?\\GLOBALROOT' + $device + '\\'"), "the walk addresses the volume device");
  assert.ok(!decoded.includes("$drivePrefix"), "the drive-letter prefix does not exist at all, so no create can use it");
  assert.ok(decoded.includes("$status = Complete-Custody $volumePrefix"), "the volume root is opened, never created");
  assert.ok(!decoded.includes("Resolve-Custody $volumePrefix"), "the volume root is never handed to the creating path");
  assert.ok(decoded.includes("QueryDosDeviceW") && decoded.includes("^\\\\Device\\\\HarddiskVolume"), "a substituted or aliased drive is refused");
  assert.ok(decoded.includes("Get-DosDeviceTarget $drive) -ne $device"), "the drive mapping is re-checked before the final create");
  assert.ok(decoded.includes("GetFileInformationByHandle") && decoded.includes("volumeSerial"), "every handle is pinned to one volume");
  // One JSON object per line, and a report that attests the result only.
  assert.ok(!decoded.includes("Out.Write(") && decoded.includes("[Console]::Out.WriteLine("), "every record the helper writes is its own line");
  assert.ok(decoded.includes("$volume = 'device'") && !decoded.includes("$volume = 'drive'"), "the outcome record can only report stable volume addressing");
  assert.ok(!decoded.includes("systemDirectory") && !decoded.includes("GetFolderPath"), "the helper reports no identity about itself");
  assert.ok(decoded.includes("(?: *\\.|$)"), "the reserved-name pattern rejects stems padded with spaces");
  assert.ok(decoded.includes("com[0-9\\u00b9") && decoded.includes("lpt[0-9\\u00b9") && !decoded.includes("com[\\d") && !decoded.includes("lpt[\\d"), "the reserved-name pattern spells out the ASCII digit range, so both validators decide the same way about other digit scripts");
  assert.ok(decoded.includes("ConvertFrom-Json") && decoded.includes("CloseHandle"), "the target arrives only as JSON data, and handles are closed");
  assert.ok(decoded.includes("$target -cnotmatch '^[A-Za-z]:\\\\[^<>:\"|?*/\\x00-\\x1f\\x7f]+\\z'"), "the helper's own validator anchors absolutely, so a trailing line feed cannot reach the walk");
  assert.ok(decoded.includes("-band 4294967295L") && !decoded.includes("0xffffffff"), "the volume serial mask stays a positive 64-bit value, so a high-bit serial never looks like the unset sentinel");
  assert.ok(!decoded.includes("C:\\Users") && !decoded.includes("prg-session-custody"), "no caller path can appear in the fixed script text");
});

test("one or more custody records followed by a successful outcome parse, and concatenated records do not", () => {
  const created = '{"v":1,"outcome":"created","volume":"device"}';
  const existing = '{"v":1,"outcome":"existing","volume":"device"}';
  assert.deepEqual(internals.parseHelperReport(`{"v":1,"stage":"custody"}\n${created}\n`), { outcome: "created", volume: "device" });
  assert.deepEqual(internals.parseHelperReport(`{"v":1,"stage":"custody"}\n{"v":1,"stage":"custody"}\n${existing}`), { outcome: "existing", volume: "device" });
  assert.deepEqual(internals.parseHelperReport(`${created}\n`), { outcome: "created", volume: "device" });
  assert.deepEqual(internals.parseHelperReport(`warning: noise\n${created}\n`), { outcome: "created", volume: "device" });
  assert.equal(internals.parseHelperReport(`{"v":1,"stage":"custody"}${created}`), null, "records without a line break are not one JSON object per line");
  assert.equal(internals.parseHelperReport(`{"v":1,"stage":"custody"}\n`), null);
  assert.deepEqual(internals.parseHelperReport(`${created.replace(',"volume":"device"', "")}\n`), { outcome: "created", volume: null });
  assert.equal(internals.parseHelperReport(""), null);
  assert.equal(internals.parseHelperReport("garbage"), null);
});

test("the launch location is anchored by the operating system, never by the environment", () => {
  const anchored = join(internals.SYSTEM_ROOT_OBJECT, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const saved = { systemRoot: process.env.SystemRoot, windir: process.env.WINDIR, path: process.env.PATH };
  try {
    process.env.SystemRoot = "D:\\planted";
    process.env.WINDIR = "D:\\planted";
    process.env.PATH = "D:\\planted\\System32";
    const overridden = internals.resolveSystemPowerShell();
    delete process.env.SystemRoot;
    delete process.env.WINDIR;
    assert.equal(overridden, internals.resolveSystemPowerShell(), "the environment cannot move the launch location");
    if (!IS_WINDOWS) {
      assert.equal(overridden, null, "the operating system's anchor does not resolve off Windows");
      return;
    }
    assert.equal(overridden, SYSTEM_POWERSHELL_LAUNCH, "only the Win32 device spelling of the fixed OS image is used to launch");
    const image = statSync(overridden as string, { bigint: true });
    const filesystemImage = statSync(anchored, { bigint: true });
    assert.ok(image.isFile() && filesystemImage.isFile(), "both OS spellings name a real file");
    assert.ok(image.ino > 0n, "the file identity is available");
    assert.equal(image.dev, filesystemImage.dev, "both OS spellings name the same volume");
    assert.equal(image.ino, filesystemImage.ino, "both OS spellings name the same system image");
  } finally {
    if (saved.systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = saved.systemRoot;
    if (saved.windir === undefined) delete process.env.WINDIR;
    else process.env.WINDIR = saved.windir;
    if (saved.path === undefined) delete process.env.PATH;
    else process.env.PATH = saved.path;
  }
});

test("verified custody creates a missing nested chain and leaves existing entries untouched", { skip: SKIP, timeout: 240_000 }, (t) => {
  const root = fixtureRoot(t);
  const existing = join(root, "agent");
  mkdirSync(existing);
  writeFileSync(join(existing, "keep.txt"), "keep");
  const target = join(existing, "sessions", "--workspace--", "nested");
  assert.equal(existsSync(target), false);
  // The real transport, so Windows compatibility of the anchored paths is part
  // of the result: no probe is passed anywhere in this case.
  helper.prepareWindowsNativeSessionDirectory(target);
  assert.ok(statSync(target).isDirectory());
  assert.deepEqual(entriesOf(target), []);
  // Only the requested entries exist: no sibling was created by a mis-joined path.
  assert.deepEqual(entriesOf(join(existing, "sessions")), ["--workspace--"]);
  assert.deepEqual(entriesOf(join(existing, "sessions", "--workspace--")), ["nested"]);
  assert.deepEqual(entriesOf(existing), ["keep.txt", "sessions"]);
  assert.deepEqual(entriesOf(root), ["agent"], "the fixture root gained nothing else");
  assert.equal(readFileSync(join(existing, "keep.txt"), "utf8"), "keep", "an existing sibling is never touched");
  // The created chain is a real directory the next call can extend.
  helper.prepareWindowsNativeSessionDirectory(join(target, "deeper"));
  assert.deepEqual(entriesOf(target), ["deeper"]);
  assert.deepEqual(entriesOf(root), ["agent"]);
  // The same chain spelled with a lower-case drive letter is the same canonical path.
  const lowercase = join(root, "lower", "sessions").replace(/^([A-Za-z]):/, (_all, letter: string) => `${letter.toLowerCase()}:`);
  assert.notEqual(lowercase[0], join(root, "lower", "sessions")[0]);
  helper.prepareWindowsNativeSessionDirectory(lowercase);
  assert.ok(statSync(join(root, "lower", "sessions")).isDirectory());
  assert.deepEqual(entriesOf(root), ["agent", "lower"]);
});

test("an existing target directory is adopted and its contents are not changed", { skip: SKIP, timeout: 240_000 }, (t) => {
  const root = fixtureRoot(t);
  const target = join(root, "agent", "sessions");
  mkdirSync(join(root, "agent"));
  mkdirSync(target);
  writeFileSync(join(target, "prior.jsonl"), "prior bytes");
  const before = statSync(target);
  helper.prepareWindowsNativeSessionDirectory(target);
  const after = statSync(target);
  assert.equal(after.isDirectory(), true);
  assert.equal(after.ino, before.ino, "the same object stays at the name");
  assert.deepEqual(entriesOf(target), ["prior.jsonl"]);
  assert.equal(readFileSync(join(target, "prior.jsonl"), "utf8"), "prior bytes");
  assert.deepEqual(entriesOf(join(root, "agent")), ["sessions"]);
});

test("an existing junction or an ordinary file in the chain is refused and nothing is created behind it", { skip: SKIP, timeout: 240_000 }, (t) => {
  const root = fixtureRoot(t);
  const real = join(root, "real");
  mkdirSync(real);
  writeFileSync(join(real, "marker.txt"), "marker");
  const junction = join(root, "alias");
  symlinkSync(real, junction, "junction");
  assert.throws(() => helper.prepareWindowsNativeSessionDirectory(join(junction, "sessions")), FIXED_FAILURE);
  assert.deepEqual(entriesOf(real), ["marker.txt"], "nothing was created through a junction");
  assert.equal(existsSync(join(real, "sessions")), false);
  // The same refusal applies one level deeper, after custody was taken higher up.
  const held = join(root, "held");
  mkdirSync(held);
  symlinkSync(real, join(held, "alias"), "junction");
  assert.throws(() => helper.prepareWindowsNativeSessionDirectory(join(held, "alias", "sessions")), FIXED_FAILURE);
  assert.deepEqual(entriesOf(real), ["marker.txt"]);
  assert.deepEqual(entriesOf(held), ["alias"]);
  const file = join(root, "afile");
  writeFileSync(file, "not a directory");
  assert.throws(() => helper.prepareWindowsNativeSessionDirectory(join(file, "sessions")), FIXED_FAILURE);
  assert.equal(readFileSync(file, "utf8"), "not a directory");
  // A refusal owns no leftover handle: every name this run checked is free again.
  renameSync(held, join(root, "held-released"));
  assert.ok(existsSync(join(root, "held-released", "alias")));
  renameSync(real, join(root, "real-released"));
  assert.deepEqual(entriesOf(join(root, "real-released")), ["marker.txt"]);
});

test("renaming, deleting, or replacing a validated ancestor is blocked while production custody is held", { skip: SKIP, timeout: 240_000 }, async (t) => {
  const root = fixtureRoot(t);
  const parent = join(root, "parent");
  mkdirSync(parent);
  writeFileSync(join(parent, "marker.txt"), "marker");
  const moved = join(root, "parent-moved");
  const decoy = join(root, "decoy");
  mkdirSync(decoy);
  const target = join(parent, "sessions");

  // The probe captures the production invocation instead of running it, so what
  // this test launches afterwards is exactly what production would have launched.
  const invocations: Parameters<NonNullable<Probe["spawn"]>>[] = [];
  assert.throws(() => helper.prepareWindowsNativeSessionDirectory(target, {
    spawn: (...invocation) => {
      invocations.push(invocation);
      return { status: null, stdout: "" };
    },
  }), FIXED_FAILURE);
  assert.equal(invocations.length, 1, "production handed exactly one invocation to the transport");
  const [file, args, options] = invocations[0];

  // Distinguish a failure to launch the system image from a failure that
  // requires the full encoded command. No session request is sent here.
  const shortCommand = Buffer.from("[Console]::Out.WriteLine('ready')", "utf16le").toString("base64");
  const smoke = spawnSync(file, [...args.slice(0, -1), shortCommand], {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    timeout: options.timeoutMs,
    encoding: "utf8",
  });
  assert.ifError(smoke.error);
  assert.equal(smoke.status, 0, smoke.stderr);
  assert.equal(smoke.stdout.trim(), "ready");

  const child = spawn(file, args, {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    timeout: options.timeoutMs,
    stdio: ["pipe", "pipe", "ignore"],
  });
  let stdout = "";
  let held = false;
  let renameCode = "allowed";
  let junctionCode = "allowed";
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  child.on("error", () => undefined);
  child.stdin?.on("error", () => undefined);
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    if (stdout.length > options.maxBufferBytes) {
      child.kill();
      return;
    }
    if (held || !stdout.split(/\r?\n/u).slice(0, -1).includes(`{"v":${internals.HELPER_PROTOCOL},"stage":"custody"}`)) return;
    held = true;
    try {
      renameSync(parent, moved);
    } catch (error) {
      renameCode = errorCode(error);
    }
    try {
      symlinkSync(decoy, parent, "junction");
    } catch (error) {
      junctionCode = errorCode(error);
    }
    child.stdin?.end();
  });
  child.stdin?.write(options.input);
  const settled = await closed;

  assert.ok(held, "the helper must report live custody before the swap attempt");
  assert.ok(isBlockedBySharing(renameCode), `renaming a validated ancestor must be refused while custody is held: ${renameCode}`);
  assert.equal(junctionCode, "EEXIST", "the validated name must have stayed occupied");
  assert.equal(settled, 0, "the helper process exits successfully");
  assert.equal(internals.parseHelperReport(stdout)?.volume, "device", "custody ran on stable volume addressing, not a drive letter");
  assert.equal(existsSync(moved), false, "the validated ancestor never moved");
  assert.equal(readFileSync(join(parent, "marker.txt"), "utf8"), "marker", "the ancestor and its contents survived");
  assert.deepEqual(entriesOf(decoy), [], "nothing was created where a successful swap would have pointed");
  assert.ok(statSync(target).isDirectory(), "the create landed in the validated parent");
  assert.deepEqual(entriesOf(target), []);
  assert.deepEqual(entriesOf(parent), ["marker.txt", "sessions"]);
  // Every owned handle is gone once that process has closed: the same names are
  // free again, which is what the blocked attempt above proves the reverse of.
  renameSync(parent, join(root, "parent-released"));
  assert.ok(existsSync(join(root, "parent-released", "sessions")));
});

test("a substituted drive letter is refused and creates nothing", { skip: SKIP, timeout: 240_000 }, (t) => {
  const root = fixtureRoot(t);
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  assert.ok(systemRoot, "a Windows host declares SystemRoot");
  const subst = join(systemRoot, "System32", "subst.exe");
  assert.ok(existsSync(subst), "subst.exe is part of Windows");
  const substitutedTarget = join(root, "substituted");
  mkdirSync(substitutedTarget);
  let letter: string | null = null;
  for (const candidate of ["Z", "Y", "X", "W", "V", "U", "T", "S"]) {
    if (!existsSync(`${candidate}:\\`)) {
      letter = candidate;
      break;
    }
  }
  if (letter === null) {
    t.skip("no free drive letter for the substituted-drive proof");
    return;
  }
  const mapped = spawnSync(subst, [`${letter}:`, substitutedTarget], { timeout: 30_000, windowsHide: true, encoding: "utf8" });
  if (mapped.status !== 0 || !existsSync(`${letter}:\\`)) {
    t.skip(`this host cannot substitute a drive: ${String(mapped.status)} ${mapped.stderr}`);
    return;
  }
  t.after(() => {
    spawnSync(subst, [`${letter}:`, "/d"], { timeout: 30_000, windowsHide: true });
  });
  assert.deepEqual(entriesOf(substitutedTarget), []);
  assert.throws(() => helper.prepareWindowsNativeSessionDirectory(`${letter}:\\sessions\\nested`), FIXED_FAILURE);
  assert.deepEqual(entriesOf(substitutedTarget), [], "the substituted drive created nothing");
  assert.equal(existsSync(join(substitutedTarget, "sessions")), false);
});

test("the transport is handed the operating system's anchored executable and a derived environment", { skip: SKIP, timeout: 240_000 }, (t) => {
  const root = fixtureRoot(t);
  const planted = join(root, "planted");
  const plantedDirectory = join(planted, "System32", "WindowsPowerShell", "v1.0");
  mkdirSync(plantedDirectory, { recursive: true });
  // A planted file at the shape the environment used to select. It is never
  // launched: this case is about what the transport is handed, before any run.
  const plantedExecutable = join(plantedDirectory, "powershell.exe");
  writeFileSync(plantedExecutable, "not powershell");
  const target = join(root, "agent", "sessions");
  const saved = { systemRoot: process.env.SystemRoot, windir: process.env.WINDIR };
  process.env.SystemRoot = planted;
  process.env.WINDIR = planted;
  process.env.PRG_CALLER_SENTINEL = "caller-controlled";
  t.after(() => {
    if (saved.systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = saved.systemRoot;
    if (saved.windir === undefined) delete process.env.WINDIR;
    else process.env.WINDIR = saved.windir;
    delete process.env.PRG_CALLER_SENTINEL;
  });

  const captured: { file: string; args: string[]; options: SpawnOptions }[] = [];
  assert.throws(() => helper.prepareWindowsNativeSessionDirectory(target, {
    spawn: (file, args, options) => {
      captured.push({ file, args, options });
      return { status: null, stdout: "" };
    },
  }), FIXED_FAILURE);
  assert.equal(captured.length, 1, "exactly one transport call");
  const { file, args, options } = captured[0];
  assert.equal(file, SYSTEM_POWERSHELL_LAUNCH, "the executable comes from the operating system's own anchor");
  assert.ok(!file.toLowerCase().includes(root.toLowerCase()), "the planted location was never selected");
  assert.ok(statSync(plantedExecutable).isFile(), "the planted decoy sits at the shape the environment used to select");
  assert.deepEqual(args, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", internals.WINDOWS_CUSTODY_ENCODED]);
  assert.deepEqual(Object.keys(options.env).map((name) => name.toUpperCase()).sort(), ["PATH", "POWERSHELL_TELEMETRY_OPTOUT", "PSMODULEPATH", "SYSTEMROOT", "WINDIR"], "the child environment is derived, never inherited");
  assert.equal("PRG_CALLER_SENTINEL" in options.env, false, "caller variables never reach the child");
  assert.equal(options.env.WINDIR, options.env.SystemRoot);
  const resolvedSystemRoot = options.env.SystemRoot ?? "";
  assert.equal(internals.canonicalWindowsTarget(resolvedSystemRoot), resolvedSystemRoot, "the derived system root is a canonical local path");
  assert.notEqual(resolvedSystemRoot.toLowerCase(), planted.toLowerCase(), "the planted root never reaches the child environment");
  assert.equal(options.env.PATH, join(resolvedSystemRoot, "System32"));
  assert.equal(options.env.PSModulePath, join(internals.SYSTEM_ROOT_OBJECT, "System32", "WindowsPowerShell", "v1.0", "Modules"), "module paths retain the filesystem spelling of the same OS anchor");
  assert.equal(options.cwd, join(resolvedSystemRoot, "System32"), "the subprocess working directory remains the OS-derived System32 directory");
  assert.deepEqual(JSON.parse(options.input), { v: internals.HELPER_PROTOCOL, path: internals.canonicalWindowsTarget(target) }, "only the canonical target travels, as JSON data");
  assert.equal(existsSync(join(root, "agent")), false, "nothing was created: the planted helper was never launched");
});

test("concurrent creators of the same missing chain converge on one real directory", { skip: SKIP, timeout: 240_000 }, async (t) => {
  const root = fixtureRoot(t);
  const target = join(root, "agent", "sessions", "--workspace--");
  const runner = "require(process.argv[1]).prepareWindowsNativeSessionDirectory(process.argv[2]);";
  const runs = await Promise.all([0, 1, 2, 3].map(() => new Promise<{ status: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, ["-e", runner, MODULE_PATH, target], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", () => resolve({ status: null, stderr }));
    child.on("close", (status) => resolve({ status, stderr }));
  })));
  for (const run of runs) {
    assert.equal(run.stderr, "", "a converged creator reports nothing on stderr");
    assert.equal(run.status, 0, `every concurrent creator must succeed, not fail on another's custody: ${run.stderr}`);
  }
  assert.ok(statSync(target).isDirectory());
  assert.deepEqual(entriesOf(target), []);
  assert.deepEqual(entriesOf(join(root, "agent", "sessions")), ["--workspace--"]);
});

test("unsafe Windows spellings are refused before any filesystem access", { skip: SKIP }, (t) => {
  const root = fixtureRoot(t);
  let transports = 0;
  const probe: Probe = {
    spawn: () => {
      transports += 1;
      return { status: 0, stdout: "" };
    },
  };
  for (const value of UNSAFE_SPELLINGS) {
    assert.throws(() => helper.prepareWindowsNativeSessionDirectory(value as string, probe), FIXED_FAILURE, `must refuse ${JSON.stringify(value)}`);
  }
  assert.equal(transports, 0, "an unsafe spelling must never reach the helper");
  // The same spellings are refused by the fixed script's own validator too.
  const decoded = internals.WINDOWS_CUSTODY_SCRIPT;
  for (const pattern of ["com[", "lpt[", "\\u00b9", "\\u2080", "(?: *\\.|$)"]) {
    assert.ok(decoded.includes(pattern), `the helper's validator covers ${pattern}`);
  }
});

test("the target reaches the fixed helper only as JSON data, never as script text", { skip: SKIP, timeout: 240_000 }, (t) => {
  const root = fixtureRoot(t);
  const literal = "inj`$(x)'q &;w";
  const unicode = "COM\u0661.sèsσ-目录-\u{1F600}";
  const target = join(root, literal, unicode);
  helper.prepareWindowsNativeSessionDirectory(target);
  assert.ok(statSync(target).isDirectory());
  assert.deepEqual(entriesOf(join(root, literal)), [unicode]);
  assert.deepEqual(entriesOf(target), []);
  const decoded = Buffer.from(internals.WINDOWS_CUSTODY_ENCODED, "base64").toString("utf16le");
  assert.ok(!decoded.includes(root) && !decoded.includes(literal) && !decoded.includes(unicode), "no caller data is ever interpolated into the script text");
});
