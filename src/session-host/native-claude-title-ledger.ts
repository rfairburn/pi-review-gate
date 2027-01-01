/**
 * Which titles one bound transcript named for ONE owned native Claude run, and how
 * much of that file was read to say so (issue #690).
 *
 * Ranking, admission, and coverage only. This ledger performs no IO, holds no path
 * or session, and calls nothing back: the acquisition controller owns every read,
 * the scope fences a read must pass, the malformed-row check, the statusLine guard,
 * and the moment a title is offered to the owner.
 *
 * Titles and coverage are withdrawn separately because different boundaries end
 * them. Losing the proved identity forgets the titles but not what was read
 * ({@link NativeClaudeTitleLedger.forgetTitles}); retiring the transcript lane ends
 * the coverage but not the titles ({@link NativeClaudeTitleLedger.retireCoverage}).
 * The controller decides which applies.
 */

import type { NativeJsonlFileIdentity } from "./native-jsonl-tail";

/**
 * One title commit, from one read of one file: the file it came from, whether that
 * read covered the WHOLE file, and each title kind together with the byte offset of
 * the row it was read from.
 */
export interface NativeClaudeTitleFacts {
  readonly identity: NativeJsonlFileIdentity;
  /**
   * True only when this read covered the file from its first record to its last
   * byte. That is what proves a conversation has NO custom title; a window that
   * starts later can prove a custom title EXISTS, but never that one is absent.
   */
  readonly wholeFile: boolean;
  /**
   * The absolute offset of the first complete record this read positively returned,
   * or -1 when it returned none. With {@link NativeClaudeTitleFacts.coveredThrough}
   * this is the exact span one read proved, which is what lets a bounded window that
   * overlaps what earlier reads already proved close a gap those earlier reads left.
   */
  readonly coveredFrom: number;
  /**
   * The offset through which this read positively covered the file. A coverage claim
   * is only as current as the bytes it reached: a read that stopped before newer
   * rows were appended says nothing about what those rows hold.
   */
  readonly coveredThrough: number;
  /**
   * True when this read consumed through the file's LAST byte, so nothing sits
   * unread after {@link NativeClaudeTitleFacts.coveredThrough}.
   */
  readonly reachedEnd: boolean;
  readonly custom: { readonly value: string; readonly offset: number } | null;
  readonly ai: { readonly value: string; readonly offset: number } | null;
}

