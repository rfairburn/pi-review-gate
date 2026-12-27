/**
 * Batched EOL-only Git plumbing. `ls-files --eol` resolves the source rule;
 * `check-attr --all` gates out filter/ident/encoding. Source probes take no
 * optional locks and cannot fetch. Conversion runs on opaque names in owned
 * scratch using only those EOL rules and the effective EOL configuration.
 *
 * When the caller declares the `.gitattributes` files it installs or deletes,
 * the paths they govern resolve their checkout rule against an owned shadow
 * attribute view instead: a scratch directory holding the governing attribute
 * files exactly as they will read after that install, and nothing else. Git
 * itself resolves that view through its own rule engine, so the source's
 * `info/attributes`, system, and global files keep their precedence and a
 * staged copy still answers after its worktree file disappears. A view that
 * cannot represent a governing file declines, and the caller keeps raw.
 *
 * `update-index --info-only` hashes the caller's pinned bytes with the actual
 * stage-0 blob seeded, preserving Git's auto-mode safeguard. `checkout-index`
 * renders checkout bytes and verified raw (`-text`) companions in batches;
 * they live in the scratch tree until close. Uncertain evidence declines.
 *
 * A killed child that is not seen to close is not a declined path: the call
 * rejects with `cleanup_unconfirmed`, the batch starts nothing more, and its
 * scratch folder is kept and named (#1321).
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { boundKilledChild } from "../capture";
import { GitCheckpointError, isCleanupUnconfirmed, settleAll } from "../checkpoint/errors";
import type { CheckoutEolConfig } from "./checkout-eol-config";

export type { CheckoutEolConfig } from "./checkout-eol-config";

// Git's resolved line-ending actions (`ls-files --eol` attr/).
const RULES = [
  "", "-text", "text", "text=auto", "text eol=lf", "text eol=crlf",
  "text=auto eol=lf", "text=auto eol=crlf",
] as const;
type EolRule = typeof RULES[number];
const KNOWN_RULES: ReadonlySet<string> = new Set(RULES);

/** Why a path or rendering keeps byte-exact handling instead of Git's answer. */
export type EolDeclineReason =
  | "unsafe-path"                // not a safe repository-relative name
  | "attr-resolution-missing"    // check-attr could not be read for this batch
  | "conversion-managed"         // filter, ident, or working-tree-encoding is in play
  | "attr-evidence-incomplete"   // a governing .gitattributes is unmerged or unreadable
  | "index-evidence-incomplete"  // Git reported no single stage-0 record
  | "object-unreadable"          // blob or stage-0 object is missing, or is not a blob
  | "stage0-binary"              // binary stage-0 blob: conservative carriage-return guard
  | "unsupported-rule"           // ls-files --eol reported a rule outside the set
  | "config-untrusted"           // the result depends on core.autocrlf/core.eol, unknown
  | "binary-content"             // content carries NUL: exact bytes are preserved
  | "identity-mismatch"          // a rendering that must not convert did convert
  | "scratch-unavailable"        // the scratch repository could not be created
  | "batch-failed";              // the batch itself failed; nothing was established

interface EolFacts {
  readonly rule: EolRule;
  readonly stageZeroOid: string | null;
  readonly reason: EolDeclineReason | null;
}

/** Check-in input: the guarded working-tree bytes, already read by the caller. */
export interface EolCleanInput {
  readonly path: string;
  /** The exact bytes whose raw identity the caller verified. */
  readonly bytes: Buffer;
}

export interface EolCleanResult {
  readonly path: string;
  /** Blob id Git would store for those bytes, or null to keep raw comparison. */
  readonly canonicalOid: string | null;
  /** Null when Git answered; otherwise why the path keeps byte-exact handling. */
  readonly reason: EolDeclineReason | null;
}

/** Render using the resolved rule, or verify exact blob bytes with `rawOnly`. */
export interface EolCheckoutInput {
  /** Validated repository-relative path. */
  readonly path: string;
  /** Blob to render, resolved read-only through the source or given object stores. */
  readonly oid: string;
  readonly rawOnly?: boolean;
  /** Report the rule's separator even when the stored content has no LF to convert. */
  readonly detectCrlf?: boolean;
}

export interface EolCheckoutResult {
  readonly path: string;
  /** Verified regular scratch file; read before closing the batch. */
  readonly out: string | null;
  /** Blob id of the rendered bytes, established by re-hashing the output. */
  readonly outOid: string | null;
  /** Size of the rendered bytes. */
  readonly size: number;
  readonly crlf?: boolean;
  /** Null when the rendering succeeded. */
  readonly reason: EolDeclineReason | null;
}

export interface LandingEolBatch {
  /** What `git add` would store for the given bytes, in input order. */
  canonical(inputs: readonly EolCleanInput[]): Promise<EolCleanResult[]>;
  /** What `git checkout` would write, or the raw blob bytes, in input order. */
  checkout(inputs: readonly EolCheckoutInput[]): Promise<EolCheckoutResult[]>;
  /**
   * Reap children and remove the scratch repository this instance created.
   * Rejects with `cleanup_unconfirmed`, keeping it, if a child may still be live.
   */
  close(): Promise<void>;
}

export interface LandingEolBatchOptions {
  /** Canonical source checkout root: the only place read-only probes run. */
  readonly sourceRoot: string;
  /** The source checkout's effective line-ending configuration. */
  readonly config: CheckoutEolConfig;
  readonly signal?: AbortSignal;
  /** Object format of the captured wave when rendering its stored blobs. */
  readonly objectFormat?: "sha1" | "sha256";
  /** Additional read-only object directories (e.g. the wave's integrated tree). */
  readonly alternates?: readonly string[];
  /**
   * Files this transaction installs (`oid`) or deletes (`null`). Only directory
   * `.gitattributes` and the configured attributes path govern checkout rules.
   * Check-in answers always use the rules in force today.
   */
  readonly attrChanges?: readonly EolAttrChange[];
  /** Touched paths whose final content is unknown if they govern attributes. */
  readonly undecidedAttrs?: ReadonlySet<string>;
}

/** A candidate attribute file the transaction will replace with `oid` or remove. */
export interface EolAttrChange {
  readonly path: string;
  readonly oid: string | null;
}

// ── shared helpers ───────────────────────────────────────────────────────────

const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
/** A well-formed object id: anything else can never be resolved, whatever Git says. */
const isOid = (value: string): boolean => SHA1_RE.test(value) || SHA256_RE.test(value);

const CHUNK = 64 * 1024;
const TIMEOUT_MS = 30_000;
const MAX_PATHS = 256;
const ARGV_BUDGET = 32 * 1024;
/** An attribute file larger than this is not evidence a probe can be trusted for. */
const MAX_ATTR_BYTES = 256 * 1024;

/**
 * Encoded cost of one argument in an argument vector, with slack for the
 * separator. Budgets are counted in encoded bytes, never UTF-16 code units.
 */
const argvCost = (value: string): number => Buffer.byteLength(value, "utf8") + 16;

/** The blob id Git would give these bytes in a repository of this format. */
function blobId(bytes: Buffer, format: "sha1" | "sha256"): string {
  return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/**
 * Scan one scratch output file without following symlinks: its size, its blob
 * id, and whether it carries a NUL byte. Everything needed to trust a rendering,
 * established in a single bounded pass.
 */
async function scanFile(path: string, format: "sha1" | "sha256", expected?: BigIntStats):
  Promise<{ ok: true; size: number; oid: string; nul: boolean } | { ok: false }> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return { ok: false };
  }
  try {
    // Exact ids: rounding NTFS file ids above 2^53 could hide a substituted file.
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) return { ok: false };
    if (expected && (info.dev !== expected.dev || info.ino !== expected.ino || info.size !== expected.size)) return { ok: false };
    const size = Number(info.size);
    const hash = createHash(format).update(`blob ${size}\0`);
    const buffer = Buffer.alloc(CHUNK);
    let read = 0;
    let nul = false;
    while (read < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - read), read);
      if (bytesRead === 0) return { ok: false };
      read += bytesRead;
      const piece = buffer.subarray(0, bytesRead);
      hash.update(piece);
      if (!nul && piece.includes(0)) nul = true;
    }
    if ((await handle.read(buffer, 0, 1, read)).bytesRead !== 0) return { ok: false };
    return { ok: true, size, oid: hash.digest("hex"), nul };
  } catch {
    return { ok: false };
  } finally {
    await handle.close();
  }
}

function isSafeRelPath(value: string): boolean {
  // A name so long that its own governing `.gitattributes` argument would
  // outgrow the whole argument-vector budget cannot be probed at all.
  if (value.length === 0 || argvCost(`${value}/.gitattributes`) + 1 > ARGV_BUDGET) return false;
  // The protocol is literal and NUL-framed. Windows additionally treats
  // backslashes and colons as path syntax, not filename bytes.
  if (value.includes("\0") || value.startsWith("/") || (process.platform === "win32" && /[:\\]/.test(value))) return false;
  for (const segment of value.split("/")) {
    if (segment === "" || segment === "." || segment === ".." || segment === ".git") return false;
  }
  return true;
}

