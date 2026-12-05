/**
 * Native Windows Claude BORROWED-DAEMON admission check (#911/#912), portable
 * tests.
 *
 * The module is pure and inactive. These tests pin the exact endpoint, session,
 * and pin grammar, the closed pin and endpoint refusal sets, the retained
 * inbox message bounds, and the one thing the admission check can promise: a
 * complete matching announcement is still refused as `not-sent-image-unbound`,
 * because no available evidence binds the pinned image fingerprint to the file
 * object backing the running process.
 *
 * They also pin the module's silence: no interop, no PowerShell, no handle, no
 * token, no deadline claim, no success code, and no product caller.
 *
 * Nothing is spawned and nothing touches the filesystem except reading this
 * repository's own source.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import * as admissionModule from "../src/session-host/native-windows-claude-inbox-borrowed";
import {
  WINDOWS_CLAUDE_INBOX_BORROWED_CANDIDATE_KEYS,
  WINDOWS_CLAUDE_INBOX_BORROWED_DECIMAL_PS_PATTERN,
  WINDOWS_CLAUDE_INBOX_BORROWED_ENDPOINT_REFUSALS,
  WINDOWS_CLAUDE_INBOX_BORROWED_LIMITS,
  WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX,
  WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PS_PATTERN,
  WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_SEGMENT_MAX,
  WINDOWS_CLAUDE_INBOX_BORROWED_PATH_PS_PATTERN,
  WINDOWS_CLAUDE_INBOX_BORROWED_PID_PS_PATTERN,
  WINDOWS_CLAUDE_INBOX_BORROWED_PIN_FIELDS,
  WINDOWS_CLAUDE_INBOX_BORROWED_PIN_REFUSALS,
  WINDOWS_CLAUDE_INBOX_BORROWED_SESSION_UUID_PS_PATTERN,
  WINDOWS_CLAUDE_INBOX_BORROWED_SLOT_PS_PATTERN,
  WINDOWS_CLAUDE_INBOX_BORROWED_TICKS_PS_PATTERN,
  WINDOWS_CLAUDE_INBOX_BORROWED_TOKEN_PS_PATTERN,
  isWindowsClaudeInboxBorrowedSessionId,
  parseWindowsClaudeInboxBorrowedEndpoint,
  parseWindowsClaudeInboxBorrowedPin,
  preflightWindowsClaudeInboxBorrowed,
  type WindowsClaudeInboxBorrowedAdmissionRefusal,
  type WindowsClaudeInboxBorrowedPinResult,
} from "../src/session-host/native-windows-claude-inbox-borrowed";

const PROJECT_ROOT = join(__dirname, "..", "..");
const MODULE_SOURCE_PATH = join(PROJECT_ROOT, "src", "session-host", "native-windows-claude-inbox-borrowed.ts");
const TRANSPORT_SOURCE_PATH = join(PROJECT_ROOT, "src", "session-host", "native-windows-claude-inbox-borrowed-transport.ts");
const SENDER_SOURCE_PATH = join(PROJECT_ROOT, "src", "session-host", "native-windows-claude-inbox-borrowed-sender.ts");
const LIMITS = WINDOWS_CLAUDE_INBOX_BORROWED_LIMITS;

/* Synthetic, inert values only. */
const SESSION_ID = "01234567-89ab-cdef-0123-456789abcdef";
const ENDPOINT = `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}claude-synthetic_1.a`;
const IMAGE_FILE = "C:\\Program Files\\Claude\\claude.exe";
const WORKSPACE = "C:\\Users\\someone\\project";

function basePin(): Record<string, string> {
  return {
    Pid: "78364",
    CreatedTicks: "134408196907371051",
    ImageFile: IMAGE_FILE,
    ImageDev: "2220932737",
    ImageIno: "2251799814469434",
    ImageSize: "495616",
    ImageMtimeNs: "1794345529897891800",
    ImageCtimeNs: "1794589367664362500",
    ImageBirthTicks: "134408196900000000",
    SessionId: SESSION_ID,
    Workspace: WORKSPACE,
    Slot: "a1b2c3d4",
    Currency: "7",
  };
}