export class NativeClaudeTitleLedger {
  /**
   * The last provider CUSTOM title this run's own ROOT rows named for the CURRENT
   * binding, and the last provider-GENERATED title they named — kept apart, in
   * file order, last-wins, exactly as the provider's own summary fold ranks them:
   * a custom title outranks any generated one. Null means that kind was never
   * named for this binding, which is unknown, not a claim of none.
   */
  #customTitle: string | null = null;
  #aiTitle: string | null = null;
  /**
   * True once some read has established what this file's LAST custom-title row is,
   * including the case where the whole file was covered and no such row exists.
   * While it is false, a provider-GENERATED title cannot be published at all: an
   * unread head could still hold a custom title, and the provider's own fold ranks
   * custom over generated, so choosing the generated one would be a guess about a
   * field this host never read.
   */
  #customTitleCeilingKnown = false;
  /**
   * The offset a read must positively cover THROUGH before its whole-file coverage
   * may re-establish the custom-title ceiling. 0 when nothing is outstanding.
   *
   * The ceiling is a claim about COVERAGE, and a skipped gap under a `Stop` barrier
   * takes it away: rows this run has not read may hold a custom title. Only a read
   * that actually reached past those rows can put the claim back, so a whole-file
   * snapshot taken BEFORE the gap — an older metadata read still in flight, which
   * lands after the barrier's own window already recorded a generated title — can
   * never transiently rank that generated title over a custom row it never saw.
   */
  #titleCeilingThrough = 0;
  /**
   * The file that incurred the obligation above, or null when none is outstanding.
   * A skipped-gap offset only means something for the file whose own `Stop` sized it:
   * it is kept tied to that dev/ino, independently of which file last committed title
   * facts, so neither a replacement behind the same path nor the first commit of the
   * file a newer barrier was taken from can silently cancel it — or quietly settle it
   * with another file's coverage.
   */
  #titleCeilingIdentity: NativeJsonlFileIdentity | null = null;
  /**
   * The offset through which this lane has read the CURRENT bound file CONTIGUOUSLY
   * from its first record (0 when nothing is proven). A gap left under a `Stop`
   * barrier is closed once this prefix runs THROUGH the barrier — by a bounded window
   * that starts inside it, or by several reads whose verified spans touch. Coverage
   * is therefore decided by which bytes were actually read and parsed, and never by
   * the order the reads happened to land in.
   */
  #titleProvenThrough = 0;
  /**
   * Verified spans of the CURRENT bound file that lie ABOVE the proven prefix, kept
   * while a `Stop` gap is open. More than one turn can verify its own stretch before
   * any recovery read lands, so these are kept as a disjoint set ordered from the
   * prefix outward, and each is absorbed the moment the prefix reaches it. Absorbing
   * spans never bridges a stretch nobody read.
   */
  #titlePendingSpans: { from: number; through: number }[] = [];
  /**
   * The file the held title facts came from, and the offset of the last row of each
   * kind applied from it (-1 when that kind was never applied). Offsets are only
   * comparable inside one file identity, so the identity travels with them, and a
   * later title read of the same file can never roll the row back to an older row's
   * title.
   */
  #titleSource: {
    readonly dev: bigint;
    readonly ino: bigint;
    customOffset: number;
    aiOffset: number;
  } | null = null;

  /** The one title this ledger can honestly name now, or null when it is unknown. */
  publishable(): string | null {
    // A custom title outranks a generated one, exactly as the provider's own fold
    // ranks them. A generated one is publishable only once some read has established
    // what this file's last custom row is (including "there is none"): while that is
    // unknown, a custom title this host never read could still outrank it.
    return this.#customTitle
      ?? (this.#customTitleCeilingKnown ? this.#aiTitle : null);
  }

  /** Whether one fully parsed read proved enough about its file to be committed. */
  admits(
    read: Pick<NativeClaudeTitleFacts, "identity" | "wholeFile" | "coveredFrom" | "reachedEnd" | "custom">,
  ): boolean {
    const { identity, wholeFile, coveredFrom, reachedEnd, custom } = read;
    // A read that found no title row is still worth committing when its span
    // joins the coverage a skipped gap still needs: that is what makes a generated
    // title publishable again, and it is a fact about THIS file. It is admitted on
    // its own verified span, NOT on reaching the end of the file — a row the
    // provider was still appending above the barrier is no reason to discard bytes
    // this read did read and parse.
    // The proven prefix is a fact about the file that EARNED it, so it may only
    // admit this read when this read's own file is that file. Checking the
    // identity afterwards, at commit, is too late: the old file's prefix has
    // already qualified a replacement's bounded tail.
    const earned = this.#titleSource;
    const sameFile = earned !== null
      && earned.dev === identity.dev && earned.ino === identity.ino;
    // The obligation is a fact about the file whose own `Stop` incurred it, and
    // only that file's coverage can settle it. A span starting at byte 0 proves
    // its own prefix and needs no earlier title read — but it may settle a gap
    // only for the file the gap belongs to, and a bounded span may borrow the
    // open gap for that same file alone.
    const owedHere = this.#ceilingOwedByName(identity.dev, identity.ino);
    const firstRecoverySpan = coveredFrom === 0 && owedHere;
    return wholeFile || custom !== null || firstRecoverySpan
      || (sameFile && coveredFrom >= 0
        && coveredFrom <= this.#titleProvenThrough
        && (owedHere || reachedEnd));
  }

  /**
   * Commit title facts from one read of one file, in the only order that is honest
   * about a JSONL file: by the byte offset of the row they came from, inside one
   * file identity. A title read that started earlier and lands later can therefore
   * never roll the row back to an older row's title, which is what lets the
   * whole-file hydration read and the watched incremental reads run concurrently —
   * and lets the incremental read that already consumed a rename keep it.
   *
   * A custom title found anywhere in a window that reaches the end of the file IS
   * that file's last custom row, and a window that starts at byte 0 says the file
   * holds none; either establishes the ceiling a generated title needs. Nothing here
   * re-reads, arms, retires, or publishes a status fact.
   */
  apply(facts: NativeClaudeTitleFacts): void {
    const held = this.#titleSource;
    const source = held !== null && held.dev === facts.identity.dev && held.ino === facts.identity.ino
      ? held
      // A different file behind this binding is a different source: its rows are
      // neither older nor newer than the old file's, so its own offsets start here,
      // and so do the coverage facts that were true of the old file alone.
      : { dev: facts.identity.dev, ino: facts.identity.ino, customOffset: -1, aiOffset: -1 };
    if (held !== null && source !== held) {
      // A DIFFERENT file behind this binding: coverage proven of the old one says
      // nothing of the new one. The first commit for a file is not a replacement, so
      // an obligation THIS file's own `Stop` incurred survives it; one the old file
      // incurred does not travel to the new one.
      this.#titleProvenThrough = 0;
      this.#titlePendingSpans = [];
      if (!this.#ceilingOwedByName(source.dev, source.ino)) {
        this.#titleCeilingThrough = 0;
        this.#titleCeilingIdentity = null;
      }
    }
    if (facts.custom !== null && facts.custom.offset >= source.customOffset) {
      this.#customTitle = facts.custom.value;
      source.customOffset = facts.custom.offset;
    }
    if (facts.ai !== null && facts.ai.offset >= source.aiOffset) {
      this.#aiTitle = facts.ai.value;
      source.aiOffset = facts.ai.offset;
    }
    this.#titleSource = source;
    // Coverage, in the order the facts actually build on each other:
    // 1. Accept coverage separately from deciding what it settles. Every span this
    //    read positively returned is offered to the ledger: one that starts at or
    //    inside the proven prefix joins it, and any kept span the grown prefix now
    //    touches is absorbed with it, in one pass. While a `Stop` gap is open, spans
    //    above the prefix are KEPT — more than one, because two turns can each verify
    //    their own stretch before any recovery read lands, and a later one must not
    //    discard an earlier one it does not touch.
    const gapOpen = this.#ceilingOwedByName(facts.identity.dev, facts.identity.ino);
    const contiguous = facts.coveredFrom >= 0 && facts.coveredFrom <= this.#titleProvenThrough;
    if (facts.coveredFrom >= 0 && (contiguous || gapOpen)) {
      const spans = [...this.#titlePendingSpans, { from: facts.coveredFrom, through: facts.coveredThrough }]
        .sort((a, b) => a.from - b.from);
      const pending: { from: number; through: number }[] = [];
      for (const span of spans) {
        if (span.from <= this.#titleProvenThrough) {
          this.#titleProvenThrough = Math.max(this.#titleProvenThrough, span.through);
        } else {
          const last = pending.at(-1);
          if (last !== undefined && span.from <= last.through) {
            last.through = Math.max(last.through, span.through);
          } else {
            pending.push({ ...span });
          }
        }
      }
      // Bound the ledger while a read is stalled; the spans nearest the prefix are the
      // only ones a later read can ever be reached from.
      this.#titlePendingSpans = pending.slice(0, 16);
    }
    // 2. The custom-title ceiling — the claim that this file's last custom row is
    //    known, which is what makes a GENERATED title publishable at all — is put back
    //    by a custom row this window reached; by verified coverage that now runs
    //    THROUGH every byte a skipped gap left unread, up to the highest barrier still
    //    owed; or, with no gap open, by a read that covered the file end to end. A
    //    span is claimed only through its last COMPLETE record, so a partially
    //    appended row is never part of a proof: not one the barrier sits inside (the
    //    coverage stops short of the barrier), and not one above it (its bytes are
    //    simply unclaimed). A read that covered the file BEFORE rows were appended
    //    below it, or one with unread or unreadable bytes in between, settles nothing.
    const closesGap = gapOpen && this.#titleProvenThrough >= this.#titleCeilingThrough;
    if (facts.custom !== null || closesGap
      || (!gapOpen && (facts.wholeFile || (contiguous && facts.reachedEnd)))) {
      this.#customTitleCeilingKnown = true;
    }
    if (closesGap) {
      this.#titleCeilingThrough = 0;
      this.#titleCeilingIdentity = null;
      this.#titlePendingSpans = [];
    }
  }

  /**
   * Record that a `Stop` barrier left rows of this exact file unread below it. Until
   * it is settled the debt only grows for one file, and a barrier on another file
   * replaces it.
   */
  oweCoverageThrough(barrierSize: number, barrierIdentity: NativeJsonlFileIdentity): void {
    // The ceiling is a claim about COVERAGE: "a read established what this file's
    // last custom row is". Rows this run has never read now sit below the barrier,
    // and one of them may be a custom title, so an older whole-file read no longer
    // establishes it. Until a read that actually reached past those rows lands, a
    // generated title in a window above the barrier is therefore not publishable
    // from ANY source — which is exactly the rule this lane already applies to a
    // generated title over an unread head, and what stops that row from transiently
    // outranking a custom title sitting in the skipped bytes.
    this.#customTitleCeilingKnown = false;
    // The obligation belongs to the file this `Stop` sized it from. A newer barrier on
    // another file re-incurs it rather than inheriting the old file's offset.
    const owed = this.#titleCeilingIdentity;
    if (barrierSize > this.#titleCeilingThrough
      || (owed !== null
        && (owed.dev !== barrierIdentity.dev || owed.ino !== barrierIdentity.ino))) {
      this.#titleCeilingThrough = barrierSize;
      this.#titleCeilingIdentity = { dev: barrierIdentity.dev, ino: barrierIdentity.ino };
    }
  }

  /** Forget both titles. Coverage, offsets, and any barrier debt stand. */
  forgetTitles(): void {
    this.#customTitle = null;
    this.#aiTitle = null;
  }

  /** End everything claimed about the file that was read. The titles stand. */
  retireCoverage(): void {
    this.#customTitleCeilingKnown = false;
    this.#titleCeilingThrough = 0;
    this.#titleCeilingIdentity = null;
    this.#titleProvenThrough = 0;
    this.#titlePendingSpans = [];
    // The byte-offset ledger is a fact about THIS file's coverage too. Retiring the
    // title values while keeping their offsets would let stale positions reject the
    // very next read of the same conversation — and a transcript rewritten during
    // the gap can legitimately carry its current title at a SMALLER offset.
    this.#titleSource = null;
  }

  /**
   * Whether the outstanding `Stop` obligation was incurred by this exact file. Only
   * that file's coverage can settle it, and only its own boundaries may cancel it.
   */
  #ceilingOwedByName(dev: bigint, ino: bigint): boolean {
    const owed = this.#titleCeilingIdentity;
    return this.#titleCeilingThrough !== 0
      && owed !== null && owed.dev === dev && owed.ino === ino;
  }
}