/** Directories whose `.gitattributes` can govern a repository-relative path. */
function governingDirs(path: string): string[] {
  const dirs = [""];
  let depth = path.indexOf("/");
  while (depth > 0) {
    dirs.push(path.slice(0, depth));
    depth = path.indexOf("/", depth + 1);
  }
  return dirs;
}

const attrPathFor = (dir: string): string => (dir === "" ? ".gitattributes" : `${dir}/.gitattributes`);

/** Read governing attribute bytes without following symlinks or opening a blocking FIFO. */
async function worktreeBlobOid(root: string, relPath: string, format: "sha1" | "sha256"):
  Promise<string | null | "unreadable"> {
  const target = isAbsolute(relPath) ? relPath : join(root, relPath);
  let info;
  try {
    info = await lstat(target, { bigint: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  if (!info.isFile() || info.size > MAX_ATTR_BYTES) return "unreadable";
  const scan = await scanFile(target, format, info);
  return scan.ok ? scan.oid : "unreadable";
}

/** Chunk values by count and by a byte budget, for a uniform per-value cost. */
function chunk<T>(values: readonly T[], size: number, budget: number, cost: (value: T) => number): T[][] {
  const out: T[][] = [];
  let current: T[] = [];
  let used = 0;
  for (const value of values) {
    const next = cost(value) + 1;
    if (current.length > 0 && (current.length >= size || used + next > budget)) {
      out.push(current);
      current = [];
      used = 0;
    }
    current.push(value);
    used += next;
  }
  if (current.length > 0) out.push(current);
  return out;
}

/** Verify each complete `cat-file --batch` blob frame against its reported ID,
 *  keeping the bytes Git actually emitted for the ones that verified. */
function readableBlobs(stdout: Buffer, format: "sha1" | "sha256"): Map<string, Buffer> {
  const readable = new Map<string, Buffer>();
  let pos = 0;
  while (pos < stdout.length) {
    const end = stdout.indexOf(10, pos);
    if (end < 0) break;
    const fields = stdout.toString("ascii", pos, end).split(" ");
    pos = end + 1;
    const [oid, type, sizeText] = fields;
    if (oid === undefined || type === undefined) break;
    if (fields.length === 2 && type === "missing") continue;
    if (fields.length !== 3 || type !== "blob") break;
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || size < 0 || pos + size >= stdout.length || stdout[pos + size] !== 10) break;
    const bytes = stdout.subarray(pos, pos + size);
    if (size <= MAX_ATTR_BYTES && blobId(bytes, format) === oid) readable.set(oid, Buffer.from(bytes));
    pos += size + 1;
  }
  return readable;
}

// ── configuration gate ───────────────────────────────────────────────────────

const AUTOCRLF_RE = /^(?:true|false|yes|no|on|off|1|0|input)$/i;
const AUTOCRLF_ON_RE = /^(?:true|yes|on|1|input)$/i;
const CORE_EOL_RE = /^(?:lf|crlf|native)$/i;

/** Auto modes consult the stage-0 blob, including implicit `core.autocrlf`. */
function ruleUsesStageZeroHistory(rule: EolRule, config: CheckoutEolConfig): boolean {
  return rule.startsWith("text=auto") || (rule === "" && AUTOCRLF_ON_RE.test(config.autocrlf));
}

/** Whether this rule rewrites line endings at all, given the checkout config. */
function ruleConverts(rule: EolRule, config: CheckoutEolConfig): boolean {
  if (rule === "") return AUTOCRLF_ON_RE.test(config.autocrlf);
  return rule !== "-text";
}

// ── process runner ───────────────────────────────────────────────────────────

function sourceProbeEnv(alternates: readonly string[], sourceCwd?: string): NodeJS.ProcessEnv {
  // Preserve effective source settings other than real side effects. Trace2
  // can write via config even with no trace variable set, hence explicit 0s.
  const readOnly = {
    GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "",
    GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0",
  };
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const lookup = process.platform === "win32" ? key.toUpperCase() : key;
    // GIT_CONFIG redirects only `git config`, not actual attribute lookup.
    if (value !== undefined && lookup !== "GIT_CONFIG"
      && !Object.hasOwn(readOnly, lookup) && !/^GIT_(?:TRACE|ATTR_TRACE)/.test(lookup)) {
      env[lookup.startsWith("GIT_") ? lookup : key] = value;
    }
  }
  Object.assign(env, readOnly);
  // A viewed probe changes only the worktree, so a source-relative Git input
  // must keep pointing where the source probes resolve it. Without this a
  // relative `GIT_INDEX_FILE` would answer from a different index than the one
  // the batch stamped, and a relative global or system settings file would move.
  if (sourceCwd !== undefined) {
    for (const key of ["GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
      "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]) {
      const value = env[key];
      if (value !== undefined && value !== "" && !isAbsolute(value)) env[key] = join(sourceCwd, value);
    }
  }
  // Only owned stores are ever attached, and only for the overlay probes below.
  if (alternates.length > 0) {
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = [env.GIT_ALTERNATE_OBJECT_DIRECTORIES, ...alternates.map(quoteAlternate)]
      .filter((part): part is string => part !== undefined && part !== "").join(delimiter);
  }
  return env;
}

interface CommandResult {
  readonly ok: boolean;
  readonly stdout: Buffer;
  /** The process's own status, or null when the run never got one. */
  readonly exitCode?: number | null;
}

const failedCommand: CommandResult = { ok: false, stdout: Buffer.alloc(0) };

interface CommandOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly input?: Buffer;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
  /** Receives every spawned child so the instance can reap them on close. */
  readonly track?: (child: ChildProcess) => void;
}

/**
 * Bound output and reap the child on close, even after abort or timeout. The
 * wait after any kill is bounded too: a child that is not seen to close rejects
 * with `cleanup_unconfirmed`, never an ordinary failed command.
 */
function runCommand(command: string, args: readonly string[], options: CommandOptions): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve(failedCommand);
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      });
    } catch {
      resolve(failedCommand);
      return;
    }
    options.track?.(child);

    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    const kill = (): void => {
      failed = true;
      // A refused kill reports an `error`, which must not send another.
      if (bound.started()) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone; `close` still decides when the caller is released.
      }
    };
    const settle = (): void => {
      clearTimeout(timer);
      bound.end();
      options.signal?.removeEventListener("abort", kill);
    };
    // Counts every kill, including the one `close()` sends to a tracked child.
    const bound = boundKilledChild(child, (error) => {
      settle();
      reject(error);
    });
    const timer = setTimeout(kill, TIMEOUT_MS);
    child.once("close", (exitCode) => {
      settle();
      resolve({ ok: !failed && exitCode === 0, stdout: Buffer.concat(chunks), exitCode: failed ? null : exitCode });
    });

    options.signal?.addEventListener("abort", kill, { once: true });
    child.on("error", kill);
    child.stdout?.on("data", (piece: Buffer | string) => {
      const data = Buffer.isBuffer(piece) ? piece : Buffer.from(String(piece));
      size += data.length;
      if (size > options.maxOutputBytes) {
        kill();
        return;
      }
      chunks.push(data);
    });
    // stderr is drained and discarded: these commands never need it, and an
    // unreadable pipe would hold `close` open forever.
    child.stderr?.on("data", () => { /* drain */ });
    // EPIPE fails the command but still waits for close.
    if (child.stdin !== null) {
      child.stdin.on("error", kill);
      try {
        child.stdin.end(options.input);
      } catch {
        kill();
      }
    }
  });
}

// ── output parsing ───────────────────────────────────────────────────────────

const nulList = (values: readonly string[]): Buffer =>
  Buffer.from(values.map((value) => `${value}\0`).join(""), "utf8");

/** Newline-separated stdin, for the plumbing that reads one item per line. */
const lines = (values: Iterable<string>): Buffer => Buffer.from(`${[...values].join("\n")}\n`, "utf8");

function splitNul(stdout: Buffer): string[] {
  if (stdout.length === 0) return [];
  if (stdout.at(-1) !== 0) throw new Error("Incomplete NUL-delimited Git output");
  const parts = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout).split("\0");
  if (parts.at(-1) === "") parts.pop();
  return parts;
}

interface ConfiguredAttributesFile {
  readonly path: string;
  readonly entry: string | null;
  readonly target: string | null;
}