/* ------------------------------------------------------------ type checks */

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

const admissionUnionIsClosed: Equal<
  WindowsClaudeInboxBorrowedAdmissionRefusal,
  "not-sent-pin" | "not-sent-candidate" | "not-sent-image-unbound"
> = true;

const pinResultIsClosed: Equal<
  WindowsClaudeInboxBorrowedPinResult,
  | { readonly ok: true; readonly pin: Readonly<Record<(typeof WINDOWS_CLAUDE_INBOX_BORROWED_PIN_FIELDS)[number], string>> }
  | { readonly ok: false; readonly refusal: (typeof WINDOWS_CLAUDE_INBOX_BORROWED_PIN_REFUSALS)[number] }
> = true;

void admissionUnionIsClosed;
void pinResultIsClosed;

/* -------------------------------------------------- endpoint and UUID parse */

test("endpoint: exact LOCAL grammar, no normalization, true end of string", () => {
  assert.equal(WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX, "\\\\.\\pipe\\LOCAL\\");
  assert.equal(WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_SEGMENT_MAX, 200);
  assert.equal(
    WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PS_PATTERN,
    String.raw`^\\\\\.\\pipe\\LOCAL\\[A-Za-z0-9._-]{1,200}\z`,
    "the grammar is one exact .NET pattern anchored with \\z",
  );

  for (const good of [
    ENDPOINT,
    `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}a`,
    `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}${"x".repeat(200)}`,
  ]) {
    const parsed = parseWindowsClaudeInboxBorrowedEndpoint(good);
    assert.equal(parsed.ok, true, good);
    if (parsed.ok) assert.equal(parsed.endpoint, good, "the same value, never a repaired copy");
  }

  const seen = new Set<string>();
  const bad: readonly (readonly [string, string])[] = [
    ["endpoint-grammar", ""],
    ["endpoint-grammar", WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX],
    ["endpoint-grammar", `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}${"x".repeat(201)}`],
    ["endpoint-grammar", "\\\\.\\PIPE\\LOCAL\\a"],
    ["endpoint-grammar", "\\\\.\\pipe\\local\\a"],
    ["endpoint-grammar", "\\\\.\\pipe\\LOCAL\\sub\\a"],
    ["endpoint-grammar", "\\\\.\\pipe\\a"],
    ["endpoint-grammar", "\\\\otherhost\\pipe\\LOCAL\\a"],
    ["endpoint-grammar", "\\\\.\\pipe\\GLOBAL\\a"],
    ["endpoint-grammar", "GLOBAL\\a"],
    ["endpoint-grammar", "\\\\?\\pipe\\LOCAL\\a"],
    ["endpoint-grammar", "\\\\.\\pipe\\Session\\a"],
    ["endpoint-grammar", "//./pipe/LOCAL/a"],
    ["endpoint-grammar", `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}a/b`],
    ["endpoint-grammar", `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}a#b`],
    ["endpoint-grammar", `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}a b`],
    ["endpoint-dot", `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}.`],
    ["endpoint-dot", `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}..`],
    ["endpoint-dot", `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}a.`],
    ["endpoint-control", `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}a\n`],
    ["endpoint-control", `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}a\r`],
    ["endpoint-control", `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}a\t`],
    ["endpoint-control", `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}a\0`],
    ["endpoint-control", `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}a${String.fromCharCode(0x7f)}`],
  ];
  for (const [refusal, value] of bad) {
    const parsed = parseWindowsClaudeInboxBorrowedEndpoint(value);
    assert.equal(parsed.ok, false, JSON.stringify(value));
    if (!parsed.ok) {
      assert.equal(parsed.refusal, refusal, JSON.stringify(value));
      seen.add(parsed.refusal);
    }
  }
  for (const value of [undefined, null, 7, {}, [], Buffer.from(ENDPOINT)]) {
    const parsed = parseWindowsClaudeInboxBorrowedEndpoint(value);
    assert.equal(parsed.ok, false, String(value));
    if (!parsed.ok) seen.add(parsed.refusal);
  }
  assert.deepEqual([...seen].sort(), [...WINDOWS_CLAUDE_INBOX_BORROWED_ENDPOINT_REFUSALS].sort());
  // The refusal never echoes the input.
  const refused = parseWindowsClaudeInboxBorrowedEndpoint(`${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}secret-name.`);
  assert.ok(!refused.ok && !JSON.stringify(refused).includes("secret-name"));
});

