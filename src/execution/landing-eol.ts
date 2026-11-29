/**
 * #806: Git-equivalent line-ending policy for guarded wave landing.
 *
 * Landing compares the source working tree against Git tree blobs and writes
 * blob content back into the working tree. In a checkout where Git converts
 * line endings (`core.autocrlf=true`, `.gitattributes text`/`eol`), the raw
 * working-tree bytes legitimately differ from the repository-side blob bytes
 * by trailing carriage returns alone. Comparing raw bytes there makes every
 * touched path look locally modified and makes every merge a whole-file
 * conflict, so landing must classify and write paths in the same canonical
 * form Git itself uses for the path.
 *
 * Two kinds of decision live here and they are deliberately kept separate:
 *
 * - **Comparison** (`canonicalEolBlobId`, `canonicalEquivalenceBlobId`): may
 *   landing treat working-tree bytes as the same content as a repository blob?
 *   Granted only when Git itself would store those exact working-tree bytes as
 *   that blob, including Git's own stage-0 content safeguard.
 * - **Transaction bytes** (`worktreeEolBytes`, `createWorktreeEolTransform`):
 *   which bytes does landing install? Exactly the bytes `git checkout` would
 *   write for the path, so a landing never introduces a second line ending and
 *   never rewrites content Git would leave alone.
 *
 * The policy is derived from the *source checkout's own* effective settings —
 * `.gitattributes` (including inherited parent-directory rules and
 * `.git/info/attributes), `core.autocrlf`, and `core.eol` — read through
 * read-only Git plumbing (`git check-attr -z --all`,
 * `git --literal-pathspecs ls-files --eol -z`, `git config`) with
 * `GIT_OPTIONAL_LOCKS=0`. A path that exists only in the integrated tree is
 * resolved through a read-only `--with-tree=<integrated>` overlay, so an
 * incoming file still gets Git's own answer; that overlay is never treated as
 * evidence about the source index. Nothing here touches the source index,
 * locks, or objects, nothing depends on the worktree stat cache, no clean/smudge
 * filter driver is ever executed, and lazy fetching and every transport are
 * disabled so a probe can neither contact a remote nor materialize a missing
 * object into the source object store. Because a probe that cannot read an
 * object reports only what it could see rather than failing, the indexed
 * `.gitattributes` files that could govern a path are checked for readability
 * first, and an unreadable one keeps the path byte-exact.
 *
 * Only line-ending conversion is ever treated as equivalent. A path whose
 * attributes select a non-EOL conversion (`ident`, `filter`,
 * `working-tree-encoding`) keeps the exact raw byte behavior, and an attribute
 * whose state cannot be established without running a driver counts as
 * conversion-managed rather than being assumed absent.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { GIT_NO_LOCKS_ENV as GIT_ENV } from "./wave-validation";
/**
 * Environment for the read-only probes.
 *
 * `GIT_OPTIONAL_LOCKS=0` alone does not make a probe read-only: in a partial
 * clone, `ls-files --eol` reads indexed blobs and attribute lookup reads
 * indexed `.gitattributes` blobs, and either read can ask Git to lazily fetch
 * the missing object and write it into the source object store. Lazy fetching
 * is therefore disabled, and as a backstop for Git versions that do not honour
 * `GIT_NO_LAZY_FETCH`, every transport is denied: a probe needs no network or
 * remote at all, so a refusal to fetch is always the right answer here.
 */
const EOL_PROBE_ENV = { ...GIT_ENV, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };

/**
 * Effective line-ending handling for one landing path.
 *
 * - `raw`: no line-ending equivalence and no conversion. Used for non-Git
 *   captures, paths whose attributes refuse conversion, paths with non-EOL
 *   conversions, and any policy that cannot be resolved exactly — the
 *   pre-#806 byte-exact behavior.
 * - `eol`: Git converts this path's line endings. `worktreeEol` is the line
 *   ending the checkout uses for the path; `autoText` records whether the
 *   conversion is the content-guarded `text=auto`/`core.autocrlf` auto mode
 *   (where Git refuses to convert content it treats as binary, that carries a
 *   lone carriage return, or whose repository form already carries carriage
 *   returns) rather than an explicit `text`/`eol` rule.
 */
export type LandingEolPolicy =
  | { readonly kind: "raw" }
  | { readonly kind: "eol"; readonly worktreeEol: "lf" | "crlf"; readonly autoText: boolean };

/** Byte-exact handling: no line-ending equivalence, no conversion. */
export const RAW_EOL_POLICY: LandingEolPolicy = Object.freeze({ kind: "raw" as const });

/** Raw `git check-attr` values for the attributes that decide conversion. */
export interface LandingEolAttrs {
  text: string;
  crlf: string;
  eol: string;
  ident: string;
  filter: string;
  workingTreeEncoding: string;
}

/** Effective checkout configuration for line endings. */
export interface LandingEolConfig {
  /** `core.autocrlf`; `unknown` means an unparseable value (fail closed). */
  autocrlf: "true" | "false" | "input" | "unknown";
  /** `core.eol`, already folded to its effective value. */
  coreEol: "lf" | "crlf" | "native";
}

/**
 * Git's own resolution of the line-ending attributes for one path, read from
 * `git ls-files --eol`. Unlike `git check-attr`, this reports the *effective*
 * action, so it distinguishes an attribute that is genuinely set from one
 * assigned a literal value Git does not recognise (`text=set`), and it reports
 * the line-ending form of the stage-0 index blob.
 */
export interface LandingEolIndexRecord {
  /**
   * Line-ending class of the stage-0 blob: `lf`, `crlf`, `mixed`, `binary`, …
   * Empty when the path has no index entry, in which case Git has no stage-0
   * content to safeguard.
   */
  indexEol: string;
  /** Attribute tokens Git resolved for the path, e.g. `text eol=crlf`. */
  attrs: string;
}

/** Reads (and memoizes) the effective line-ending policy per path. */
export interface LandingEolPolicyReader {
  /**
   * Effective policy for one validated, repository-relative path. Never
   * throws: an unreadable policy degrades to {@link RAW_EOL_POLICY}, which is
   * the byte-exact pre-#806 behavior.
   */
  policyFor(relPath: string): Promise<LandingEolPolicy>;
  /** Checkout output policy; do not apply a rule the landing may replace. */
  worktreePolicyFor(relPath: string): Promise<LandingEolPolicy>;
  /**
   * The canonical repository form of `bytes` for comparison purposes, or
   * `null` when no canonical form may be used. Auto-mode canonicalization is
   * refused when the source index entry already carries carriage returns,
   * mirroring Git's own historical-content safeguard. Callers hash the result
   * themselves, and conflict marker preparation shares this exact gate so
   * classification and materialization cannot disagree.
   */
  canonicalComparisonBytes(relPath: string, bytes: Buffer): Promise<Buffer | null>;
  /**
   * Blob id of the repository form of working-tree `bytes`, or null when the
   * bytes must keep their exact raw comparison.
   *
   * This is the only comparison that may ignore a line-ending difference, and
   * it applies Git's stage-0 safeguard: when the source index already holds a
   * blob that carries carriage returns, Git stores the working-tree bytes
   * unchanged under the auto modes, so no canonical equivalence is granted. A
   * path whose safeguard cannot be read fails closed.
   */
  canonicalEquivalenceBlobId(relPath: string, bytes: Buffer, algorithm: "sha1" | "sha256"): Promise<string | null>;
}

