import type { ChangedFile } from "../../capture";
import type { ExecutorSelection, ReviewGateConfig } from "../../config";
import type { ExecutorAdapter, ExecutorLiveControl, ExecutorSession, ExecutorTurn, SubtaskProgressUpdate } from "../types";
import type { ExecutorPoolAssignment } from "../executor-pool";
import type { ExecutionIncident, OperationDiagnostics } from "../operation-record";
import type { WaveWorkerTask } from "../wave-worker";
import type { ReviewRunOutput } from "../../review";
import type { SubtaskReviewReport } from "../../review-report";
import type { InPlaceBasis } from "./basis";
import type { ExecutorLaunchOptions } from "../adapters/factory";

export interface InPlaceRunInput {
  taskId: string;
  task: WaveWorkerTask;
  /** Launch-selected workspace root the worker runs and writes in. */
  workspaceRoot: string;
  /** Durable artifact directory for this task; must be OUTSIDE the workspace. */
  artifactDir: string;
  config: ReviewGateConfig;
  scopedModels?: string[];
  signal?: AbortSignal;
  onUpdate?: (update: SubtaskProgressUpdate) => void;
  onLiveControl?: (control: ExecutorLiveControl | undefined) => void;
  /** Atomically claim steering that could not reach the completed live turn. */
  takeDeferredSteering?: () => Promise<Array<{ instruction: string; instructionId: string }>>;
  /** Capacity lease selected by the group scheduler. */
  executorAssignment?: ExecutorPoolAssignment;
  /** Acquire the next eligible configured executor after retry recovery is exhausted. */
  acquireFailover?: (current: ExecutorPoolAssignment) => Promise<ExecutorPoolAssignment | undefined>;
  /** Prominent origin-scoped evidence warning, delivered independent of noisy telemetry. */
  onEvidenceWarning?: (message: string) => void | Promise<void>;
  /** Optional adapter factory for embedding/tests; normal dispatch uses the configured factory. */
  adapterFactory?: (config: ReviewGateConfig, selection: ExecutorSelection, launch?: ExecutorLaunchOptions) => ExecutorAdapter;
  /**
   * #682: trusted host-admitted Pi executable for canonical Pi executor turns
   * and Pi model subtask reviewers. Runtime only: never persisted. Absent
   * keeps the default `pi` resolution; external executors/reviewers ignore it.
   */
  admittedPiCommand?: string;
}

export interface InPlaceWorkerResult {
  status: "completed" | "executor_error" | "timeout" | "cancelled";
  taskId: string;
  title: string;
  summary: string;
  session?: ExecutorSession;
  turn?: ExecutorTurn;
  adapter: string;
  model?: string;
  usage?: ExecutorTurn["usage"];
  error?: string;
  operationRecord: string;
  incidents: ExecutionIncident[];
  attempts: number;
  lastExecutorTurn?: number;
  effectiveAssignment?: ExecutorPoolAssignment;
  /** A failover route was attempted but had no successor lease; do not retry on the released assignment. */
  failoverExhausted?: boolean;
  /** True only when every executor adapter that ran this turn declared a structured tool-event stream. */
  structuredToolEvents?: boolean;
  /** Qualifying observations before ledger bounds; within a same-pass response,
   * narrowed to fresh captured edits or observed outside-root candidates. */
  qualifyingObservations?: number;
  /** Every tool observation this turn reported, read-only or not, before ledger bounds (#759). */
  toolObservations?: number;
  /** Observations the shared classification treats as reviewable (not known read-only), before ledger bounds (#759). */
  reviewableToolObservations?: number;
}

// ── lifecycle types ──────────────────────────────────────────────────────────

/** Status of a complete in-place worker lifecycle (#220). No landing states exist. */
export type InPlaceLifecycleStatus =
  | "reviewed"
  | "unreviewed"
  | "no_changes"
  | "review_error"
  | "correction_cap"
  | "executor_error"
  | "timeout"
  | "cancelled"
  | "reviewer_blocked";

/** One in-place review cycle; the recorded workspace delta is the reviewed identity. */
export interface InPlaceReviewCycle {
  cycle: number;
  /** External-path evidence revision reviewed in this cycle; not a content identity. */
  externalObservationRevision?: number;
  /** Structured mutation-path observation revision reviewed in this cycle; distinct from workspace delta identity. */
  toolObservationRevision?: number;
  verdict: import("../../schema").ReviewResult["verdict"];
  reviewOutput: ReviewRunOutput;
  /** Workspace delta that was under review in this cycle. */
  changedSinceLaunch: ChangedFile[];
  /**
   * Content-anchored identity of the delta under review (#220 pass-1):
   * per-path launch/current content identities, not path names. A pass is
   * bound to THIS identity; any later content change re-enters review.
   */
  identity: string;
}