test("session id: canonical lowercase UUID only", () => {
  assert.ok(isWindowsClaudeInboxBorrowedSessionId(SESSION_ID));
  for (const bad of [
    SESSION_ID.toUpperCase(),
    `${SESSION_ID} `,
    ` ${SESSION_ID}`,
    `${SESSION_ID}\n`,
    "0123456789abcdef0123456789abcdef",
    "01234567-89ab-cdef-0123-456789abcdeg",
    "",
    undefined,
    7,
  ]) {
    assert.equal(isWindowsClaudeInboxBorrowedSessionId(bad), false, String(bad));
  }
  assert.equal(
    WINDOWS_CLAUDE_INBOX_BORROWED_SESSION_UUID_PS_PATTERN,
    String.raw`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z`,
  );
});

/* ----------------------------------------------------------- pin parsing */

test("pin: the complete live inventory identity is required, with no coercion", () => {
  assert.deepEqual(WINDOWS_CLAUDE_INBOX_BORROWED_PIN_FIELDS, [
    "Pid",
    "CreatedTicks",
    "ImageFile",
    "ImageDev",
    "ImageIno",
    "ImageSize",
    "ImageMtimeNs",
    "ImageCtimeNs",
    "ImageBirthTicks",
    "SessionId",
    "Workspace",
    "Slot",
    "Currency",
  ]);
  assert.equal(LIMITS.pinFieldCount, WINDOWS_CLAUDE_INBOX_BORROWED_PIN_FIELDS.length);

  const ok = parseWindowsClaudeInboxBorrowedPin(basePin());
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual({ ...ok.pin }, basePin(), "every value is the caller's own, unchanged");
    assert.ok(Object.isFrozen(ok.pin) && Object.isFrozen(ok));
  }

  // "accepted" means the parser took the pin; every other value is a refusal code.
  const check = (mutate: (pin: Record<string, string>) => void, value = ""): string => {
    const pin = basePin();
    mutate(pin);
    const parsed = parseWindowsClaudeInboxBorrowedPin(pin);
    if (parsed.ok) return "accepted";
    // A refusal never echoes a value.
    assert.ok(!JSON.stringify(parsed).includes(IMAGE_FILE), `refusal never echoes a value: ${value}`);
    return parsed.refusal;
  };

  // A partial identity — a bare PID, or a PID with a pipe name — is refused before anything can act.
  assert.equal(check((pin) => { for (const k of Object.keys(pin)) if (k !== "Pid") delete pin[k]; }), "pin-fields");
  assert.equal(check((pin) => { delete pin["Workspace"]; }), "pin-fields");
  assert.equal(check((pin) => { pin["Extra"] = "x"; }), "pin-fields");
  assert.equal(check((pin) => { pin["Pid"] = 78364 as unknown as string; }), "pin-fields");
  for (const pid of ["0", "078364", "-1", "+1", " 1", "1 ", "99999999999", "9999999999", "2147483648", "abc", ""]) {
    assert.equal(check((pin) => { pin["Pid"] = pid; }, pid), "pin-pid");
  }
  assert.equal(check((pin) => { pin["Pid"] = "2147483647"; }), "accepted");
  for (const ticks of ["0", "-1", "134408196907371051 ", "134408196907371051\n", "13440819690737105100000", "abc"]) {
    assert.equal(check((pin) => { pin["CreatedTicks"] = ticks; }, ticks), "pin-created");
  }
  for (
    const file of [
      "C:\\",
      "C:\\a\\",
      "C:\\a.",
      "C:\\a ",
      "\\\\?\\C:\\a\\claude.exe",
      "\\\\server\\share\\claude.exe",
      "claude.exe",
      "C:\\a\\b:c.exe",
      "C:\\a\\b?.exe",
      "C:\\a\\b*.exe",
      "C:\\a\\b\".exe",
      "C:\\a\\b<.exe",
      "C:\\a\\b>.exe",
      "C:\\a\\b|.exe",
      "C:\\a\nb.exe",
      "C:\\a\tb.exe",
      `C:\\a\\${"x".repeat(511)}.exe`,
      "",
    ]
  ) {
    assert.equal(check((pin) => { pin["ImageFile"] = file; }, file), "pin-image-file");
  }
  for (const good of ["C:\\a\\claude.exe", "C:\\claude.exe", "C:\\Program Files\\Claude\\claude.exe"]) {
    assert.equal(check((pin) => { pin["ImageFile"] = good; }, good), "accepted", good);
  }
  for (const field of ["ImageDev", "ImageIno", "ImageSize"] as const) {
    for (const value of ["-1", "1.0", " 1", "1 ", "00", "123456789012345678901"]) {
      assert.equal(check((pin) => { pin[field] = value; }, `${field}=${value}`), "pin-image-fingerprint");
    }
    assert.equal(check((pin) => { pin[field] = "0"; }, `${field}=0`), "accepted");
  }
  for (const field of ["ImageMtimeNs", "ImageCtimeNs"] as const) {
    for (const value of ["0", "-1", "1.0", "1794345529897891800 "]) {
      assert.equal(check((pin) => { pin[field] = value; }, `${field}=${value}`), "pin-image-fingerprint");
    }
  }
  // The image's own birth is a FILETIME tick count that must be able to predate
  // the pinned process, so a pin claiming an image born after the process is
  // refused before anything can act on it.
  for (const value of ["0", "-1", "1.0", "134408196900000000 ", "13440819690000000000000", "abc"]) {
    assert.equal(check((pin) => { pin["ImageBirthTicks"] = value; }, value), "pin-image-birth");
  }
  assert.equal(check((pin) => { pin["ImageBirthTicks"] = "134408196907371052"; }), "pin-image-birth", "an image born after the process");
  assert.equal(check((pin) => { pin["ImageBirthTicks"] = "134408196907371051"; }), "accepted", "the same tick is allowed");
  assert.equal(check((pin) => { pin["ImageBirthTicks"] = "1"; }), "accepted");
  for (const id of [SESSION_ID.toUpperCase(), `${SESSION_ID}\n`, "not-a-uuid"]) {
    assert.equal(check((pin) => { pin["SessionId"] = id; }, id), "pin-session");
  }
  assert.equal(check((pin) => { pin["Workspace"] = `${WORKSPACE}\\`; }), "pin-workspace");
  assert.equal(check((pin) => { pin["Workspace"] = "relative/path"; }), "pin-workspace");
  for (const slot of ["", "-lead", "a".repeat(129), "a b", "a\nb"]) {
    assert.equal(check((pin) => { pin["Slot"] = slot; }, slot), "pin-slot");
  }
  assert.equal(check((pin) => { pin["Currency"] = "0"; }), "pin-currency");
  assert.equal(check((pin) => { pin["Currency"] = "18446744073709551616"; }), "pin-currency");

  for (const value of [undefined, null, 7, "pin", [], "pin"]) {
    assert.equal(parseWindowsClaudeInboxBorrowedPin(value).ok, false, String(value));
  }

  const seen = new Set<string>();
  for (const mutate of [
    (pin: Record<string, string>) => { delete pin["Slot"]; },
    (pin: Record<string, string>) => { pin["Pid"] = "0"; },
    (pin: Record<string, string>) => { pin["CreatedTicks"] = "0"; },
    (pin: Record<string, string>) => { pin["ImageFile"] = "claude.exe"; },
    (pin: Record<string, string>) => { pin["ImageDev"] = "-1"; },
    (pin: Record<string, string>) => { pin["ImageBirthTicks"] = "0"; },
    (pin: Record<string, string>) => { pin["SessionId"] = "x"; },
    (pin: Record<string, string>) => { pin["Workspace"] = "x"; },
    (pin: Record<string, string>) => { pin["Slot"] = ""; },
    (pin: Record<string, string>) => { pin["Currency"] = "0"; },
  ]) {
    const pin = basePin();
    mutate(pin);
    const parsed = parseWindowsClaudeInboxBorrowedPin(pin);
    if (!parsed.ok) seen.add(parsed.refusal);
  }
  assert.deepEqual(
    [...seen].sort(),
    WINDOWS_CLAUDE_INBOX_BORROWED_PIN_REFUSALS.filter((code) => code !== "pin-type").sort(),
    "every field-group refusal is reachable",
  );
});

