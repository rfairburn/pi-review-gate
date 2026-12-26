/**
 * Timing evidence for prompts in one hosted Pi session.
 *
 * Pi reports a prompt through separate, uncorrelated hooks: the chat editor's
 * submit callback, `input`, `before_agent_start`, `agent_start` and
 * `message_start`. This tracker joins them into one operation so a delay can be
 * attributed to the hold behind a review, to arming the next turn, or to
 * neither. It observes only what those hooks report: keystrokes, and Pi's own
 * queue between `input` and a run start, are not visible here.
 *
 * Text is reduced to a digest on arrival, solely to join the hooks. When a hook
 * cannot be joined to exactly one submission, it is reported without a wait
 * rather than attributed to a guess.
 */
import { randomUUID } from "node:crypto";
import { applicationId, logApplicationEvent, type ApplicationEvent } from "../session-host/application-events";
import type { ReviewObservation } from "../review-observation";
import type { PendingModelDelivery } from "../state";

type Origin = "user" | "agent" | "extension" | "other";

interface Prompt {
  readonly id: string;
  readonly origin: Origin;
  readonly text: string | undefined;
  /** Pi expands skill and template commands after `input`, changing the text. */
  readonly expands: boolean;
  readonly submittedAt: number | undefined;
  /** Hooks that already reported this submission. */
  editor: boolean;
  input: boolean;
  heldAt?: number;
  held: boolean;
  /** Pi reports a released input again, as extension input. */
  echoDue: boolean;
  acceptedAt?: number;
}

/** A submission another extension consumed never starts, so this is bounded. */
const MAX_PROMPTS = 64;

export interface PromptTiming {
  /** The chat editor's own submit callback, before Pi's deferred `input`. */
  editorSubmitted(text: string): void;
  /** Pi's `input` hook. */
  submitted(text: string, origin: Origin): void;
  /** The gate took this input from Pi until its review settles. */
  held(delivery: PendingModelDelivery): void;
  /** A held input left the gate, or did not. */
  released(delivery: PendingModelDelivery, outcome: "sent" | "failed" | "cancelled"): void;
  /** `before_agent_start`: Pi accepted a prompt into a new run. */
  accepted(text: string | undefined): void;
  /** Arming refused the accepted run. Whether Pi still starts it is its own event. */
  refused(): void;
  /** `before_agent_start` for a custom message, which is not a prompt. */
  customRun(): void;
  /** `agent_start`. */
  runStarted(): void;
  /** `message_start` for a user message; one joining a live run is steering. */
  userMessage(text: string | undefined): void;
  /** Baseline capture that delays the accepted prompt's run. */
  arming(): ReviewObservation;
  /** One automatic settlement, correlated with the turn it settles. */
  beginReview(): ReviewObservation & { readonly correlationId: string };
  reviewCompleted(observation: ReviewObservation): void;
  /** A command supersedes the prior automatic review for correlation only. */
  manualReviewStarted(): void;
  reset(): void;
}