/**
 * Create a per-landing-operation policy reader bound to one canonical source
 * root. `enabled` is false for non-Git source captures (`discovery.isGit`),
 * where there is no checkout conversion to honour at all.
 */
export function createLandingEolPolicyReader(input: {
  sourceRoot: string;
  enabled: boolean;
  signal?: AbortSignal;
  /**
   * The integrated tree landing is bringing in, when one is bound. It supplies
   * Git's resolved attributes for an incoming path that has no entry in the
   * source index and no file on disk yet, read through a read-only tree
   * overlay. Its index class is never used as evidence about the source index.
   */
  incomingTree?: { repositoryPath: string; treeish: string };
  replacingPaths?: ReadonlySet<string>;
}): LandingEolPolicyReader {
  const policies = new Map<string, LandingEolPolicy>();
  const records = new Map<string, LandingEolIndexRecord | null>();
  const overlays = new Map<string, LandingEolIndexRecord | null>();
  const attrEvidence = new Map<string, DirAttrEvidence>();
  const attrReadable = new Map<string, boolean>();
  const incomingAttrs = new Map<string, string | null | "unknown">();
  let configPromise: Promise<LandingEolConfig> | undefined;

  async function config(): Promise<LandingEolConfig> {
    return (configPromise ??= readEolConfig(input.sourceRoot, input.signal));
  }

  /** Git's resolution for the path as it exists in the source checkout. */
  async function indexRecord(relPath: string): Promise<LandingEolIndexRecord | null> {
    if (records.has(relPath)) return records.get(relPath)!;
    let record: LandingEolIndexRecord | null = null;
    try {
      record = await readIndexEolRecord(input.sourceRoot, relPath, input.signal);
    } catch {
      record = null;
    }
    records.set(relPath, record);
    return record;
  }

  /**
   * Git's resolution for a path that the source checkout does not know yet,
   * read from the integrated tree. Only the attribute resolution is meaningful
   * here, so the result never feeds the stage-0 safeguard.
   */
  async function overlayRecord(relPath: string): Promise<LandingEolIndexRecord | null> {
    if (!input.incomingTree) return null;
    if (overlays.has(relPath)) return overlays.get(relPath)!;
    let record: LandingEolIndexRecord | null = null;
    try {
      record = await readIndexEolRecord(input.sourceRoot, relPath, input.signal, input.incomingTree);
    } catch {
      record = null;
    }
    overlays.set(relPath, record);
    return record;
  }

  /**
   * Whether the attribute evidence for this path is complete enough to act on.
   *
   * Attribute lookup reads indexed `.gitattributes` blobs, and a file it cannot
   * read is skipped silently: the probe still exits successfully and reports the
   * rules it could see. In a partial clone that means a deeper `* -text` can go
   * missing while a root `* text eol=crlf` is present, and the reported rules
   * then authorize a conversion Git would refuse. Every governing directory is
   * therefore checked with fetching disabled, and anything that cannot be
   * established fails the whole path closed to byte-exact handling.
   *
   * The probes are per directory and cached, so a landing pays for the
   * directories it touches, not for the repository.
   */
  async function attributeRulesAreTrustworthy(relPath: string): Promise<boolean> {
    try {
      for (const dir of governingDirs(relPath)) {
        if (!(await dirAttrIsTrustworthy(dir))) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Whether the integrated tree's attribute files along this path are the same
   * ones the source checkout resolved.
   *
   * The tree overlay can supply Git's resolved EOL action for an incoming path,
   * but `git check-attr` has no equivalent overlay mode, so the non-EOL guards
   * come from the source view alone. Landing an attribute file that the source
   * checkout does not have would therefore combine the incoming `text eol=crlf`
   * with a missing incoming `filter=…` and rewrite bytes that the incoming rule
   * keeps raw. Establishing the incoming non-EOL attributes would mean either
   * re-implementing attribute matching or running the conversions themselves, so
   * differing incoming attribute evidence keeps the path raw.
   */
  async function incomingAttributeEvidenceMatches(relPath: string): Promise<boolean> {
    if (!input.incomingTree) return true;
    try {
      for (const dir of governingDirs(relPath)) {
        const incoming = await incomingAttrOid(dir);
        if (incoming === "unknown") return false;
        if (incoming === null) continue;
        if (!(await sourceEstablishesAttr(dir, incoming))) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Whether the source view already carries this exact attribute file, which is
   * what makes the non-EOL guards in that view the ones being applied.
   *
   * Attribute lookup uses a regular worktree copy before its index fallback, so
   * the worktree copy is what is compared here when there is one, and the
   * stage-0 entry only when that copy is absent. A symlink is never followed:
   * Git's attribute lookup ignores it, so a probe that followed one would accept
   * rules the source checkout never applied.
   */
  async function sourceEstablishesAttr(dir: string, incomingOid: string): Promise<boolean> {
    const rel = dir === "" ? ".gitattributes" : `${dir}/.gitattributes`;
    const path = join(input.sourceRoot, rel);
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (stat === null) {
      // No worktree copy, so the index is what attribute lookup fell back to.
      const evidence = await dirAttrEvidence(dir);
      return evidence.kind === "present" && evidence.oid === incomingOid;
    }
    if (!stat.isFile()) return false;
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      file = await open(
        path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      const opened = await file.stat();
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return false;
      if (opened.size > 1024 * 1024) return false;
      const buffer = Buffer.alloc(opened.size + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== opened.size) return false;
      const bytes = buffer.subarray(0, bytesRead);
      const algorithm: "sha1" | "sha256" = incomingOid.length === 64 ? "sha256" : "sha1";
      // A CRLF worktree copy and an LF tree blob are the same attribute lines in
      // a CRLF checkout, so either form establishes the file.
      return hashGitBlob(bytes, algorithm) === incomingOid
        || hashGitBlob(stripCrBeforeLf(bytes), algorithm) === incomingOid;
    } catch {
      return false;
    } finally {
      await file?.close();
    }
  }

  /** The indexed `.gitattributes` of one directory: absent, present, or unmerged. */
  async function dirAttrEvidence(dir: string): Promise<DirAttrEvidence> {
    const cached = attrEvidence.get(dir);
    if (cached !== undefined) return cached;
    let evidence: DirAttrEvidence;
    try {
      evidence = await readDirAttrEvidence(dir);
    } catch {
      evidence = { kind: "unknown" };
    }
    attrEvidence.set(dir, evidence);
    return evidence;
  }

  async function readDirAttrEvidence(dir: string): Promise<DirAttrEvidence> {
    const rel = dir === "" ? ".gitattributes" : `${dir}/.gitattributes`;
    const stdout = await runProbe(
      ["--literal-pathspecs", "ls-files", "-s", "-z", "--", rel],
      indexProbeOptions(input.sourceRoot, input.signal),
    );
    const entries = stdout.split("\0").filter((line) => line !== "");
    if (entries.length === 0) return { kind: "absent" };
    const stages = new Map<number, string>();
    for (const entry of entries) {
      const tab = entry.indexOf("\t");
      if (tab < 0 || entry.slice(tab + 1) !== rel) return { kind: "unknown" };
      const fields = entry.slice(0, tab).split(/\s+/);
      const oid = fields[1] ?? "";
      const stage = Number(fields[2]);
      if (!/^[0-9a-f]{40,64}$/.test(oid) || !Number.isInteger(stage)) return { kind: "unknown" };
      stages.set(stage, oid);
    }
    // An unmerged attribute file has no single content: Git resolves the
    // conflict itself, may read a non-zero stage when stage 0 is absent, and a
    // landing has no business guessing which rules that yields.
    if (stages.size !== 1 || !stages.has(0)) return { kind: "unmerged" };
    return { kind: "present", oid: stages.get(0)! };
  }

  async function dirAttrIsTrustworthy(dir: string): Promise<boolean> {
    const evidence = await dirAttrEvidence(dir);
    if (evidence.kind === "absent") return true;
    if (evidence.kind !== "present") return false;
    const cached = attrReadable.get(dir);
    if (cached !== undefined) return cached;
    let readable = true;
    try {
      // The `^{blob}` peel also rejects an entry whose object is not a blob.
      await runProbe(["cat-file", "-e", `${evidence.oid}^{blob}`], indexProbeOptions(input.sourceRoot, input.signal));
    } catch {
      readable = false;
    }
    attrReadable.set(dir, readable);
    return readable;
  }

  /** The `.gitattributes` of one directory in the integrated tree. */
  async function incomingAttrOid(dir: string): Promise<string | null | "unknown"> {
    if (!input.incomingTree) return null;
    const cached = incomingAttrs.get(dir);
    if (cached !== undefined) return cached;
    const rel = dir === "" ? ".gitattributes" : `${dir}/.gitattributes`;
    let value: string | null | "unknown" = "unknown";
    try {
      const stdout = await runProbe(
        ["--literal-pathspecs", "ls-tree", "-z", input.incomingTree.treeish, "--", rel],
        indexProbeOptions(input.sourceRoot, input.signal, {
          GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjects(input.incomingTree),
        }),
      );
      const entries = stdout.split("\0").filter((line) => line !== "");
      if (entries.length === 0) {
        value = null;
      } else if (entries.length === 1) {
        const tab = entries[0]!.indexOf("\t");
        const oid = tab < 0 ? "" : (entries[0]!.slice(0, tab).split(/\s+/)[2] ?? "");
        value = tab >= 0 && entries[0]!.slice(tab + 1) === rel && /^[0-9a-f]{40,64}$/.test(oid) ? oid : "unknown";
      }
    } catch {
      value = "unknown";
    }
    incomingAttrs.set(dir, value);
    return value;
  }

  const reader: LandingEolPolicyReader = {
    async worktreePolicyFor(relPath) {
      if (input.replacingPaths) {
        for (const dir of governingDirs(relPath)) {
          const attrPath = dir === "" ? ".gitattributes" : `${dir}/.gitattributes`;
          if (input.replacingPaths.has(attrPath)) return RAW_EOL_POLICY;
        }
      }
      return reader.policyFor(relPath);
    },
    async policyFor(relPath: string): Promise<LandingEolPolicy> {
      if (!input.enabled) return RAW_EOL_POLICY;
      const cached = policies.get(relPath);
      if (cached) return cached;
      let policy: LandingEolPolicy = RAW_EOL_POLICY;
      // Every probe started here is awaited even when one of them fails, so a
      // byte-exact fallback is never returned while a sibling probe is still
      // running against the source checkout.
      const [attrsResult, configResult, recordResult, evidenceResult] = await Promise.allSettled([
        readPathAttrs(input.sourceRoot, relPath, input.signal),
        config(),
        indexRecord(relPath),
        attributeRulesAreTrustworthy(relPath),
      ]);
      if (attrsResult.status === "fulfilled" && configResult.status === "fulfilled"
        && recordResult.status === "fulfilled" && evidenceResult.status === "fulfilled"
        && attrsResult.value !== null && evidenceResult.value) {
        const record = recordResult.value;
        const resolved = record ?? await overlayRecord(relPath);
        // The overlay may only supply the EOL action when the integrated tree's
        // attribute files are the very ones the source view resolved; otherwise
        // the non-EOL guards would be missing for the rules being applied.
        const overlayOk = record !== null || await incomingAttributeEvidenceMatches(relPath);
        if (overlayOk) {
          policy = deriveLandingEolPolicy(attrsResult.value, configResult.value, undefined, {
            // Git's own resolution settles what `git check-attr` cannot tell
            // apart — a bare `text` rule and a literal `text=set` value both
            // print `set` — and it settles the precedence of the legacy `crlf`
            // attribute and `eol`. A path with no resolution at all keeps the
            // conservative attribute fallback.
            resolvedAction: resolved?.attrs,
          });
        }
      }
      policies.set(relPath, policy);
      return policy;
    },

    async canonicalComparisonBytes(relPath, bytes): Promise<Buffer | null> {
      const policy = await this.policyFor(relPath);
      if (policy.kind !== "eol") return null;
      const canonical = canonicalEolBytes(policy, bytes);
      if (canonical === null) return null;
      // Nothing was ignored: this is an ordinary raw comparison.
      if (canonical.equals(bytes) || !policy.autoText) return canonical;
      // Auto modes carry Git's stage-0 safeguard: a path whose index blob
      // already carries carriage returns is stored exactly as it is in the
      // working tree, so a carriage-return-only difference is a real content
      // difference. A path with no index entry has no such content, and a path
      // whose record cannot be read at all fails closed. Only the source
      // checkout's own index qualifies as evidence here — never the integrated
      // tree overlay.
      const record = await indexRecord(relPath);
      if (record === null) return null;
      if (record.indexEol === "" || STAGE_ZERO_CONVERTIBLE.has(record.indexEol)) return canonical;
      if (record.indexEol === "-text" && await binaryStageZeroHasNoCrlf(input.sourceRoot, relPath, input.signal)) return canonical;
      return null;
    },

    async canonicalEquivalenceBlobId(relPath, bytes, algorithm): Promise<string | null> {
      const canonical = await this.canonicalComparisonBytes(relPath, bytes);
      return canonical === null ? null : hashGitBlob(canonical, algorithm);
    },
  };
  return reader;
}

/**
 * Index classes that prove the blob has no CRLF. `i/-text` is a binary content
 * classification, not the `-text` attribute or evidence about line endings.
 */
const STAGE_ZERO_CONVERTIBLE = new Set(["lf", "none"]);

/**
 * Git blob hash of `data` in the repository's object format. Shared by the
 * landing paths and their recovery gates so identical bytes always hash
 * identically.
 */
export function hashGitBlob(data: Buffer, algorithm: "sha1" | "sha256"): string {
  const header = `blob ${data.length}\0`;
  return createHash(algorithm).update(header).update(data).digest("hex");
}

/**
 * Repository-side ("clean") form of working-tree bytes for `policy`, or null
 * when the bytes must keep their exact raw comparison — either because the
 * path is not line-ending converted, or because Git itself would refuse to
 * normalize this content.
 *
 * Only carriage returns that directly precede a line feed are removed, which
 * is exactly Git's check-in conversion; every other byte is preserved.
 */
export function canonicalEolBytes(policy: LandingEolPolicy, bytes: Buffer): Buffer | null {
  if (policy.kind !== "eol") return null;
  if (!conversionAllowed(policy, gatherGitTextStats(bytes))) return null;
  if (!bytes.includes(0x0d)) return bytes;
  return stripCrBeforeLf(bytes);
}

/**
 * Bytes to install into the working tree for repository-side `blobBytes` under
 * `policy`: exactly what `git checkout` would write.
 *
 * Content Git would not convert passes through unchanged. So does any blob that
 * already carries a carriage return — but only under the auto modes, where that
 * is Git's historical-content guard. Under an explicit `text`/`eol=crlf` rule
 * Git converts a bare line feed even in a blob that already has CRLF pairs,
 * without doubling the pairs it already has.
 */
export function worktreeEolBytes(policy: LandingEolPolicy, blobBytes: Buffer): Buffer {
  if (policy.kind !== "eol" || policy.worktreeEol !== "crlf") return blobBytes;
  if (!conversionAllowed(policy, gatherGitTextStats(blobBytes))) return blobBytes;
  if (policy.autoText && blobBytes.includes(0x0d)) return blobBytes;
  return addCrBeforeBareLf(blobBytes);
}

/**
 * Convert landing's own canonical (line-feed) content — a merge result — back
 * into the working-tree form for `policy`.
 *
 * Unlike {@link worktreeEolBytes} this never applies the auto-mode
 * "the blob already carries a carriage return" passthrough: the input is not a
 * stored blob but text this module normalized so the three merge sides shared
 * one convention, and every line of it must come back with the checkout's line
 * ending, so the installed file never mixes two line endings (#806).
 */
export function worktreeEolFromCanonicalBytes(policy: LandingEolPolicy, bytes: Buffer): Buffer {
  if (policy.kind !== "eol" || policy.worktreeEol !== "crlf") return bytes;
  if (!bytes.includes(0x0a) || bytes.includes(0)) return bytes;
  return addCrBeforeBareLf(bytes);
}

/**
 * Blob id of the repository-side form of working-tree `bytes`, or null when
 * the bytes keep their exact raw comparison. This is the comparison that
 * answers "would Git store this working-tree content as exactly this blob?",
 * without the stage-0 safeguard; {@link
 * LandingEolPolicyReader.canonicalEquivalenceBlobId} is the gated form used by
 * landing classification.
 */
export function canonicalEolBlobId(
  policy: LandingEolPolicy,
  bytes: Buffer,
  algorithm: "sha1" | "sha256",
): string | null {
  const canonical = canonicalEolBytes(policy, bytes);
  return canonical === null ? null : hashGitBlob(canonical, algorithm);
}

/** Incremental working-tree conversion state for unbuffered transfers. */
export interface WorktreeEolTransform {
  /** Whether the policy converts at all. */
  readonly converts: boolean;
  /** Feed one chunk, receiving the bytes to write for it. */
  push(chunk: Buffer): Buffer;
  /**
   * True when the streamed conversion is not what Git would check out, so the
   * caller must write the blob's own bytes instead. Mirrors every guard
   * {@link worktreeEolBytes} applies: content Git refuses to convert, and —
   * under the auto modes only — a blob that already carries a carriage return.
   * The decision finalizes the gathered statistics with the last byte seen,
   * exactly as the buffered decision does.
   */
  needsRawRestream(): boolean;
}

/**
 * Streaming variant of {@link worktreeEolBytes} for content that must not be
 * buffered (the uncapped clean force-merge transfer).
 *
 * It converts bare line feeds to CRLF incrementally and gathers the same
 * content statistics the buffered path uses, so both paths take the same
 * decision for the same bytes. When that decision turns out to be "do not
 * convert", {@link WorktreeEolTransform.needsRawRestream} reports it and the
 * caller re-streams the blob verbatim.
 */
export function createWorktreeEolTransform(policy: LandingEolPolicy): WorktreeEolTransform {
  const converts = policy.kind === "eol" && policy.worktreeEol === "crlf";
  const auto = policy.kind === "eol" && policy.autoText;
  const stats = { nul: false, loneCr: false, printable: 0, nonPrintable: 0 };
  let previousByte: number | null = null;
  let sawCr = false;
  let sawBareLf = false;
  return {
    converts,
    push(chunk: Buffer): Buffer {
      if (!converts) return chunk;
      if (chunk.includes(0x0d)) sawCr = true;
      gatherGitTextStatsInto(stats, chunk, previousByte);
      const parts: Buffer[] = [];
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i];
        if (byte === 0x0a && previousByte !== 0x0d) {
          if (i > start) parts.push(chunk.subarray(start, i));
          parts.push(CRLF);
          start = i + 1;
          sawBareLf = true;
        }
        previousByte = byte;
      }
      if (parts.length === 0) return chunk;
      if (start < chunk.length) parts.push(chunk.subarray(start));
      return Buffer.concat(parts);
    },
    needsRawRestream(): boolean {
      // Nothing was changed, so what was written already equals the blob.
      if (!converts || !sawBareLf) return false;
      // Content Git would not convert: the blob's own bytes are the answer.
      if (!conversionAllowed(policy, finishGitTextStats(stats, previousByte))) return true;
      // Auto modes only: a blob that already carries a carriage return is
      // checked out verbatim, so the converted copy is not faithful.
      return auto && sawCr;
    },
  };
}

const CRLF = Buffer.from([0x0d, 0x0a]);

// ── content statistics ───────────────────────────────────────────────────────

/**
 * Git's text statistics, restricted to what decides line-ending conversion.
 * Mirrors `gather_stats()`: carriage returns are judged by what follows them,
 * line feeds are line endings, and every other byte is either printable or
 * non-printable.
 */
export interface GitTextStats {
  /** Content carries a NUL byte. */
  nul: boolean;
  /** Content carries a carriage return that is not followed by a line feed. */
  loneCr: boolean;
  /** Bytes Git counts as printable. */
  printable: number;
  /** Bytes Git counts as non-printable. */
  nonPrintable: number;
}

function newGitTextStats(): GitTextStats {
  return { nul: false, loneCr: false, printable: 0, nonPrintable: 0 };
}

/**
 * Whether Git's line-ending conversion applies to this content.
 *
 * Content carrying NUL is never converted, whichever rule asked: those bytes
 * stay byte-exact. The content-guarded auto modes (`text=auto`,
 * `core.autocrlf`) additionally leave content alone when it carries a lone
 * carriage return or when Git classifies it as binary by its printable to
 * non-printable ratio.
 */
function conversionAllowed(policy: LandingEolPolicy, stats: GitTextStats): boolean {
  if (policy.kind !== "eol") return false;
  if (stats.nul) return false;
  if (!policy.autoText) return true;
  if (stats.loneCr) return false;
  return !isGitAutoBinary(stats);
}

/**
 * Git's auto-mode binary decision: content is binary when it carries a NUL
 * byte, a lone carriage return, or too few printable bytes for its
 * non-printable ones. The 128-to-one ratio is Git's own threshold.
 */
export function isGitAutoBinary(stats: GitTextStats): boolean {
  return stats.nul || stats.loneCr || stats.printable < stats.nonPrintable * 128;
}

/** Gather Git's text statistics for a whole buffer, finalized at its end. */
export function gatherGitTextStats(bytes: Buffer): GitTextStats {
  const stats = newGitTextStats();
  gatherGitTextStatsInto(stats, bytes, null);
  return finishGitTextStats(stats, bytes.at(-1));
}

/**
 * Apply Git's two end-of-input rules: a carriage return with nothing after it is
 * a lone carriage return, and a final DOS EOF byte (`0x1a`) is excluded from the
 * non-printable count. Buffered and streaming decisions finalize once, after the
 * last byte, so they cannot disagree.
 */
function finishGitTextStats(
  stats: GitTextStats,
  lastByte: number | null | undefined,
): GitTextStats {
  return {
    nul: stats.nul,
    loneCr: stats.loneCr || lastByte === 0x0d,
    printable: stats.printable,
    nonPrintable: stats.nonPrintable - (lastByte === 0x1a ? 1 : 0),
  };
}

/**
 * Add one chunk to running statistics. `previousByte` is the last byte of the
 * preceding chunk so a carriage return at a chunk boundary is judged against
 * the line feed that may follow it. A carriage return that ends the content, and
 * a final DOS EOF byte, are settled once by {@link finishGitTextStats}.
 * not a lone carriage return, exactly as Git treats it.
 */
function gatherGitTextStatsInto(stats: GitTextStats, chunk: Buffer, previousByte: number | null): void {
  let previous = previousByte;
  for (let i = 0; i < chunk.length; i++) {
    const byte = chunk[i]!;
    if (byte === 0x0a) {
      // A line feed closes a CRLF pair; the line ending itself is neither
      // printable nor non-printable.
      previous = byte;
      continue;
    }
    if (byte === 0x0d) {
      // A carriage return followed by another carriage return leaves the first
      // one lone. Whether a carriage return that ends the content is lone is
      // settled once, by finishGitTextStats(), after the last byte.
      if (previous === 0x0d) stats.loneCr = true;
      previous = byte;
      continue;
    }
    // Any other byte following a carriage return makes that carriage return
    // lone, which is what makes Git leave the content alone.
    if (previous === 0x0d) stats.loneCr = true;
    if (byte === 0) {
      stats.nul = true;
    } else if (isGitPrintableByte(byte)) {
      stats.printable++;
    } else {
      stats.nonPrintable++;
    }
    previous = byte;
  }
}

/**
 * Bytes Git's `gather_stats` counts as printable: 0x08, 0x09, 0x0c, 0x1b, the
 * printable ASCII range, and every high-bit byte. Everything else (except line
 * feed and carriage return, which are line-ending bytes) counts as
 * non-printable, which is what makes the auto-mode ratio decide.
 */
function isGitPrintableByte(byte: number): boolean {
  if (byte >= 0x20 && byte <= 0x7e) return true;
  if (byte >= 0x80) return true;
  return byte === 0x08 || byte === 0x09 || byte === 0x0c || byte === 0x1b;
}

function stripCrBeforeLf(bytes: Buffer): Buffer {
  const out = Buffer.alloc(bytes.length);
  let written = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) continue;
    out[written++] = bytes[i]!;
  }
  return out.subarray(0, written);
}

/** Turn every bare line feed into CRLF, leaving existing CRLF pairs alone. */
function addCrBeforeBareLf(bytes: Buffer): Buffer {
  const out = Buffer.alloc(bytes.length * 2);
  let written = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a && bytes[i - 1] !== 0x0d) out[written++] = 0x0d;
    out[written++] = bytes[i]!;
  }
  return out.subarray(0, written);
}