test("pin: inherited fields and accessors are refused without reading them", () => {
  const inherited: Record<string, string> = { ...basePin(), Extra: "x" };
  delete inherited["Pid"];
  Object.setPrototypeOf(inherited, { Pid: "42" });
  const accessor = basePin();
  let reads = 0;
  Object.defineProperty(accessor, "Pid", {
    enumerable: true,
    get() {
      reads += 1;
      throw new Error("must not run");
    },
  });
  for (const pin of [inherited, accessor]) {
    assert.deepEqual(parseWindowsClaudeInboxBorrowedPin(pin), { ok: false, refusal: "pin-fields" });
    assert.deepEqual(preflightWindowsClaudeInboxBorrowed(pin, SESSION_ID, ENDPOINT), { code: "not-sent-pin", bytesWritten: 0 });
  }
  assert.equal(reads, 0);
});

/* ------------------------------------------------------- retained bounds */

test("bounds: the landed message limits are retained, and no clock or native limit is advertised", () => {
  assert.deepEqual(WINDOWS_CLAUDE_INBOX_BORROWED_CANDIDATE_KEYS, ["SessionId", "Endpoint", "Token"]);
  assert.equal(LIMITS.candidateKeyCount, WINDOWS_CLAUDE_INBOX_BORROWED_CANDIDATE_KEYS.length);
  assert.equal(LIMITS.contentMaxBytes, 65536);
  assert.equal(LIMITS.frameMaxBytes, 131072);
  assert.equal(LIMITS.totalMaxBytes, 262144);
  assert.equal(LIMITS.tokenMinChars, 8);
  assert.equal(LIMITS.tokenMaxChars, 4096);
  assert.equal(LIMITS.pathMaxChars, 512);
  assert.equal(LIMITS.slotMaxChars, 128);
  // No deadline, grace, slice, budget, or native name bound survives: this
  // build has no transport and makes no timing claim.
  for (const absent of ["budgetMaxMs", "cancelGraceMs", "waitSliceMs", "workBudgetMaxMs", "imageNameMaxChars"]) {
    assert.ok(!(absent in LIMITS), absent);
  }
  assert.equal(
    WINDOWS_CLAUDE_INBOX_BORROWED_TOKEN_PS_PATTERN,
    String.raw`^[A-Za-z0-9+/=_.~-]{8,4096}\z`,
  );
  // The .NET grammars are exactly these literals: a future transport can render
  // them unchanged, and none of them can be widened by a caller-supplied value.
  assert.equal(WINDOWS_CLAUDE_INBOX_BORROWED_PID_PS_PATTERN, String.raw`^[1-9][0-9]{0,9}\z`);
  assert.equal(WINDOWS_CLAUDE_INBOX_BORROWED_TICKS_PS_PATTERN, String.raw`^[1-9][0-9]{0,18}\z`);
  assert.equal(WINDOWS_CLAUDE_INBOX_BORROWED_DECIMAL_PS_PATTERN, String.raw`^(?:0|[1-9][0-9]{0,19})\z`);
  assert.equal(
    WINDOWS_CLAUDE_INBOX_BORROWED_SLOT_PS_PATTERN,
    String.raw`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\z`,
  );
  assert.equal(
    WINDOWS_CLAUDE_INBOX_BORROWED_PATH_PS_PATTERN,
    String.raw`^[A-Za-z]:\\[^"<>|?*:\x00-\x1f\x7f]{1,510}\z`,
  );
});