export function createPromptTiming(conversationId: () => string | undefined): PromptTiming {
  let prompts: Prompt[] = [];
  let deliveries = new WeakMap<PendingModelDelivery, Prompt>();
  let accepted: Prompt | undefined;
  /** A run's first user message is the prompt that started it, not steering. */
  let openingMessage = false;
  let turnId: string | undefined;
  let review: { id: string; completedAt?: number } | undefined;

  const identity = (): Pick<ApplicationEvent, "backend" | "conversationId"> => ({ backend: "pi", conversationId: conversationId() });
  const record = (prompt: Prompt, event: Omit<ApplicationEvent, "correlationId">): void => {
    logApplicationEvent({ ...identity(), kind: prompt.origin === "agent" ? "agent" : "input", correlationId: prompt.id, ...event });
  };
  const since = (start: number | undefined): number | undefined => start === undefined ? undefined : performance.now() - start;
  const digest = (text: string): string => applicationId(text.trim());

  const open = (text: string | undefined, origin: Origin, submittedAt?: number): Prompt => {
    const prompt: Prompt = {
      id: randomUUID(), origin, text: text === undefined ? undefined : digest(text),
      expands: text?.trimStart().startsWith("/") === true, submittedAt, editor: false, input: false, held: false, echoDue: false,
    };
    prompts.push(prompt);
    if (prompts.length > MAX_PROMPTS) prompts.shift();
    return prompt;
  };
  const submit = (text: string, origin: Origin): Prompt => {
    const prompt = open(text, origin, performance.now());
    record(prompt, { event: "prompt.submit", outcome: "received",
      reason: origin === "user" ? "user" : origin === "extension" ? "follow-up" : "other" });
    return prompt;
  };
  const close = (prompt: Prompt): void => { prompts = prompts.filter((item) => item !== prompt); };
  /** Pi can discard a queued input (Escape, dequeue) without reporting it. At a
   * settlement no continuation remains, so an unstarted input is gone. Input the
   * gate still holds stays; so does one whose next hook Pi defers until a
   * settlement returns, unless a whole settlement has already passed since. */
  const retireDiscarded = (): void => {
    const released = review?.completedAt ?? -Infinity;
    prompts = prompts.filter((prompt) => prompt.held
      || ((prompt.echoDue || !prompt.input) && (prompt.heldAt ?? prompt.submittedAt ?? -Infinity) >= released));
  };
  /** Exact text first, then expansion; either way only an unambiguous match. */
  const join = (text: string | undefined): Prompt | undefined => {
    const live = prompts.filter((prompt) => !prompt.held && prompt.input);
    if (text !== undefined) {
      const key = digest(text);
      const exact = live.filter((prompt) => prompt.text === key);
      if (exact.length > 0) return exact.length === 1 ? exact[0] : undefined;
    }
    const possible = text === undefined ? live : live.filter((prompt) => prompt.expands);
    return possible.length === 1 ? possible[0] : undefined;
  };
  const start = (prompt: Prompt, reason: ApplicationEvent["reason"]): void => {
    close(prompt);
    turnId = prompt.id;
    record(prompt, {
      event: "prompt.start", outcome: "started", reason, previousId: review?.id,
      waitMs: since(prompt.submittedAt), durationMs: since(prompt.acceptedAt),
    });
  };
  /** Behind the previous review only when the gate held it, or it was submitted
   * before that review let go of the session. */
  const startReason = (prompt: Prompt): ApplicationEvent["reason"] => prompt.heldAt !== undefined
    || (prompt.submittedAt !== undefined && review?.completedAt !== undefined && prompt.submittedAt < review.completedAt)
    ? "previous-review" : "next-turn";

  return {
    editorSubmitted(text) {
      // Pi can run `input` inside the submit callback, before this observation.
      const key = digest(text);
      const seen = prompts.find((prompt) => !prompt.editor && prompt.origin === "user" && prompt.text === key);
      (seen ?? submit(text, "user")).editor = true;
    },
    submitted(text, origin) {
      if (!text.trim()) return;
      const key = digest(text);
      const seen = prompts.find((prompt) => prompt.text === key
        && (origin === "extension" ? prompt.echoDue : prompt.editor && !prompt.input));
      const prompt = seen ?? submit(text, origin);
      prompt.input = true;
      // The echo proves the release reached Pi, whether or not its send returned.
      if (prompt.echoDue) prompt.echoDue = prompt.held = false;
    },
    held(delivery) {
      const key = digest(delivery.message);
      const prompt = prompts.filter((item) => item.input && !item.held && item.text === key).at(-1) ?? open(delivery.message, "other");
      prompt.held = prompt.echoDue = true;
      prompt.heldAt = performance.now();
      deliveries.set(delivery, prompt);
      record(prompt, { event: "prompt.queue", outcome: "queued", reason: "previous-review", previousId: review?.id });
    },
    released(delivery, outcome) {
      // Input restored from an earlier process has no measured submission.
      const known = deliveries.get(delivery);
      const prompt = known ?? open(delivery.message, "other");
      // A refused release can be tried again, and stays the same submission.
      if (outcome !== "failed") deliveries.delete(delivery);
      if (!known) prompt.input = prompt.echoDue = true;
      record(prompt, {
        event: "prompt.queue", outcome, reason: outcome === "failed" ? "delivery-failed" : "settlement",
        waitMs: since(prompt.heldAt), previousId: review?.id, ...(outcome === "failed" ? { level: "warn" as const } : {}),
      });
      if (outcome === "cancelled") { close(prompt); return; }
      prompt.held = false;
    },
    accepted(text) {
      const prompt = join(text) ?? open(text, "other");
      prompt.acceptedAt = performance.now();
      accepted = prompt;
      record(prompt, { event: "prompt.accept", outcome: "accepted", waitMs: since(prompt.submittedAt) });
    },
    refused() {
      if (!accepted) return;
      close(accepted);
      record(accepted, { event: "prompt.start", outcome: "blocked", reason: "not-ready", level: "error",
        waitMs: since(accepted.submittedAt), durationMs: since(accepted.acceptedAt) });
    },
    customRun() { accepted = undefined; turnId = undefined; },
    runStarted() {
      const prompt = accepted;
      accepted = undefined;
      openingMessage = prompt !== undefined;
      if (prompt) start(prompt, startReason(prompt));
    },
    userMessage(text) {
      if (openingMessage) { openingMessage = false; return; }
      const prompt = text === undefined ? undefined : join(text);
      if (prompt) start(prompt, "steer");
    },
    arming: () => ({ ...identity(), correlationId: randomUUID(), parentId: accepted?.id }),
    beginReview() {
      retireDiscarded();
      const id = randomUUID();
      review = { id };
      return { ...identity(), correlationId: id, parentId: turnId };
    },
    reviewCompleted(observation) {
      if (review && review.id === observation.correlationId) review.completedAt = performance.now();
    },
    manualReviewStarted() { if (review?.completedAt !== undefined) review = undefined; },
    reset() {
      prompts = [];
      deliveries = new WeakMap();
      accepted = undefined;
      openingMessage = false;
      turnId = undefined;
      review = undefined;
    },
  };
}