// ── policy derivation ────────────────────────────────────────────────────────

/** Extra knowledge a caller has about a path's attributes. */
export interface LandingEolAttrFacts {
  /**
   * Git's own resolved attribute action for the path, from the `attr/` column
   * of `git ls-files --eol`. It is authoritative, and it is what settles the
   * forms `git check-attr` cannot distinguish — a bare `text` rule and a
   * literal `text=set` value both display as `set`. When no record resolves,
   * the attribute fallback below is used instead.
   */
  resolvedAction?: string;
}

/**
 * Resolve the effective policy from a path's attributes and the checkout's
 * configuration, following the precedence Git applies:
 *
 * - `ident`, `filter`, or `working-tree-encoding` selecting a conversion →
 *   byte-exact. `ident` selects one only when it is boolean-set; `filter` and
 *   `working-tree-encoding` select one for any value, because the value is the
 *   driver or encoding name. Their conversion is not a line ending, so their content is
 *   never equivalent and no filter driver is run. A named driver such as
 *   `filter=false` counts as carrying a value.
 * - `-text` turns conversion off for the path, overriding everything else.
 * - `text` and `text=auto` decide the path by themselves; `-crlf` only matters
 *   when `text` leaves the decision open, where it overrides `core.autocrlf`.
 * - `crlf`, `crlf=input`, `eol=lf`, and `eol=crlf` force conversion when
 *   nothing else decided; `eol` also fixes the working-tree ending.
 * - With nothing deciding, `core.autocrlf=true`/`input` selects the guarded
 *   auto mode with a CRLF/LF working tree; anything else stays exact.
 * - The working-tree ending is the explicit `eol` attribute first, then
 *   `core.autocrlf` (`true` → CRLF, `input` → LF, overriding `core.eol`), then
 *   `core.eol`, then the platform default. Unrecognised attribute values
 *   decide nothing, exactly as Git ignores them.
 */