/* -------------------------------------------------------------- admission */

test("a complete pin and matching announcement are not running-image proof", () => {
  assert.deepEqual(preflightWindowsClaudeInboxBorrowed(basePin(), SESSION_ID, ENDPOINT), {
    code: "not-sent-image-unbound",
    bytesWritten: 0,
  });
  assert.deepEqual(preflightWindowsClaudeInboxBorrowed(basePin(), SESSION_ID.toUpperCase(), ENDPOINT), {
    code: "not-sent-candidate",
    bytesWritten: 0,
  });
});

test("admission: closed refusals only, no success and no byte", () => {
  // Every malformed or partial pin is refused before any other check.
  for (const pin of [undefined, null, 7, "pin", [], {}, { ...basePin(), Extra: "x" }]) {
    assert.deepEqual(preflightWindowsClaudeInboxBorrowed(pin, SESSION_ID, ENDPOINT), {
      code: "not-sent-pin",
      bytesWritten: 0,
    });
  }
  // A valid pin with any non-matching announcement is a candidate refusal.
  for (const [session, endpoint] of [
    [SESSION_ID, `${WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX}a.`],
    [SESSION_ID, "\\\\.\\pipe\\GLOBAL\\a"],
    [SESSION_ID, ENDPOINT.toUpperCase()],
    [SESSION_ID, 7],
    [undefined, ENDPOINT],
    ["01234567-89ab-cdef-0123-456789abcdee", ENDPOINT],
  ] as const) {
    assert.deepEqual(preflightWindowsClaudeInboxBorrowed(basePin(), session, endpoint), {
      code: "not-sent-candidate",
      bytesWritten: 0,
    });
  }
  // The exact match still refuses: the pin's image fingerprint is not proof of
  // the running image, and there is no other path to a positive outcome.
  const outcome = preflightWindowsClaudeInboxBorrowed(basePin(), SESSION_ID, ENDPOINT);
  assert.equal(outcome.code, "not-sent-image-unbound");
  assert.equal(outcome.bytesWritten, 0);
  assert.deepEqual(Object.keys(outcome).sort(), ["bytesWritten", "code"], "the outcome carries no handle or evidence");
  for (const forbidden of ["ok", "proved", "sent", "sent-unconfirmed", "unknown", "delivered", "accepted"]) {
    assert.notEqual(outcome.code as string, forbidden);
  }
  // The module exposes no success value at all.
  for (const value of Object.values(admissionModule)) {
    if (typeof value === "string") {
      assert.ok(!/^(ok|proved|sent|sent-unconfirmed|delivered)$/u.test(value), value);
    }
  }
});