/** Configured name and current target; null if disabled, undefined if unverified. */
async function readConfiguredAttributesFile(sourceRoot: string,
  probe: (args: readonly string[]) => Promise<CommandResult>): Promise<ConfiguredAttributesFile | null | undefined> {
  const result = await probe(["config", "--null", "--path", "--get", "core.attributesFile"]);
  if (result.exitCode === 1 && result.stdout.length === 0) return null;
  if (!result.ok) return undefined;
  try {
    const paths = splitNul(result.stdout);
    if (paths.length !== 1) return undefined;
    const name = paths[0]!;
    if (name === "") return null;
    // On POSIX, the kernel follows an alias before interpreting a following
    // `..`. Preserve that spelling both here and when rebinding the Git probe.
    const path = process.platform === "win32" ? resolve(sourceRoot, name)
      : isAbsolute(name) ? name : `${sourceRoot}${sep}${name}`;
    const leaf = basename(path);
    // Resolve only the parent to identify an edit to the configured entry
    // itself, without following a symlink at the leaf.
    const entryPath = path.endsWith(sep) || leaf === "." || leaf === ".." ? null
      : await realpath(dirname(path)).then((parent) => join(parent, leaf), () => null);
    // A transaction can add both the file and its parent directories. Resolve
    // the existing prefix so a directory alias still identifies that addition.
    const missing: string[] = [];
    let cursor = path;
    let links = 0;
    for (;;) {
      // A terminal POSIX slash requires a directory, not a regular rule file.
      // A directory with a pending suffix can still lead to a rule file.
      if (process.platform !== "win32" && missing.length === 0 && cursor.endsWith(sep)) {
        return { path, entry: entryPath, target: null };
      }
      try {
        const existing = await realpath(cursor);
        return { path, entry: entryPath, target: join(existing, ...missing.reverse()) };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOTDIR") return { path, entry: null, target: null };
        if (code !== "ENOENT") throw error;
      }
      // A dangling alias exists even though realpath cannot reach its target.
      const entry = await lstat(cursor).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      const parent = dirname(cursor);
      if (entry !== null) {
        if (!entry.isSymbolicLink() || ++links > 40) return undefined;
        const destination = await readlink(cursor);
        // Keep the unresolved suffix and let realpath interpret the link's
        // destination, including any intervening symlinks before `..`.
        cursor = isAbsolute(destination) ? destination : `${await realpath(parent)}${sep}${destination}`;
        continue;
      }
      if (parent === cursor) return { path, entry: null, target: null };
      const component = basename(cursor);
      if (component === "." || component === "..") return undefined;
      missing.push(component);
      cursor = parent;
    }
  } catch {
    return undefined;
  }
}

function sameAttributePath(absolute: string, other: string | null): boolean {
  return other !== null && (process.platform === "win32"
    ? absolute.toLowerCase() === other.toLowerCase() : absolute === other);
}

function namesConfiguredEntry(absolute: string, configured: ConfiguredAttributesFile): boolean {
  return sameAttributePath(absolute, configured.path) || sameAttributePath(absolute, configured.entry);
}

function namesConfiguredAttributes(sourceRoot: string, path: string, configured: ConfiguredAttributesFile | null): boolean {
  if (configured === null) return false;
  const absolute = resolve(sourceRoot, path);
  return namesConfiguredEntry(absolute, configured) || sameAttributePath(absolute, configured.target);
}

/** A pending configured-file change invalidates old-rule result equality repository-wide. */
export async function pendingChangesAffectConfiguredAttrs(sourceRoot: string,
  changes: ReadonlySet<string>, signal?: AbortSignal): Promise<boolean> {
  // Directory ancestry already disables old-rule result equality for a root change.
  if (changes.size === 0 || changes.has(".gitattributes")) return false;
  const configured = await readConfiguredAttributesFile(sourceRoot, (args) => runCommand("git", args, {
    cwd: sourceRoot, env: sourceProbeEnv([]), signal, maxOutputBytes: 64 * 1024,
  }));
  return configured === undefined || [...changes].some((path) => namesConfiguredAttributes(sourceRoot, path, configured));
}

const splitLines = (stdout: Buffer): string[] =>
  stdout.toString("utf8").split("\n").filter((line) => line !== "");

/** `<mode> <oid> <stage>\t<path>` */
function parseStageEntry(entry: string): { mode: string; oid: string; stage: number; path: string } | null {
  const tab = entry.indexOf("\t");
  if (tab < 0) return null;
  const fields = entry.slice(0, tab).split(" ");
  const path = entry.slice(tab + 1);
  const [mode, oid, stageText] = fields;
  if (path === "" || mode === undefined || oid === undefined || stageText === undefined || fields.length !== 3) return null;
  const stage = Number(stageText);
  if (!Number.isInteger(stage) || stage < 0 || stage > 3) return null;
  if (!SHA1_RE.test(oid) && !SHA256_RE.test(oid)) return null;
  if (!/^[0-7]{6}$/.test(mode)) return null;
  return { mode, oid, stage, path };
}

/** `i/<class> w/<class> attr/<tokens>\t<path>` */
function parseEolEntry(entry: string): { indexEol: string; rule: string; path: string } | null {
  const match = /^i\/(\S*)\s+w\/(\S*)\s+attr\/([^\t]*)\t/.exec(entry);
  if (!match) return null;
  // The attr column is space-padded; internal spaces are part of the rule.
  return { indexEol: match[1]!, rule: match[3]!.replace(/ +$/, ""), path: entry.slice(match[0].length) };
}

/** `<object> <type|missing> [<size>]` from `cat-file --batch-check`. */
function parseBatchCheck(stdout: Buffer): Map<string, string> {
  const result = new Map<string, string>();
  for (const line of splitLines(stdout)) {
    const fields = line.split(" ");
    if (fields.length >= 2) result.set(fields[0]!, fields[1]!);
  }
  return result;
}

function stageZeroDecline(entries: readonly { mode: string; oid: string; stage: number }[], indexEol: string,
  objects: ReadonlyMap<string, string>): EolDeclineReason | null {
  const [only] = entries;
  if (entries.length !== 1 || only!.stage !== 0) return "index-evidence-incomplete";
  if (only!.mode !== "100644" && only!.mode !== "100755") return "index-evidence-incomplete";
  // Keep binary paths byte-exact; i/none alone cannot prove a readable blob.
  if (indexEol === "-text") return "stage0-binary";
  if (indexEol === "none") return objects.get(only!.oid) === "blob" ? null : "object-unreadable";
  return indexEol === "lf" || indexEol === "crlf" || indexEol === "mixed" ? null : "index-evidence-incomplete";
}

// ── scratch repository ───────────────────────────────────────────────────────

interface Scratch {
  readonly root: string;
  readonly infoDir: string;
  readonly tmp: string;
  readonly hooks: string;
  readonly home: string;
  readonly emptyFile: string;
  readonly format: "sha1" | "sha256";
}

/**
 * An owned shadow attribute view: a scratch worktree holding only the
 * governing `.gitattributes` files as they will read after this transaction,
 * probed through the source's own `$GIT_DIR`. `unresolved` names the attribute
 * files the view could not represent, so only the paths under them decline.
 */
interface AttrView {
  readonly gitDir: string;
  readonly workTree: string;
  readonly unresolved: ReadonlySet<string>;
  /** The absolute `core.attributesFile` pathname for viewed probes. */
  readonly attributesFile: string | null;
}