export function deriveLandingEolPolicy(
  attrs: LandingEolAttrs,
  config: LandingEolConfig,
  nativeEol: "lf" | "crlf" = process.platform === "win32" ? "crlf" : "lf",
  facts: LandingEolAttrFacts = {},
): LandingEolPolicy {
  // A non-EOL conversion is in play: never treat the content as equivalent and
  // never convert, because only Git's ident/filter/encoding driver could
  // produce (or undo) those bytes, and it is never executed here.
  //
  // `ident` is different from the other two: Git enables `$Id$` expansion only
  // for a boolean-set attribute, so a bare `ident` (displayed `set`) is the only
  // spelling that converts. `-ident` and `ident=unset` both display `unset`,
  // `ident=false` displays `false`, and any other value is a literal Git does
  // not read as true — none of them converts, and none of them may hold up
  // line-ending handling. `filter` and `working-tree-encoding` do take their
  // value as a name, so any value present stays guarded.
  if (attrs.ident === "set") return RAW_EOL_POLICY;
  if (carriesValue(attrs.filter)) return RAW_EOL_POLICY;
  if (carriesValue(attrs.workingTreeEncoding)) return RAW_EOL_POLICY;

  // Git's own resolution when it is available: it already applied the full
  // precedence, including the legacy `crlf` attribute and the `eol` default.
  if (facts.resolvedAction !== undefined) return policyFromResolvedAction(facts.resolvedAction, config, nativeEol);

  // `-text` is an explicit assertion that the path is not text. It wins over
  // every line-ending rule, including `eol`.
  if (attrs.text === "unset") return RAW_EOL_POLICY;

  // Which rule decides that this path is text at all. `false` is a real value
  // that decides nothing, so the fallback rules still apply, exactly as Git
  // treats it.
  let mode: "auto" | "forced" | null = null;
  let worktreeEol: "lf" | "crlf" | null = null;
  if (attrs.text === "auto") mode = "auto";
  else if (attrs.text === "set") {
    // Without a resolution, `git check-attr` cannot distinguish `text` from
    // `text=<literal "set">`, and only a bare rule is a text rule. The
    // attribute therefore decides nothing here — as an unrecognised value does
    // — and the remaining rules and `core.autocrlf` still apply.
    mode = null;
  }

  // The legacy `crlf` attribute is consulted before `eol`, and only while the
  // action is still open: `-crlf` asserts the path is not text, which `eol`
  // does not override, while `crlf=input` forces conversion to LF. A bare
  // `crlf` rule and a literal `crlf=<value "set">` both display as `set`, and
  // only the first is a rule, so without a resolution the ambiguity stays
  // byte-exact; a resolved bare rule arrives through `resolvedAction` instead.
  if (mode === null) {
    if (attrs.crlf === "set") return RAW_EOL_POLICY;
    if (attrs.crlf === "input") {
      mode = "forced";
      worktreeEol = "lf";
    } else if (attrs.crlf === "unset") {
      return RAW_EOL_POLICY;
    }
  }

  if (attrs.eol === "crlf") {
    mode ??= "forced";
    worktreeEol = "crlf";
  } else if (attrs.eol === "lf") {
    mode ??= "forced";
    worktreeEol = "lf";
  }

  if (mode === null) {
    // Nothing in the attributes decides: core.autocrlf is the fallback.
    if (config.autocrlf === "true" || config.autocrlf === "input") mode = "auto";
    else return RAW_EOL_POLICY;
  }

  if (worktreeEol === null) worktreeEol = defaultCheckoutEol(config, nativeEol);

  return { kind: "eol", worktreeEol, autoText: mode === "auto" };
}