/* ------------------------------------------------- inactive module surface */

test("inactive: closed export surface, no imports, no native capability, and no product caller", () => {
  assert.deepEqual(Object.keys(admissionModule).sort(), [
    "WINDOWS_CLAUDE_INBOX_BORROWED_CANDIDATE_KEYS",
    "WINDOWS_CLAUDE_INBOX_BORROWED_DECIMAL_PS_PATTERN",
    "WINDOWS_CLAUDE_INBOX_BORROWED_ENDPOINT_REFUSALS",
    "WINDOWS_CLAUDE_INBOX_BORROWED_LIMITS",
    "WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX",
    "WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PS_PATTERN",
    "WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_SEGMENT_MAX",
    "WINDOWS_CLAUDE_INBOX_BORROWED_PATH_PS_PATTERN",
    "WINDOWS_CLAUDE_INBOX_BORROWED_PID_PS_PATTERN",
    "WINDOWS_CLAUDE_INBOX_BORROWED_PIN_FIELDS",
    "WINDOWS_CLAUDE_INBOX_BORROWED_PIN_REFUSALS",
    "WINDOWS_CLAUDE_INBOX_BORROWED_SESSION_UUID_PS_PATTERN",
    "WINDOWS_CLAUDE_INBOX_BORROWED_SLOT_PS_PATTERN",
    "WINDOWS_CLAUDE_INBOX_BORROWED_TICKS_PS_PATTERN",
    "WINDOWS_CLAUDE_INBOX_BORROWED_TOKEN_PS_PATTERN",
    "isWindowsClaudeInboxBorrowedSessionId",
    "parseWindowsClaudeInboxBorrowedEndpoint",
    "parseWindowsClaudeInboxBorrowedPin",
    "preflightWindowsClaudeInboxBorrowed",
  ]);
  assert.deepEqual(
    Object.entries(admissionModule)
      .filter(([, value]) => typeof value === "function")
      .map(([name]) => name)
      .sort(),
    [
      "isWindowsClaudeInboxBorrowedSessionId",
      "parseWindowsClaudeInboxBorrowedEndpoint",
      "parseWindowsClaudeInboxBorrowedPin",
      "preflightWindowsClaudeInboxBorrowed",
    ],
  );

  const moduleText = readFileSync(MODULE_SOURCE_PATH, "utf8");
  assert.ok(moduleText.endsWith("\n") && !moduleText.endsWith("\n\n"));
  assert.doesNotMatch(moduleText, /^\s*import\b|\brequire\(|\bimport\(/mu, "no imports at all");
  const moduleCode = moduleText
    .split("\n")
    .filter((line) => !/^\s*(\/\*|\*|\/\/)/u.test(line))
    .join("\n");
  assert.doesNotMatch(
    moduleCode,
    /child_process|node:net|node:fs|node:path|\bspawn\(|(?<![.\w])exec\(|\bfetch\(|new Function|\beval\(|\bprocess\.|\bconsole\.|Date\.now|performance\.now/u,
  );
  // No native transport, proof, or deadline machinery of any kind survives in
  // code (comments may name what is missing).
  for (const absent of [
    "CreateFileW",
    "OpenProcess",
    "WriteFile",
    "GetNamedPipeServerProcessId",
    "GetProcessTimes",
    "QueryFullProcessImageNameW",
    "SupDef",
    "PowerShell",
    "powershell",
    "runspace",
    "SupBorrowed",
    "Stopwatch",
    "CancellationToken",
    "deadline",
    "TerminateProcess",
    "DuplicateHandle",
    "CancelIoEx",
    "GetOverlappedResult",
    "AllocHGlobal",
  ]) {
    assert.ok(!moduleCode.includes(absent), `the admission module must not name ${absent} in code`);
  }
  // The module is named by no product source, and no product source wires it. The
  // exceptions are the inert borrowed transport and its inert callback adapter, which
  // reuse only its pure grammars (and whose own suites prove they have no product caller).
  for (const file of listTs(join(PROJECT_ROOT, "src"))) {
    if (file === MODULE_SOURCE_PATH) continue;
    const text = readFileSync(file, "utf8");
    if (file === TRANSPORT_SOURCE_PATH) {
      const named = [...text.matchAll(/^import \{([^}]*)\} from "\.\/native-windows-claude-inbox-borrowed";\r?$/gmu)];
      assert.equal(named.length, 1, "the transport imports the admission module once");
      assert.deepEqual(named[0]![1]!.split(",").map((name) => name.trim()).filter((name) => name !== "").sort(), [
        "WINDOWS_CLAUDE_INBOX_BORROWED_LIMITS",
        "parseWindowsClaudeInboxBorrowedEndpoint",
        "parseWindowsClaudeInboxBorrowedPin",
        "type WindowsClaudeInboxBorrowedPin",
      ]);
    } else if (file === SENDER_SOURCE_PATH) {
      const named = [...text.matchAll(/^import \{([^}]*)\} from "\.\/native-windows-claude-inbox-borrowed";\r?$/gmu)];
      assert.equal(named.length, 1, "the adapter imports the admission module once");
      assert.deepEqual(named[0]![1]!.split(",").map((name) => name.trim()).filter((name) => name !== "").sort(), [
        "parseWindowsClaudeInboxBorrowedEndpoint",
        "parseWindowsClaudeInboxBorrowedPin",
        "type WindowsClaudeInboxBorrowedPin",
      ]);
    } else {
      assert.ok(!text.includes("native-windows-claude-inbox-borrowed"), `${file} must not import the inactive module`);
    }
    assert.ok(!text.includes("preflightWindowsClaudeInboxBorrowed"), `${file} must not call the admission check`);
    assert.ok(!text.includes("SupBorrowed"), `${file} must not wire a borrowed transport`);
  }
});

function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTs(path));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}