/** Never inherit Git settings here: only the resolved EOL values are replayed. */
function scratchEnv(scratch: Scratch, config: CheckoutEolConfig, indexFile: string,
  alternates: readonly string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // Process-locating variables only; none of them is a Git setting.
  for (const key of ["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "CYGWIN", "MSYS"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.HOME = scratch.home;
  env.XDG_CONFIG_HOME = join(scratch.home, ".config");
  env.XDG_CACHE_HOME = join(scratch.home, ".cache");
  env.TMPDIR = scratch.tmp;
  env.TEMP = scratch.tmp;
  env.TMP = scratch.tmp;
  // Never discover a repository above the scratch tree, whatever happened to it.
  env.GIT_CEILING_DIRECTORIES = dirname(scratch.root);
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_ATTR_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = scratch.emptyFile;
  env.GIT_CONFIG_SYSTEM = scratch.emptyFile;
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_ALLOW_PROTOCOL = "";
  env.GIT_INDEX_FILE = indexFile;
  if (alternates.length > 0) env.GIT_ALTERNATE_OBJECT_DIRECTORIES = alternates.join(delimiter);
  const injected: Array<[string, string]> = [["core.hookspath", scratch.hooks]];
  // Only values Git can certainly parse are handed to it; a rule that needs an
  // unparseable setting declines earlier instead.
  if (config.autocrlf !== "" && AUTOCRLF_RE.test(config.autocrlf)) injected.push(["core.autocrlf", config.autocrlf]);
  if (config.eol !== "" && CORE_EOL_RE.test(config.eol)) injected.push(["core.eol", config.eol]);
  env.GIT_CONFIG_COUNT = String(injected.length);
  injected.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/** `GIT_ALTERNATE_OBJECT_DIRECTORIES` separates on `:`, so such a path is quoted. */
const quoteAlternate = (path: string): string => `"${path.replace(/["\\]/g, "\\$&")}"`;

// ── the batch engine ─────────────────────────────────────────────────────────

class ClosedError extends Error {
  constructor() {
    super("landing eol batch is closed");
    this.name = "ClosedError";
  }
}

interface SourceInfo {
  /** The source object store, or null when it could not be located. */
  readonly objects: string | null;
  /** The source repository's own `$GIT_DIR`, which the shadow view probes with. */
  readonly gitDir: string | null;
  /** This repository's `info/attributes`, or null when it cannot be located. */
  readonly infoAttrs: string | null;
  readonly index: string | null;
  readonly format: "sha1" | "sha256";
}

/** One staged check-in or check-out request. */
interface Request {
  readonly path: string;
  readonly synth: string;
  readonly rule: EolRule;
  readonly stageZeroOid: string | null;
  readonly oid: string | null;
  readonly rawOnly: boolean;
  readonly detectCrlf?: boolean;
  readonly bytes: Buffer | null;
  decline: EolDeclineReason | null;
}

export function createLandingEolBatch(options: LandingEolBatchOptions): LandingEolBatch {
  const { config } = options;
  const live = new Set<ChildProcess>();

  /** Install candidates, keyed by repository-relative path. */
  const attrChanges = new Map<string, string | null>();
  /** A declared change this module cannot name: never a rule, only raw bytes. */
  const attrUnknown = new Set(options.undecidedAttrs);
  for (const change of options.attrChanges ?? []) {
    const named = isSafeRelPath(change.path) && (change.oid === null || isOid(change.oid));
    if (named) attrChanges.set(change.path, change.oid);
    else attrUnknown.add(change.path);
  }

  let closed = false;
  let sequence = 0;
  let scratchPromise: Promise<Scratch | null> | undefined;
  let sourceInfo: Promise<SourceInfo> | undefined;
  let closePromise: Promise<void> | null = null;
  let scratchRoot: string | undefined;
  /** Set once a child may still be live: nothing more runs, and scratch is kept. */
  let unconfirmed: GitCheckpointError | undefined;
  /** Batches are serialized: the scratch attributes file is shared state. */
  let chain: Promise<unknown> = Promise.resolve();

  const track = (child: ChildProcess): void => {
    live.add(child);
    child.once("close", () => live.delete(child));
  };

  const runOwned = async (args: readonly string[], command: Omit<CommandOptions, "signal" | "track">): Promise<CommandResult> => {
    if (unconfirmed) throw unconfirmed;
    if (closed) return failedCommand;
    try {
      return await runCommand("git", args, { ...command, signal: options.signal, track });
    } catch (error) {
      if (!isCleanupUnconfirmed(error)) throw error;
      throw unconfirmed ??= scratchRoot === undefined ? error
        : new GitCheckpointError(`${error.message}; the temporary folder ${scratchRoot} was kept`, error.reason);
    }
  };

  // The alternates attach only owned stores: the incoming-name overlay, and the
  // object store holding the attribute bytes the shadow view materializes.
  // `view` points Git's own attribute discovery at the owned shadow attribute
  // worktree while keeping the source's `$GIT_DIR`, index, and object stores.
  const sourceProbe = (args: readonly string[], input?: Buffer, alternates: readonly string[] = [],
    view?: AttrView): Promise<CommandResult> =>
    runOwned(["-c", "core.fsmonitor=false",
      // Only the worktree moves into the shadow, so a relative
      // `core.attributesFile` is re-anchored to the source it names.
      ...(view?.attributesFile === null || view?.attributesFile === undefined ? []
        : ["-c", `core.attributesFile=${view.attributesFile}`]),
      ...(view === undefined ? [] : ["--git-dir", view.gitDir, "--work-tree", view.workTree]),
      ...args], {
      cwd: view === undefined ? options.sourceRoot : view.workTree,
      env: sourceProbeEnv(alternates, view === undefined ? undefined : options.sourceRoot),
      input,
      maxOutputBytes: 8 * 1024 * 1024,
    });

  const scratchRun = (scratch: Scratch, indexFile: string, alternates: readonly string[],
    args: readonly string[], input?: Buffer): Promise<CommandResult> =>
    runOwned(args, {
      cwd: scratch.root,
      env: scratchEnv(scratch, config, indexFile, alternates),
      input,
      maxOutputBytes: 8 * 1024 * 1024,
    });

  /** The source object store and object format; the store is a read-only alternate. */
  function readSourceInfo(): Promise<SourceInfo> {
    return (sourceInfo ??= (async (): Promise<SourceInfo> => {
      // One process answers all five questions; a path that contains a line
      // break, or a Git that cannot answer one of them, gets separate probes.
      const combined = await sourceProbe(["rev-parse", "--git-path", "objects", "--show-object-format",
        "--git-path", "info/attributes", "--git-path", "index", "--absolute-git-dir"]);
      const lines = combined.ok ? combined.stdout.toString("utf8").replace(/\r?\n$/, "").split(/\r?\n/) : [];
      const answers = lines.length === 5
        ? lines.map((line): CommandResult => ({ ...combined, stdout: Buffer.from(line, "utf8") }))
        : undefined;
      const [objects, format, info, index, dir] = answers as [CommandResult, CommandResult, CommandResult, CommandResult, CommandResult] | undefined
        ?? await settleAll([
          sourceProbe(["rev-parse", "--git-path", "objects"]),
          sourceProbe(["rev-parse", "--show-object-format"]),
          sourceProbe(["rev-parse", "--git-path", "info/attributes"]),
          sourceProbe(["rev-parse", "--git-path", "index"]),
          sourceProbe(["rev-parse", "--absolute-git-dir"]),
        ]);
      const gitPath = (result: CommandResult): string | null => {
        const path = result.ok ? result.stdout.toString("utf8").replace(/\r?\n$/, "") : "";
        return path === "" ? null : isAbsolute(path) ? path : join(options.sourceRoot, path);
      };
      return {
        objects: gitPath(objects), gitDir: gitPath(dir),
        infoAttrs: gitPath(info), index: gitPath(index),
        format: format.ok && format.stdout.toString("ascii").trim() === "sha256" ? "sha256" : "sha1",
      };
    })());
  }

  function ensureScratch(): Promise<Scratch | null> {
    return (scratchPromise ??= (async (): Promise<Scratch | null> => {
      if (closed) return null;
      const info = await readSourceInfo();
      if (unconfirmed) throw unconfirmed;
      let root: string;
      try {
        root = scratchRoot = await mkdtemp(join(tmpdir(), "prg-eol-"));
      } catch {
        return null;
      }
      const scratch: Scratch = {
        root,
        infoDir: join(root, ".git", "info"),
        tmp: join(root, "tmp"),
        hooks: join(root, "hooks"),
        home: join(root, "home"),
        emptyFile: join(root, "home", "empty"),
        format: options.objectFormat ?? info.format,
      };
      try {
        for (const dir of [scratch.infoDir, scratch.tmp, scratch.hooks, join(scratch.home, ".config")]) {
          await mkdir(dir, { recursive: true });
        }
        await writeFile(scratch.emptyFile, Buffer.alloc(0));
        // Do not spawn after close has swept the live child set.
        const init = await runOwned(
          ["init", "-q", "--template=", "--initial-branch=eol-batch", `--object-format=${scratch.format}`], {
            cwd: root,
            env: scratchEnv(scratch, config, join(scratch.tmp, "init-index"), []),
            maxOutputBytes: 1024 * 1024,
          });
        if (!init.ok || closed) {
          await rm(root, { recursive: true, force: true }).catch(() => undefined);
          scratchRoot = undefined;
          return null;
        }
        return scratch;
      } catch (error) {
        if (isCleanupUnconfirmed(error)) throw error;
        await rm(root, { recursive: true, force: true }).catch(() => undefined);
        scratchRoot = undefined;
        return null;
      }
    })());
  }

  /** Opaque synthetic name; never derived from a caller's path. */
  function nextSynth(kind: "p" | "r"): string {
    sequence += 1;
    return `${kind}${sequence}`;
  }

  /** Read-only object stores the scratch repository may resolve blobs through. */
  async function objectStores(): Promise<string[]> {
    const info = await readSourceInfo();
    const list: string[] = [];
    if (info.objects && (options.objectFormat ?? info.format) === info.format) list.push(quoteAlternate(info.objects));
    for (const extra of options.alternates ?? []) list.push(quoteAlternate(extra));
    return list;
  }

  // ── source facts ───────────────────────────────────────────────────────────

  /**
   * An owned placeholder tree lets Git resolve absent names, without adding
   * them to the source index. `check-attr` alone is ambiguous (`text` versus
   * literal `text=set`) and does not provide the resolved action.
   */
  async function incomingRules(paths: readonly string[], view?: AttrView): Promise<Map<string, string> | null> {
    if (paths.length === 0) return new Map();
    const scratch = await ensureScratch();
    if (scratch === null || scratch.format !== (await readSourceInfo()).format) return null;
    const index = join(scratch.tmp, `incoming-${randomUUID()}`);
    try {
      const empty = await scratchRun(scratch, index, [], ["hash-object", "-w", "--stdin"], Buffer.alloc(0));
      const placeholder = empty.stdout.toString("ascii").trim();
      if (!empty.ok || !isOid(placeholder)) return null;
      const staged = nulList(paths.map((path) => `100644 ${placeholder}\t${path}`));
      if (!(await scratchRun(scratch, index, [], ["update-index", "-z", "--index-info"], staged)).ok) return null;
      const tree = await scratchRun(scratch, index, [], ["write-tree"]);
      const treeOid = tree.stdout.toString("ascii").trim();
      if (!tree.ok || !isOid(treeOid)) return null;
      const overlay = await sourceProbe(["--literal-pathspecs", "ls-files", "--eol", "-z",
        `--with-tree=${treeOid}`, "--", ...paths], undefined, [join(scratch.root, ".git", "objects")], view);
      if (!overlay.ok) return null;
      const rules = new Map<string, string>();
      const wanted = new Set(paths);
      for (const entry of splitNul(overlay.stdout)) {
        const record = parseEolEntry(entry);
        if (record === null || !wanted.has(record.path) || rules.has(record.path)) return null;
        rules.set(record.path, record.rule);
      }
      return rules;
    } finally {
      // A child that may still be live keeps the files it may be using.
      if (!unconfirmed) await rm(index, { force: true }).catch(() => undefined);
    }
  }

  /** Read one governing attribute file without following a symlink. */
  async function readWorktreeAttr(relPath: string): Promise<Buffer | null> {
    try {
      const handle = await open(join(options.sourceRoot, relPath),
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_ATTR_BYTES) return null;
        // One byte of capacity even when empty: the growth check still runs, and
        // an empty rule file is a verified file, not an absence.
        const buffer = Buffer.alloc(Math.max(1, Math.min(info.size, CHUNK)));
        const chunks: Buffer[] = [];
        let read = 0;
        while (read < info.size) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, read);
          if (bytesRead === 0) return null;
          read += bytesRead;
          chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
        }
        // Growth since the verified scan makes the scanned blob stale evidence.
        if ((await handle.read(buffer, 0, 1, read)).bytesRead !== 0) return null;
        return Buffer.concat(chunks, read);
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  }

  /**
   * The owned shadow attribute view: a scratch worktree holding only the
   * governing `.gitattributes` files of the probed paths, each with the content
   * it will read as once this transaction has landed. It is probed through the
   * source's own `$GIT_DIR`, so `info/attributes`, the system and global files,
   * the source's unrelated attribute edits, and the staged copy that answers for
   * a removed rule file all keep their exact precedence, and the integrated tree
   * is never installed wholesale. Naming nothing states a true absence, which is
   * a different claim from not knowing: every staged rule copy the source can
   * read is carried in, since Git applies it once the worktree file is gone —
   * including where its own listing probes do not report it. A governing file
   * that cannot be represented — unreadable,
   * symlinked, conflicted, a worktree copy that no longer hashes back to the
   * verified blob, or a blob no attached store can read — is reported unresolved,
   * so only the paths under it decline.
   */
  async function shadowView(scratch: Scratch, gitDir: string, attrPaths: readonly string[],
    effective: ReadonlyMap<string, string | null | "unreadable">,
    indexedAttrs: ReadonlyMap<string, string>, conflicted: ReadonlySet<string>,
    format: "sha1" | "sha256", attributesFile: string | null): Promise<AttrView> {
    // Owned by this view alone: a lingering rule file from an earlier batch
    // must never answer for a path this batch never asked about.
    const workTree = join(scratch.tmp, `attrs-${randomUUID()}`);
    const unresolved = new Set<string>();
    const content = new Map<string, Buffer>();
    // The blob each governing file will read as after the install: the installed
    // copy, or the staged copy a deletion leaves in force. Both come from one
    // batched read through the stores the viewed probes already reach.
    const blobs = new Map<string, string>();
    for (const path of attrPaths) {
      const change = attrChanges.get(path);
      if (change !== undefined) {
        if (conflicted.has(path)) unresolved.add(path);
        else if (change !== null) blobs.set(path, change);
        else {
          const staged = indexedAttrs.get(path);
          // Nothing staged behind the deletion is a true absence: naming nothing
          // says so, which is not the same claim as not knowing.
          if (staged !== undefined) blobs.set(path, staged);
        }
        continue;
      }
      const worktree = effective.get(path);
      if (worktree === undefined || worktree === "unreadable") unresolved.add(path);
      else if (worktree === null) {
        // Every staged fallback the source can read is carried into the view, not
        // just the one a deletion leaves behind: Git applies a staged-only rule
        // file even where its listing probes fail to report it.
        const staged = indexedAttrs.get(path);
        if (staged !== undefined) blobs.set(path, staged);
      } else {
        // Unchanged: the worktree copy governs, exactly as Git reads it today.
        const bytes = await readWorktreeAttr(path);
        if (bytes === null || blobId(bytes, format) !== worktree) unresolved.add(path);
        else content.set(path, bytes);
      }
    }
    if (blobs.size > 0) {
      // An installed copy may live only in the transaction's object store, and
      // an unreadable blob is unknown, never absent.
      const probe = await sourceProbe(["cat-file", "--batch", "--buffer"], lines([...blobs.values()]),
        options.alternates ?? []);
      const readable = probe.ok ? readableBlobs(probe.stdout, format) : new Map<string, Buffer>();
      for (const [path, oid] of blobs) {
        const bytes = readable.get(oid);
        if (bytes === undefined) unresolved.add(path);
        else content.set(path, bytes);
      }
    }
    if ((await mkdir(workTree, { recursive: true }).then(() => true, () => false)) !== true) {
      for (const path of attrPaths) unresolved.add(path);
      return { gitDir, workTree, unresolved, attributesFile };
    }
    for (const [path, bytes] of content) {
      try {
        const target = join(workTree, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
      } catch {
        // Anything unwritten stays unknown rather than becoming an absence.
        unresolved.add(path);
      }
    }
    return { gitDir, workTree, unresolved, attributesFile };
  }

  /**
   * One bounded probe batch: a fixed number of read-only git invocations for
   * the whole batch, never one per path. When the caller declared attribute
   * changes, the paths they govern are additionally resolved against the owned
   * shadow attribute view.
   */
  async function inspectBatch(paths: readonly string[], attrView: boolean,
    attributesFile: string | null, configuredChange?: string): Promise<Map<string, EolFacts>> {
    const out = new Map<string, EolFacts>();
    const wanted = new Set(paths);
    const { format, infoAttrs, index } = await readSourceInfo();
    const declinedAll = (reason: EolDeclineReason): Map<string, EolFacts> => {
      for (const path of paths) out.set(path, blankFacts(reason));
      return out;
    };
    if (infoAttrs === null) return declinedAll("attr-evidence-incomplete");
    if (index === null) return declinedAll("index-evidence-incomplete");
    // In particular, check-attr can fall back to a staged attribute file.
    // Don't combine its answer with the EOL action from a different index.
    const indexStamp = () => lstat(index, { bigint: true }).then(
      (s) => s.isFile() ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : undefined,
      (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : undefined,
    );
    const attrPaths = new Set<string>();
    for (const path of paths) for (const dir of governingDirs(path)) attrPaths.add(attrPathFor(dir));
    if (configuredChange !== undefined) attrPaths.add(configuredChange);
    const captureAttrs = async () => new Map(await Promise.all([...attrPaths, infoAttrs].map(async (path) =>
      [path, await worktreeBlobOid(options.sourceRoot, path, format)] as const)));
    const beforeIndex = await indexStamp();
    if (beforeIndex === undefined) return declinedAll("index-evidence-incomplete");
    const beforeAttrs = await captureAttrs();

    // 1. Non-line-ending conversions in play (never executed to find out).
    const attrs = await sourceProbe(["--literal-pathspecs", "check-attr", "-z", "--all", "--stdin"], nulList(paths));
    if (!attrs.ok) return declinedAll("attr-resolution-missing");
    const attrValues = new Map<string, Map<string, string>>();
    const records = splitNul(attrs.stdout);
    if (records.length % 3 !== 0) return declinedAll("attr-resolution-missing");
    for (let i = 0; i < records.length; i += 3) {
      const path = records[i]!;
      if (!wanted.has(path)) return declinedAll("attr-resolution-missing");
      const values = attrValues.get(path) ?? new Map<string, string>();
      values.set(records[i + 1]!, records[i + 2]!);
      attrValues.set(path, values);
    }

    // Get Git's EOL action, content class and stage identity from one listing.
    // Budget the expanded list, including every governing attribute path.
    const resolved = new Map<string, { indexEol: string; rule: string }>();
    const stageOf = new Map<string, Array<{ mode: string; oid: string; stage: number }>>();
    for (const specs of chunk([...new Set([...paths, ...attrPaths])], MAX_PATHS, ARGV_BUDGET, argvCost)) {
      const stage = await sourceProbe(["--literal-pathspecs", "ls-files", "-s", "-z", "--eol", "--others", "--", ...specs]);
      if (!stage.ok) return declinedAll("index-evidence-incomplete");
      const exact = new Set(specs);
      for (const entry of splitNul(stage.stdout)) {
        const tracked = !entry.startsWith("i/");
        const tab = tracked ? entry.indexOf("\t") : -1;
        const eol = parseEolEntry(entry.slice(tab + 1));
        if (!eol) return declinedAll("index-evidence-incomplete");
        if (!exact.has(eol.path)) continue; // Git can also list descendants of a pathspec.
        if (wanted.has(eol.path)) {
          if (resolved.has(eol.path)) return declinedAll("index-evidence-incomplete");
          resolved.set(eol.path, eol);
        }
        if (!tracked) continue;
        const record = parseStageEntry(`${entry.slice(0, tab)}\t${eol.path}`);
        if (!record) return declinedAll("index-evidence-incomplete");
        const list = stageOf.get(eol.path) ?? [];
        list.push(record);
        stageOf.set(eol.path, list);
      }
    }

    // Objects Git needed to resolve without fetching or writing to the source.
    const badIndexedAttrs = new Set<string>();
    const indexedAttrs = new Map<string, string>();
    const specs = new Set<string>();
    for (const path of paths) {
      const entry = stageOf.get(path);
      // `i/none` is ambiguous: an empty blob, or an object Git could not read.
      if (entry?.length === 1 && entry[0]!.stage === 0 && resolved.get(path)?.indexEol === "none") {
        specs.add(entry[0]!.oid);
      }
    }
    for (const attrPath of attrPaths) {
      const entries = stageOf.get(attrPath);
      if (entries === undefined) continue;
      const [entry] = entries;
      if (entries.length !== 1 || !entry || entry.stage !== 0 || !["100644", "100755"].includes(entry.mode)) {
        badIndexedAttrs.add(attrPath);
      } else {
        indexedAttrs.set(attrPath, entry.oid);
      }
    }
    const checked = specs.size ? await sourceProbe(["cat-file", "--batch-check", "--buffer"], lines(specs)) : null;
    const objects = checked?.ok ? parseBatchCheck(checked.stdout) : new Map<string, string>();

    // An actually absent name needs the overlay; a missing record for a name
    // that exists is contradictory instead.
    const incomingPaths = new Set<string>();
    for (const path of paths) {
      if (resolved.has(path) || stageOf.has(path)) continue;
      const absent = await lstat(join(options.sourceRoot, path))
        .then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
      if (absent) incomingPaths.add(path);
    }
    const overlay = incomingPaths.size === 0 ? new Map<string, string>() : await incomingRules([...incomingPaths]);

    // Verify staged attributes even when a worktree copy exists; both Git
    // probes must also have observed the same governing worktree bytes.
    const readable = new Set<string>();
    for (const oids of chunk([...new Set(indexedAttrs.values())], 24, ARGV_BUDGET, argvCost)) {
      const probe = await sourceProbe(["cat-file", "--batch", "--buffer"], lines(oids));
      if (probe.ok) for (const oid of readableBlobs(probe.stdout, format).keys()) readable.add(oid);
    }
    const effective = await captureAttrs();
    if (await indexStamp() !== beforeIndex) return declinedAll("index-evidence-incomplete");
    for (const [name, oid] of indexedAttrs) if (!readable.has(oid)) badIndexedAttrs.add(name);
    const unstable = (name: string): boolean => {
      const value = effective.get(name);
      return value === undefined || value === "unreadable" || value !== beforeAttrs.get(name);
    };

    // 5. A landing that installs its own governing `.gitattributes` renders
    // with the rules those files install, never with the ones still on disk.
    const governed = attrView && attrChanges.size > 0
      ? paths.filter((path) => configuredChange !== undefined
        // A configured file governs every path, whatever directory it names.
        || governingDirs(path).some((dir) => attrChanges.has(attrPathFor(dir))))
      : [];
    const governedSet = new Set(governed);
    // Only the directories those paths are actually governed by enter the view:
    // an unreadable rule file in an unrelated subtree must not reach in here.
    const viewDirs = new Set<string>();
    for (const path of governed) for (const dir of governingDirs(path)) viewDirs.add(attrPathFor(dir));
    if (configuredChange !== undefined) viewDirs.add(configuredChange);
    const answered = new Set<string>();
    let viewed: Viewed | null = null;
    // Without a view these paths stay unknown and keep their raw bytes; a stale
    // rule is never substituted for the one this transaction installs.
    if (viewDirs.size > 0) {
      const { gitDir } = await readSourceInfo();
      const scratch = await ensureScratch();
      if (gitDir !== null && scratch !== null && scratch.format === format) {
        const shadow = await shadowView(scratch, gitDir, [...viewDirs], effective, indexedAttrs,
          badIndexedAttrs, format, attributesFile);
        // The configured layer keeps its own precedence: an installed copy is
        // read from the shadow, a deleted one from nowhere at all, since Git
        // uses no index fallback for `core.attributesFile` — the staged copy
        // stays in the directory layer, where it belongs.
        const view = configuredChange === undefined ? shadow : {
          ...shadow,
          attributesFile: attrChanges.get(configuredChange) === null
            ? join(scratch.tmp, `absent-attrs-${randomUUID()}`)
            : join(shadow.workTree, configuredChange),
        };
        // A path under an unrepresentable rule file declines on its own; the
        // unknown file is never treated as an absent one for it.
        const askable = governed.filter((path) =>
          (configuredChange === undefined || !view.unresolved.has(configuredChange))
          && governingDirs(path).every((dir) => !view.unresolved.has(attrPathFor(dir))));
        // The attributes-only shadow cannot list a name that exists only in the
        // source worktree — a captured untracked file — so those names take the
        // placeholder too. Their source classification and validation stay
        // exactly as the unviewed probes settled them.
        const viewPlaceholders = new Set(incomingPaths);
        for (const path of askable) {
          if (!stageOf.has(path) && resolved.get(path)?.indexEol === "") viewPlaceholders.add(path);
        }
        const answers = askable.length === 0 ? null : await viewRules(view, askable, viewPlaceholders);
        if (answers !== null) {
          viewed = answers;
          for (const path of askable) answered.add(path);
        }
        // The view was built from these bytes; a move anywhere in the window
        // the extra probes opened invalidates every answer it fed — including
        // `info/attributes`, which both viewed probes read live and which
        // outranks every file the view can name. A rule file outside the view
        // keeps its per-path check instead of reaching into this batch.
        const settled = await captureAttrs();
        const watched = [...viewDirs, infoAttrs];
        if (await indexStamp() !== beforeIndex
          || watched.some((name) => settled.get(name) !== beforeAttrs.get(name))) {
          return declinedAll("index-evidence-incomplete");
        }
      }
    }

    for (const path of paths) {
      const governedByChange = governedSet.has(path);
      const useView = answered.has(path);
      const values = useView ? viewed!.values.get(path) : attrValues.get(path);
      const record = resolved.get(path);
      const entries = stageOf.get(path);
      const governing = governingDirs(path).map(attrPathFor);
      const incoming = incomingPaths.has(path);
      // Git's own token, from its listing for a name it has, or from the
      // overlay for a name it does not — under the view when this transaction
      // replaces the attribute file that governs the path. Nothing here is
      // inferred from attribute values.
      const rule = useView
        ? viewed!.rules.get(path) ?? viewed!.overlay.get(path)
        : record?.rule ?? overlay?.get(path);
      // `ident` expands `$Id$` only when boolean-set; `filter` and
      // `working-tree-encoding` take their value as a name, so any value
      // present — including a literal `unset` — means a conversion is in play.
      const why = values !== undefined
        && (values.get("ident") === "set" || values.has("filter") || values.has("working-tree-encoding"))
        ? "conversion-managed"
        : unstable(infoAttrs) || governing.some((name) => unstable(name) || badIndexedAttrs.has(name))
          ? "attr-evidence-incomplete"
          // A declared change this module cannot name, or one whose view
          // refused, leaves the final rule unknown: raw bytes answer that.
          : (governedByChange && !useView) || (attrView && governing.some((name) => attrUnknown.has(name)))
            ? "attr-evidence-incomplete"
          // A governed path the view did not answer for stays unknown: the
          // view's silence is never read as "no rule".
          : useView && rule === undefined ? "attr-evidence-incomplete"
          // The overlay takes the place of Git's index, so a governing
          // `.gitattributes` that lives only in that index may be missing from
          // what the overlay resolved (checked against Git: for a name in a
          // directory the index does not have, `check-attr` applies the staged
          // copy while the overlay answers no rule at all). Only the original
          // overlay lacks the view's carried staged copies.
          : incoming && !useView
            && governing.some((name) => effective.get(name) === null && indexedAttrs.has(name))
            ? "attr-evidence-incomplete"
          : rule === undefined ? "index-evidence-incomplete"
            : !KNOWN_RULES.has(rule) ? "unsupported-rule"
            // An incoming path has no stage-0 entry by definition, and the
            // overlay's `i/none` describes its placeholder, so there is no content
            // class to cross-check and no history to guard.
            : incoming ? null
            // An untracked path has no stage-0 entry, and reporting no content
            // class for it is consistent; a class without an entry is not.
            : entries === undefined ? (record!.indexEol === "" ? null : "index-evidence-incomplete")
              : stageZeroDecline(entries, record!.indexEol, objects);
      out.set(path, why ? blankFacts(why) : { rule: rule as EolRule, stageZeroOid: entries?.[0]?.oid ?? null, reason: null });
    }
    return out;
  }

  /** What the owned attribute view answers for the paths it governs. */
  interface Viewed {
    readonly values: Map<string, Map<string, string>>;
    readonly rules: Map<string, string>;
    readonly overlay: Map<string, string>;
  }

  /**
   * The view's own gate and action for `governed`: `check-attr` and
   * `ls-files --eol` both read their attribute files from the shadow view
   * instead of the source's current copies, so a rule the landing installs is
   * the rule that answers. `absent` names get the placeholder overlay under the
   * same view, so a staged-only attribute file still governs them. Any gap in
   * that evidence answers null.
   */
  async function viewRules(view: AttrView, governed: readonly string[],
    absent: ReadonlySet<string>): Promise<Viewed | null> {
    const values = new Map<string, Map<string, string>>();
    const rules = new Map<string, string>();
    const wanted = new Set(governed);
    const checked = await sourceProbe(["check-attr", "-z", "--all", "--stdin"],
      nulList(governed), [], view);
    if (!checked.ok) return null;
    const fields = splitNul(checked.stdout);
    if (fields.length % 3 !== 0) return null;
    for (let i = 0; i < fields.length; i += 3) {
      const path = fields[i]!;
      if (!wanted.has(path)) return null;
      const found = values.get(path) ?? new Map<string, string>();
      found.set(fields[i + 1]!, fields[i + 2]!);
      values.set(path, found);
    }
    for (const specs of chunk(governed, MAX_PATHS, ARGV_BUDGET, argvCost)) {
      const listing = await sourceProbe(["--literal-pathspecs", "ls-files", "-s", "-z", "--eol", "--others", "--",
        ...specs], undefined, [], view);
      if (!listing.ok) return null;
      for (const entry of splitNul(listing.stdout)) {
        const eol = parseEolEntry(entry.slice(entry.startsWith("i/") ? 0 : entry.indexOf("\t") + 1));
        if (eol === null) return null;
        if (!wanted.has(eol.path)) continue; // Git can also list descendants of a pathspec.
        if (rules.has(eol.path)) return null;
        rules.set(eol.path, eol.rule);
      }
    }
    const names = governed.filter((path) => absent.has(path) && !rules.has(path));
    const overlay = names.length === 0 ? new Map<string, string>() : await incomingRules(names, view);
    return overlay === null ? null : { values, rules, overlay };
  }

  /** Reprobe every batch; do not reuse an earlier call's attribute answers. */
  async function inspectMany(paths: readonly string[], attrView: boolean): Promise<Map<string, EolFacts>> {
    const out = new Map<string, EolFacts>();
    const todo: string[] = [];
    // Git can list symlinks, or mistake a leaf below a dangling link for an
    // incoming name. Check worktree types first, sharing parent observations.
    const dirs = new Map<string, boolean>();
    const realType = (path: string, wantDirectory: boolean): Promise<boolean> =>
      lstat(join(options.sourceRoot, path)).then(
        (info) => wantDirectory ? info.isDirectory() : info.isFile(),
        (error: NodeJS.ErrnoException) => error.code === "ENOENT",
      );
    for (const path of new Set(paths)) {
      if (!isSafeRelPath(path)) {
        out.set(path, blankFacts("unsafe-path"));
        continue;
      }
      let usable = true;
      for (const dir of governingDirs(path).slice(1)) {
        let safe = dirs.get(dir);
        if (safe === undefined) {
          safe = await realType(dir, true);
          dirs.set(dir, safe);
        }
        if (!safe) {
          usable = false;
          break;
        }
      }
      if (usable && await realType(path, false)) todo.push(path);
      else out.set(path, blankFacts("index-evidence-incomplete"));
    }
    // Alternates do not share refs: a replacement could give source and
    // scratch different stage-0 bytes under the same ID.
    if (todo.length > 0) {
      const replacements = await sourceProbe(["replace", "--list"]);
      if (!replacements.ok || replacements.stdout.length !== 0) {
        for (const path of todo) out.set(path, blankFacts("index-evidence-incomplete"));
        return out;
      }
    }
    // The configured file can have any basename and govern the entire checkout.
    // Resolve it once for this checkout request, not once per path or chunk.
    let attributesFile: string | null = null;
    let configuredChange: string | undefined;
    if (attrView && todo.length > 0 && (attrChanges.size > 0 || attrUnknown.size > 0)) {
      const configured = await readConfiguredAttributesFile(options.sourceRoot, sourceProbe);
      if (configured === undefined) {
        for (const path of todo) out.set(path, blankFacts("attr-evidence-incomplete"));
        return out;
      }
      attributesFile = configured?.path ?? null;
      if (configured !== null) {
        const names = [...new Set([...attrUnknown, ...attrChanges.keys()])];
        // An update or deletion at the configured name wins over an edit to
        // what it currently points to. An unresolved winner keeps raw bytes.
        configuredChange = names.find((path) => namesConfiguredEntry(resolve(options.sourceRoot, path), configured))
          ?? names.find((path) => namesConfiguredAttributes(options.sourceRoot, path, configured));
        if (configuredChange !== undefined && attrUnknown.has(configuredChange)) {
          for (const path of todo) out.set(path, blankFacts("attr-evidence-incomplete"));
          return out;
        }
      }
    }
    for (const batch of chunk(todo, MAX_PATHS, ARGV_BUDGET, argvCost)) {
      try {
        for (const [path, facts] of await inspectBatch(batch, attrView, attributesFile, configuredChange)) out.set(path, facts);
      } catch (error) {
        if (isCleanupUnconfirmed(error)) throw error;
        for (const path of batch) out.set(path, blankFacts("index-evidence-incomplete"));
      }
    }
    return out;
  }

  /** Gates that depend on the caller's context rather than on Git's answer. */
  function declineFor(facts: EolFacts, direction: "clean" | "checkout"): EolDeclineReason | null {
    if (facts.reason !== null) return facts.reason;
    const implicitEol = direction === "checkout" && (facts.rule === "text" || facts.rule === "text=auto");
    if (((implicitEol || facts.rule === "") && config.autocrlf && !AUTOCRLF_RE.test(config.autocrlf))
      || (implicitEol && config.eol && !CORE_EOL_RE.test(config.eol))) return "config-untrusted";
    return null;
  }

  // ── the two native batches ──────────────────────────────────────────────────

  /** Render one batch: clean conversion, or check-out renderings. */
  async function runBatch(direction: "clean" | "checkout", requests: readonly Request[]):
    Promise<Array<EolCleanResult | EolCheckoutResult>> {
    const askable = requests.filter((request) => request.decline === null);
    const answer = (request: Request, reason: EolDeclineReason | null, out: string | null = null,
      outOid: string | null = null, size = 0, crlf?: boolean): EolCleanResult | EolCheckoutResult =>
      direction === "clean"
        ? { path: request.path, canonicalOid: outOid, reason }
        : { path: request.path, out, outOid, size, reason, ...(crlf === undefined ? {} : { crlf }) };
    const declinedAll = (reason: EolDeclineReason): Array<EolCleanResult | EolCheckoutResult> =>
      requests.map((request) => answer(request, request.decline ?? reason));
    if (askable.length === 0) return declinedAll("batch-failed");
    const scratch = await ensureScratch();
    if (scratch === null) return declinedAll("scratch-unavailable");
    const stores = await objectStores();
    const indexFile = join(scratch.tmp, `${direction}-${randomUUID()}`);

    const rendered = new Set<string>();
    const separators = new Map<EolRule, string>();
    /** The stage-0 object this request's conversion would consult, if any. */
    const seedOf = (request: Request): string | null =>
      direction === "clean" && request.stageZeroOid !== null
        && ruleUsesStageZeroHistory(request.rule, config) ? request.stageZeroOid : null;

    try {
      // Prove the seeds are visible in scratch. `checkout-index` can exit 0
      // despite missing objects, and auto clean would silently lose history.
      const seedFor = direction === "checkout" ? (request: Request) => request.oid : seedOf;
      const specs = new Set(askable.map(seedFor).filter((oid) => oid !== null));
      const probe = specs.size === 0
        ? null
        : await scratchRun(scratch, indexFile, stores, ["cat-file", "--batch-check", "--buffer"], lines(specs));
      if (probe && !probe.ok) return declinedAll("batch-failed");
      const objects = probe === null ? new Map<string, string>() : parseBatchCheck(probe.stdout);
      const blocked = (request: Request): EolDeclineReason | null => {
        const needed = seedFor(request);
        return needed !== null && objects.get(needed) !== "blob" ? "object-unreadable" : null;
      };
      const runnable = askable.filter((request) => blocked(request) === null);
      if (runnable.length === 0) return declinedAll("object-unreadable");

      const rules: string[] = [];
      const seeds: string[] = [];
      for (const request of runnable) {
        if (request.rule !== "") rules.push(`${request.synth} ${request.rule}\n`);
        const seed = seedFor(request);
        if (seed !== null) seeds.push(`100644 ${seed}\t${request.synth}\0`);
        if (direction === "checkout" && request.detectCrlf && !separators.has(request.rule)) {
          separators.set(request.rule, nextSynth("p"));
        }
      }
      if (separators.size > 0) {
        const lf = Buffer.from("\n");
        const oid = blobId(lf, scratch.format);
        const stored = await scratchRun(scratch, indexFile, stores, ["hash-object", "-w", "--stdin"], lf);
        if (!stored.ok || stored.stdout.toString("ascii").trim() !== oid) return declinedAll("batch-failed");
        for (const [rule, name] of separators) {
          if (rule !== "") rules.push(`${name} ${rule}\n`);
          seeds.push(`100644 ${oid}\t${name}\0`);
        }
      }

      if (direction === "clean") {
        for (const request of runnable) await writeFile(join(scratch.root, request.synth), request.bytes!);
      }
      await writeFile(join(scratch.infoDir, "attributes"), Buffer.from(rules.join(""), "utf8"));
      if (seeds.length > 0 && !(await scratchRun(scratch, indexFile, stores,
        ["update-index", "-z", "--index-info"], Buffer.from(seeds.join(""), "utf8"))).ok) return declinedAll("batch-failed");

      if (direction === "clean") {
        // What `git add` would store: Git reads the staged file and applies the
        // clean conversion for the rule this path resolved to.
        if (!(await scratchRun(scratch, indexFile, stores,
          ["update-index", "--add", "--info-only", "-z", "--stdin"],
          nulList(runnable.map((request) => request.synth)))).ok) return declinedAll("batch-failed");
        const listed = await scratchRun(scratch, indexFile, stores, ["ls-files", "-s", "-z"]);
        if (!listed.ok) return declinedAll("batch-failed");
        const oidOf = new Map<string, string>();
        for (const entry of splitNul(listed.stdout)) {
          const record = parseStageEntry(entry);
          if (!record || record.stage !== 0 || oidOf.has(record.path)) return declinedAll("batch-failed");
          oidOf.set(record.path, record.oid);
        }
        if (oidOf.size !== runnable.length || runnable.some(({ synth }) => !oidOf.has(synth))) return declinedAll("batch-failed");
        return requests.map((request) => {
          if (request.decline !== null) return answer(request, request.decline);
          const why = blocked(request);
          if (why !== null) return answer(request, why);
          const canonicalOid = oidOf.get(request.synth) ?? null;
          return answer(request, canonicalOid === null ? "batch-failed" : null, null, canonicalOid);
        });
      }

      // What `git checkout` would write — one native invocation for every
      // rendering in the batch, converted and raw alike.
      if (!(await scratchRun(scratch, indexFile, stores, ["checkout-index", "-z", "--stdin", "-f"],
        nulList([...runnable.map((request) => request.synth), ...separators.values()]))).ok) return declinedAll("batch-failed");
      const crlfRules = new Set<EolRule>();
      const lfOid = blobId(Buffer.from("\n"), scratch.format);
      const crlfOid = blobId(Buffer.from("\r\n"), scratch.format);
      for (const [rule, name] of separators) {
        const probe = await scanFile(join(scratch.root, name), scratch.format);
        if (!probe.ok || (probe.oid !== lfOid && probe.oid !== crlfOid)) return declinedAll("batch-failed");
        if (probe.oid === crlfOid) crlfRules.add(rule);
      }

      const results: Array<EolCleanResult | EolCheckoutResult> = [];
      for (const request of requests) {
        if (request.decline !== null) {
          results.push(answer(request, request.decline));
          continue;
        }
        const why = blocked(request);
        if (why !== null) {
          results.push(answer(request, why));
          continue;
        }
        const target = join(scratch.root, request.synth);
        const scan = await scanFile(target, scratch.format);
        if (!scan.ok) {
          results.push(answer(request, "object-unreadable"));
          continue;
        }
        // A raw rendering, and any rendering whose rule rewrites nothing, must
        // reproduce the requested blob byte for byte.
        const inert = request.rawOnly || !ruleConverts(request.rule, config);
        if (inert && scan.oid !== request.oid) {
          results.push(answer(request, "identity-mismatch"));
          continue;
        }
        // Explicit `text`/`eol` rules make Git convert NUL-bearing content; such
        // content keeps its exact bytes, so the caller takes a raw rendering.
        if (!inert && scan.nul) {
          results.push(answer(request, "binary-content"));
          continue;
        }
        rendered.add(request.synth);
        results.push(answer(request, null, target, scan.oid, scan.size,
          request.detectCrlf ? crlfRules.has(request.rule) : undefined));
      }
      return results;
    } catch (error) {
      if (isCleanupUnconfirmed(error)) throw error;
      return declinedAll("batch-failed");
    } finally {
      // A child that may still be live keeps the files it may be using.
      if (!unconfirmed) {
        await rm(indexFile, { force: true }).catch(() => undefined);
        for (const name of separators.values()) await rm(join(scratch.root, name), { force: true }).catch(() => undefined);
        // Inputs are removed at once; verified outputs survive until close.
        for (const request of askable) {
          if (!rendered.has(request.synth)) await rm(join(scratch.root, request.synth), { force: true }).catch(() => undefined);
        }
      }
    }
  }

  // ── public surface ──────────────────────────────────────────────────────────

  /** Serialize batches: the scratch attributes file is shared mutable state. */
  async function enqueue<T>(work: () => Promise<T>): Promise<T> {
    if (closed) throw new ClosedError();
    const next = chain.then(work, work);
    chain = next.then(() => undefined, () => undefined);
    return next;
  }

  return {
    canonical(inputs) {
      return enqueue(async () => {
        // Check-in answers always use the rules in force today: a transaction
        // that rewrites a governing `.gitattributes` may not retroactively
        // re-decide what its base comparison proved.
        const facts = await inspectMany(inputs.map((input) => input.path), false);
        const requests: Request[] = inputs.map((input) => {
          const record = facts.get(input.path) ?? blankFacts("index-evidence-incomplete");
          const decline = isSafeRelPath(input.path)
            ? declineFor(record, "clean") ?? (input.bytes.includes(0) ? "binary-content" : null)
            : "unsafe-path";
          // Content carrying NUL keeps exact bytes: an explicit `text`/`eol` rule
          // would otherwise make Git convert it.
          return {
            path: input.path,
            synth: nextSynth("p"),
            rule: record.rule,
            stageZeroOid: record.stageZeroOid,
            oid: null,
            rawOnly: false,
            bytes: input.bytes,
            decline,
          };
        });
        const out: EolCleanResult[] = [];
        for (const batch of chunk(requests, MAX_PATHS, ARGV_BUDGET, () => 64)) {
          out.push(...(await runBatch("clean", batch)) as EolCleanResult[]);
        }
        return out;
      });
    },

    checkout(inputs) {
      return enqueue(async () => {
        // Check-out bytes are what the installed attribute files will produce,
        // so the declared changes govern this probe and nothing else does.
        const facts = await inspectMany(inputs.filter((input) => !input.rawOnly).map((input) => input.path), true);
        const requests: Request[] = inputs.map((input) => {
          const record = facts.get(input.path) ?? blankFacts("index-evidence-incomplete");
          // Raw renderings are inert by construction: `-text` is the rule that
          // makes Git hand the stored bytes back unchanged, so they consult no
          // path evidence — only path safety.
          const decline = !isSafeRelPath(input.path) ? "unsafe-path"
            : !isOid(input.oid) ? "object-unreadable"
            : input.rawOnly ? null : declineFor(record, "checkout");
          return {
            path: input.path,
            synth: nextSynth(input.rawOnly ? "r" : "p"),
            rule: input.rawOnly || decline !== null ? "-text" : record.rule,
            stageZeroOid: null,
            oid: input.oid,
            rawOnly: input.rawOnly === true,
            detectCrlf: !input.rawOnly && input.detectCrlf,
            bytes: null,
            decline,
          };
        });
        const out: EolCheckoutResult[] = [];
        for (const batch of chunk(requests, MAX_PATHS, ARGV_BUDGET, () => 64)) {
          out.push(...(await runBatch("checkout", batch)) as EolCheckoutResult[]);
        }
        return out;
      });
    },

    close() {
      // Block new children before awaiting the shared disposal.
      if (closePromise === null) {
        closed = true;
        closePromise = (async (): Promise<void> => {
          for (const child of live) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Already gone.
            }
          }
          await chain.catch(() => undefined);
          live.clear();
          if (unconfirmed) throw unconfirmed;
          const scratch = await (scratchPromise ?? Promise.resolve(null));
          if (scratch !== null) await rm(scratch.root, { recursive: true, force: true }).catch(() => undefined);
        })();
      }
      return closePromise;
    },
  };
}

function blankFacts(reason: EolDeclineReason): EolFacts {
  return { rule: "", stageZeroOid: null, reason };
}