/**
 * Turn Git's own resolved attribute action into a policy. The action is the
 * `attr/` column of `git ls-files --eol`: `-text` for a path Git treats as not
 * text, empty for "no rule", and otherwise `text`, `text=auto`, optionally with
 * ` eol=lf` or ` eol=crlf`. Anything else fails closed.
 */
function policyFromResolvedAction(
  action: string,
  config: LandingEolConfig,
  nativeEol: "lf" | "crlf",
): LandingEolPolicy {
  if (action === "-text") return RAW_EOL_POLICY;
  if (action === "") {
    // No attribute rule: only `core.autocrlf` converts, and it converts as the
    // content-guarded auto mode.
    if (config.autocrlf !== "true" && config.autocrlf !== "input") return RAW_EOL_POLICY;
    return { kind: "eol", autoText: true, worktreeEol: config.autocrlf === "true" ? "crlf" : "lf" };
  }
  const match = /^(text)(=auto)?( eol=(lf|crlf))?$/.exec(action);
  if (!match) return RAW_EOL_POLICY;
  const ending = match[4] === "lf" || match[4] === "crlf" ? match[4] : defaultCheckoutEol(config, nativeEol);
  return { kind: "eol", autoText: match[2] === "=auto", worktreeEol: ending };
}

/** The line ending a checkout uses when no attribute fixes one. */
function defaultCheckoutEol(config: LandingEolConfig, nativeEol: "lf" | "crlf"): "lf" | "crlf" {
  if (config.autocrlf === "true") return "crlf";
  if (config.autocrlf === "input") return "lf";
  return config.coreEol === "native" ? nativeEol : config.coreEol;
}