export interface InPlaceLifecycleResult {
  status: InPlaceLifecycleStatus;
  taskId: string;
  title: string;
  summary: string;
  adapter: string;
  model?: string;
  usage?: ExecutorTurn["usage"];
  error?: string;
  /** The workspace the worker ran and wrote in. */
  workspaceRoot: string;
  /** Launch-time attribution basis, retained for inspection and continuation flows. */
  baseline: InPlaceBasis;
  evidenceMethod?: import("../../review-evidence").ReviewEvidenceMethod;
  evidenceCoverageNotice?: string;
  /**
   * #803: set when a live review-evidence-only capture/comparison failed with
   * the task's captured snapshot-failure fallback Off (or the launch basis is
   * the review-disabled no-snapshot basis). No reviewer ran for the affected
   * work, no snapshot covers it, and no verdict accepts it.
   */
  reviewEvidenceUnavailable?: import("./evidence-failure").InPlaceReviewEvidenceUnavailable;
  /** Final recorded delta at lifecycle settlement. */
  changedSinceLaunch: Array<{ status: ChangedFile["status"]; path: string }>;
  /** Absolute tool-observed external path candidates, separate from the selected-root delta. */
  observedExternalPaths?: string[];
  /** Adapter/stream limitations; absence of an event is not evidence of no external action. */
  toolObservabilityNotes?: string[];
  toolObservationsTruncated?: boolean;
  reviewEvidenceNotes?: string[];
  reviewEvidenceNotesTruncated?: boolean;
  /**
   * Set when the stop-time attribution could not be inspected against the
   * launch baseline: the workspace delta is then UNKNOWN, never zero, and
   * durable summaries/notices disclose the failure instead of claiming no
   * changes.
   */
  attributionError?: string;
  /** The stop-time inspection's killed Git child never confirmed that it
   * stopped, so an interruption must not be acknowledged as settled (#1202). */
  cleanupUnconfirmed?: true;
  reviewCycles: InPlaceReviewCycle[];
  /**
   * Set when an automatic review was not armed for the final executor turns
   * (no new qualifying structured tool activity, or the run-as-binary final
   * pass response). Names what was NOT reviewed; never a verdict.
   */
  automaticReviewNotArmed?: string;
  /**
   * Set only when a pass reviewed in this run settles after a final
   * pass-response turn with complete tool evidence that made no tool calls,
   * or only calls without a positive write observation (#759, #754): reads
   * and unclassified calls, never claimed to be read-only. Under the snapshot method the
   * recorded delta also shows no change after the pass; under the configured
   * Tools only method no delta exists and the wording says it does not
   * certify the workspace. Wording only; never changes status selection.
   */
  passResponseActivity?: "no_tool_calls" | "no_write_tool_calls";
  reviewReport?: SubtaskReviewReport;
  artifactDir: string;
  operationRecord: string;
  incidents?: ExecutionIncident[];
  attempts?: number;
  diagnostics?: OperationDiagnostics;
  lastExecutorTurn?: number;
  session?: ExecutorSession;
}

export interface InPlaceLifecycleInput extends InPlaceRunInput {
  /** Maximum correction cycles before settling. Defaults to config.maxCorrectionCycles. */
  maxCorrectionCycles?: number;
  /**
   * Pre-existing executor result: PRIOR-TURN CONTEXT ONLY (#220 pass-1). It
   * never satisfies a newly admitted continuation by itself — the requested
   * continuation is always dispatched; a non-completed prior result is
   * retained turn/session context, not this run's outcome.
   */
  initialResult?: InPlaceWorkerResult;
  /**
   * The verified launch-time attribution basis. A continuation must supply
   * the restored original basis; an omitted value means the lifecycle captures
   * and persists one (fresh dispatch or direct lifecycle use).
   */
  baseline?: InPlaceBasis;
  /**
   * Authoritative continuation instructions for this dispatch (an admitted
   * in-place continuation, or a restored auto-resume). With a prior durable
   * result they resume the retained executor session before review; without
   * one they are folded into the initial dispatch prompt.
   */
  continuation?: { instructions: string };
}