/**
 * True when an attribute carries a value at all: neither absent nor negated.
 * Unlike a plain boolean attribute, `filter=false` and
 * `working-tree-encoding=false` name a driver and an encoding, so they carry a
 * value and their path keeps byte-exact handling. The probes below report a
 * present non-EOL attribute as `set` whatever it displays, so a driver named
 * `unset` or `unspecified` is never mistaken for an absent one.
 */
function carriesValue(value: string): boolean {
  return value !== "unspecified" && value !== "unset";
}

// ── read-only probes ─────────────────────────────────────────────────────────

async function readPathAttrs(sourceRoot: string, relPath: string, signal?: AbortSignal): Promise<LandingEolAttrs | null> {
  const stdout = await runProbe(
    ["check-attr", "-z", "--all", "--", relPath],
    indexProbeOptions(sourceRoot, signal),
  );
  const records = stdout.split("\0");
  if (records.at(-1) === "") records.pop();
  if (records.length % 3 !== 0) return null;
  const values = new Map<string, string>();
  for (let i = 0; i < records.length; i += 3) {
    if (records[i] !== relPath) return null;
    values.set(records[i + 1]!, records[i + 2]!);
  }
  const value = (name: string): string => values.get(name) ?? "unspecified";
  // Listing every assigned attribute is what separates "absent" from "assigned
  // the literal string `unset` or `unspecified`": only the first is absent.
  // A present non-EOL attribute is therefore treated as conversion-managed
  // without running the driver it names to find out what it would do.
  const nonEolValue = (name: string): string => values.has(name) ? "set" : "unspecified";
  return {
    text: value("text"),
    crlf: value("crlf"),
    eol: value("eol"),
    // `ident` keeps its displayed value: Git reads only the boolean-set token as
    // "expand", so the other spellings must stay distinguishable here.
    ident: value("ident"),
    filter: nonEolValue("filter"),
    workingTreeEncoding: nonEolValue("working-tree-encoding"),
  };
}

/**
 * Read Git's own resolution of the line-ending attributes for a path, plus the
 * line-ending class of its stage-0 blob. `git ls-files --eol` reads the index
 * and the object database without writing either, refreshes no stat cache, and
 * runs no filter driver.
 *
 * Pathspecs are forced literal: a legal filename containing glob metacharacters
 * must never make Git report some other path, and the returned record is still
 * checked to name the requested path. Git lists cached and untracked paths in
 * separate passes, so a tracked path only appears without `--others` and an
 * untracked path — including an ignored one, whose conversion rules are
 * unchanged — only appears with it. Both passes are read-only; the second runs
 * only when the first found nothing.
 *
 * With `incomingTree`, Git is additionally asked to resolve the attributes
 * against that tree (`--with-tree=<treeish>`, objects reached read-only through
 * `GIT_ALTERNATE_OBJECT_DIRECTORIES`). That supplies the resolution for an
 * incoming path with no index entry and no file on disk; its index class says
 * nothing about the source index and is never used as such.
 */
async function readIndexEolRecord(
  sourceRoot: string,
  relPath: string,
  signal?: AbortSignal,
  incomingTree?: { repositoryPath: string; treeish: string },
): Promise<LandingEolIndexRecord | null> {
  const args = (extra: string[]): string[] => [
    "--literal-pathspecs", "ls-files", "--eol", "-z", ...extra, "--", relPath,
  ];
  const alternates = incomingTree ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjects(incomingTree) } : undefined;
  const options = indexProbeOptions(sourceRoot, signal, alternates);
  let stdout = await runProbe(
    args(incomingTree ? [`--with-tree=${incomingTree.treeish}`] : []),
    options,
  );
  const probingUntracked = stdout === "" && !incomingTree;
  if (probingUntracked) {
    stdout = await runProbe(args(["--others"]), indexProbeOptions(sourceRoot, signal));
  }
  const entries = stdout.split("\0");
  if (entries.at(-1) === "") entries.pop();
  if (entries.length === 0) return null;
  // Only a single stage-0 entry can be interpreted unambiguously, and it must
  // name the path that was asked for.
  if (entries.length !== 1) return null;
  const entry = entries[0]!;
  const tab = entry.indexOf("\t");
  if (tab < 0 || entry.slice(tab + 1) !== relPath) return null;
  const record = parseIndexEolRecord(entry);
  // A cached record's class is only trustworthy when Git could read the blob it
  // describes. With fetching disabled, a partial clone reports `none` for a
  // blob that is simply not present, and a submodule entry reports no class at
  // all — neither is proof that the stage-0 content has no carriage-return line
  // ending to safeguard, so both become `unknown` and fail closed. The class
  // `lf`, `crlf`, `mixed`, or `-text` can only come from content that was read,
  // so the common case costs no extra subprocess.
  if (!incomingTree && !probingUntracked && record !== null
    && (record.indexEol === "" || record.indexEol === "none")
    && !(await stageZeroBlobIsReadable(sourceRoot, relPath, signal))) {
    return { ...record, indexEol: "unknown" };
  }
  return record;
}

/**
 * Whether the stage-0 blob of a cached index entry can actually be read. Both
 * subprocesses run with fetching and transports disabled, so a promisor object
 * that is not present fails here instead of being fetched into the source
 * object store.
 */
async function stageZeroBlobIsReadable(sourceRoot: string, relPath: string, signal?: AbortSignal): Promise<boolean> {
  const oid = await stageZeroBlobOid(sourceRoot, relPath, signal);
  if (!oid) return false;
  try {
    // Reject submodule entries, which name a commit rather than a blob.
    await runProbe(["cat-file", "-e", `${oid}^{blob}`], indexProbeOptions(sourceRoot, signal));
    return true;
  } catch {
    return false;
  }
}

async function binaryStageZeroHasNoCrlf(sourceRoot: string, relPath: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const oid = await stageZeroBlobOid(sourceRoot, relPath, signal);
    if (!oid) return false;
    // The bounded probe fails closed on unreadable or oversized blobs. UTF-8
    // decoding preserves the ASCII CR/LF pair even in binary data.
    const contents = await runProbe(["cat-file", "blob", oid], indexProbeOptions(sourceRoot, signal));
    return !contents.includes("\r\n");
  } catch {
    return false;
  }
}

async function stageZeroBlobOid(sourceRoot: string, relPath: string, signal?: AbortSignal): Promise<string | null> {
  const stdout = await runProbe(
    ["--literal-pathspecs", "ls-files", "-s", "-z", "--", relPath],
    indexProbeOptions(sourceRoot, signal),
  );
  const entries = stdout.split("\0").filter((line) => line !== "");
  if (entries.length !== 1) return null;
  const entry = entries[0]!;
  const tab = entry.indexOf("\t");
  if (tab < 0 || entry.slice(tab + 1) !== relPath) return null;
  const [, oid, stage] = entry.slice(0, tab).split(/\s+/);
  return stage === "0" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid ?? "") ? oid! : null;
}

/** Directories whose `.gitattributes` can govern a repository-relative path. */
function governingDirs(relPath: string): string[] {
  const dirs = [""];
  let depth = relPath.indexOf("/");
  while (depth > 0) {
    dirs.push(relPath.slice(0, depth));
    depth = relPath.indexOf("/", depth + 1);
  }
  return dirs;
}

/**
 * The integrated tree's object store as one `GIT_ALTERNATE_OBJECT_DIRECTORIES`
 * entry, appended to anything the process already inherited.
 *
 * The path is C-quoted because the list is colon-separated and an artifact
 * directory may legally contain a colon: unquoted, Git splits one entry into
 * several wrong ones and the overlay silently resolves nothing.
 */
function alternateObjects(incomingTree: { repositoryPath: string }): string {
  const objects = '"' + join(incomingTree.repositoryPath, "objects").replace(/["\\]/g, "\\$&") + '"';
  const existing = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  return existing ? `${objects}${delimiter}${existing}` : objects;
}

/**
 * The indexed `.gitattributes` of one directory.
 *
 * `unmerged` means the entry has stages other than 0 (or several), so it has no
 * single content; `unknown` means the probe could not be read at all.
 */
type DirAttrEvidence =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly oid: string }
  | { readonly kind: "unmerged" }
  | { readonly kind: "unknown" };

/** `core.eol` is matched case-insensitively, exactly as Git's parser does. */
function foldCoreEol(value: string | null | undefined): "lf" | "crlf" | "native" {
  const folded = (value ?? "").toLowerCase();
  return folded === "lf" || folded === "crlf" || folded === "native" ? folded : "native";
}

function indexProbeOptions(sourceRoot: string, signal?: AbortSignal, extraEnv?: Record<string, string>): ProbeOptions {
  return {
    cwd: sourceRoot,
    env: { ...process.env, ...EOL_PROBE_ENV, ...extraEnv } as NodeJS.ProcessEnv,
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
    signal,
  };
}

/** Options for one read-only Git probe. */
interface ProbeOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeout: number;
  readonly maxBuffer: number;
  readonly signal?: AbortSignal;
}

/** A probe failure records the child's exit status so callers can read into it. */
class ProbeError extends Error {
  constructor(message: string, readonly exitCode: number | null) {
    super(message);
    this.name = "ProbeError";
  }
}

/**
 * Run one read-only Git probe, settling only once the child has closed.
 *
 * `execFile` can report a failure — an abort, an oversized response, an exit
 * error — while the child or its stdio is still open, so a policy lookup that
 * returned its byte-exact fallback at that moment would leave a probe running
 * against the source checkout. This runner settles from the child's `close`
 * event, which fires after stdout and stderr have finished, and kills the child
 * on abort or timeout instead of abandoning it. Failures are recorded rather
 * than raised early, so a caller can wait for every probe it started before
 * acting on the first one that failed.
 */
function runProbe(args: string[], options: ProbeOptions): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (options.signal?.aborted) {
      // Nothing was started, so there is nothing to wait for.
      reject(new ProbeError("git probe aborted before spawn", null));
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn("git", args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let failure: Error | undefined;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const kill = (reason: string) => {
      failure ??= new ProbeError(`git ${args[0] ?? ""} probe ${reason}`, null);
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone; `close` still decides when the caller is released.
      }
    };
    const settle = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (failure) reject(failure);
      else resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onAbort = () => kill("aborted");

    options.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => kill(`timed out after ${options.timeout}ms`), options.timeout);

    child.on("error", (error) => {
      // Node always emits `close` after a spawn `error`, once the stdio streams
      // have finished, so the error is only recorded: the caller is released by
      // `close` and never while a stream can still be closing.
      failure ??= error;
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (piece: string) => {
      size += Buffer.byteLength(piece);
      if (size > options.maxBuffer) {
        kill(`exceeded ${options.maxBuffer} bytes of output`);
        return;
      }
      chunks.push(Buffer.from(piece));
    });
    // stderr is drained and discarded: probes never need it, and an unreadable
    // pipe would hold `close` open forever.
    child.stderr?.on("data", () => { /* drain */ });
    child.on("close", (code, signalName) => {
      if (!failure && code !== 0) {
        failure = new ProbeError(
          `git ${args[0] ?? ""} probe failed (${signalName ? `signal ${signalName}` : `exit ${code}`})`,
          code,
        );
      }
      settle();
    });
  });
}

/** Parse one `<i/..> <w/..> attr/<tokens>\t<path>` record. */
export function parseIndexEolRecord(entry: string): LandingEolIndexRecord | null {
  const tab = entry.indexOf("\t");
  if (tab < 0) return null;
  const fields = entry.slice(0, tab).trim();
  const indexMatch = /^i\/(\S*)/.exec(fields);
  const attrMatch = /(?:^|\s)attr\/([^\t]*)/.exec(fields);
  if (!indexMatch || !attrMatch) return null;
  return { indexEol: indexMatch[1]!, attrs: attrMatch[1]!.trim() };
}

async function readEolConfig(sourceRoot: string, signal?: AbortSignal): Promise<LandingEolConfig> {
  const [autocrlfRaw, eolRaw] = await Promise.all([
    readConfigValue(sourceRoot, "core.autocrlf", signal),
    readConfigValue(sourceRoot, "core.eol", signal),
  ]);
  return {
    autocrlf: await normalizeAutocrlf(sourceRoot, autocrlfRaw, signal),
    coreEol: foldCoreEol(eolRaw),
  };
}

/** `git config --get`: the value, null for an unset key, undefined on failure. */
async function readConfigValue(sourceRoot: string, key: string, signal?: AbortSignal): Promise<string | null | undefined> {
  try {
    const stdout = await runProbe(["config", "--get", key], configProbeOptions(sourceRoot, signal));
    return stdout.trim();
  } catch (error) {
    // `git config --get` exits 1 with no output when the key is unset.
    if (error instanceof ProbeError && error.exitCode === 1) return null;
    return undefined;
  }
}

/** Options for the config probes, which read no objects and need no alternates. */
function configProbeOptions(sourceRoot: string, signal?: AbortSignal): ProbeOptions {
  return {
    cwd: sourceRoot,
    env: { ...process.env, ...GIT_ENV } as NodeJS.ProcessEnv,
    timeout: 30_000,
    maxBuffer: 64 * 1024,
    signal,
  };
}

/**
 * Fold `core.autocrlf` to Git's three effective states. `input` is Git's own
 * non-boolean special value; every other value is resolved by Git's typed
 * boolean parser (`--type=bool`), so Git's accepted synonyms — and its answer
 * for an explicitly empty value, which is false — are honoured rather than
 * guessed. Anything Git refuses to parse fails closed to byte-exact handling.
 */
async function normalizeAutocrlf(
  sourceRoot: string,
  raw: string | null | undefined,
  signal?: AbortSignal,
): Promise<LandingEolConfig["autocrlf"]> {
  if (raw === undefined) return "unknown";
  if (raw === null) return "false";
  if (raw.trim().toLowerCase() === "input") return "input";
  try {
    const stdout = await runProbe(["config", "--type=bool", "--get", "core.autocrlf"], {
      ...configProbeOptions(sourceRoot, signal),
      maxBuffer: 1024,
    });
    const parsed = stdout.trim().toLowerCase();
    if (parsed === "true") return "true";
    if (parsed === "false") return "false";
  } catch {
    // Fall through: an unparseable value is not a conversion we can prove.
  }
  return "unknown";
}
