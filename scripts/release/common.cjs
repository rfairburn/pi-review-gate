"use strict";

// Shared constants and helpers for the bounded numbered prerelease builder.
//
// Identity is pinned to exactly one repository, one immutable baseline commit,
// and one release convention (tag `b<N>`, package `0.1.0-dev.<N>`) where `N` is
// the pure first-parent distance from the baseline to the released commit.

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");

const REPOSITORY = "rfairburn/pi-review-gate";
const BASELINE_SHA = "f7c174f1c12c81447bce2ab1aa39fb5faf4331ec";
// Policy-adoption anchor for per-build changelog attribution and release
// notes: the main commit at the moment per-build attribution was adopted
// (b4, `0.1.0-dev.4`, the last build published in the legacy body format). The
// boundary is this immutable source SHA — not a scan of section presence, so
// the very first adopted build cannot be reclassified as legacy by omitting
// its own notes, and not mutable "latest release" state. Every strict
// first-parent descendant of this commit published by a producer carrying this
// policy requires exact per-build notes; this commit and its ancestors keep
// read-only legacy verification (a producer always runs from the pushed
// commit's own source, so earlier builds verify with their own code).
const POLICY_ADOPTION_ANCHOR = "bba091c2058fa05eab44e76a59b1b16845c2671c";
const BASE_VERSION = "0.1.0";
const TAG_PREFIX = "b";
const MAIN_REF = "refs/heads/main";
const HEX40 = /^[0-9a-f]{40}$/;
const API_VERSION = "2022-11-28";
// Shared bounded release-inventory contract: every caller that must reason
// about the FULL release listing (preflight number allocation, the
// publisher's draft-aware find-by-tag fallback, and its orphaned owned-draft
// check) walks the same finite bound of at most RELEASE_INVENTORY_MAX_PAGES
// pages of RELEASE_INVENTORY_PER_PAGE records. A listing still full at that
// cap is treated as possibly truncated and fails closed; no caller ever
// selects a leading pagination subset as if it were the whole inventory.
const RELEASE_INVENTORY_PER_PAGE = 100;
const RELEASE_INVENTORY_MAX_PAGES = 20;
const RELEASE_INVENTORY_BOUNDS = Object.freeze({ perPage: RELEASE_INVENTORY_PER_PAGE, maxPages: RELEASE_INVENTORY_MAX_PAGES });

// Fail-closed error type: every eligibility, integrity, or identity violation
// is reported through this class so callers can distinguish rejection from bugs.
class ReleaseError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReleaseError";
  }
}

// The reusable workflow is only ever published from the original push event on
// the scoped repository's main branch. Reusable workflow_call runs inherit the
// caller's original event context (GitHub docs: `github.event`, `github.sha`,
// and the derived env vars come from the triggering event), so re-validating
// the env here independently enforces push/main/repo and pins the target SHA.
//
// A second, separately scoped mode exists for the exact release-branch path:
// a `schedule` or `workflow_dispatch` run on main whose controller folded the
// release fragments into one commit on a dedicated `release/b<N>-<run>-<attempt>`
// branch. That mode is selected only by a complete RELEASE_BRANCH_PLAN (see
// parseReleaseBranchPlan) and returns a context with `mode: "branch"` that
// distinguishes the event base (`github.sha`, the tested main commit) from the
// release target (the fold commit). The legacy push context is returned
// byte-for-byte unchanged and never accepts a plan.
function assertReleaseEventContext(env) {
  const rawPlan = env.RELEASE_BRANCH_PLAN;
  const hasPlan = rawPlan !== undefined && rawPlan !== "";
  // Only a present plan selects the branch path; a plan-less schedule or
  // dispatch run is rejected by the unchanged push-only checks below.
  if (hasPlan) return assertReleaseBranchContext(env, rawPlan);
  const problems = [];
  if (env.GITHUB_EVENT_NAME !== "push") {
    problems.push(`GITHUB_EVENT_NAME must be "push", got ${JSON.stringify(env.GITHUB_EVENT_NAME ?? null)}`);
  }
  if (env.GITHUB_REF !== MAIN_REF) {
    problems.push(`GITHUB_REF must be "${MAIN_REF}", got ${JSON.stringify(env.GITHUB_REF ?? null)}`);
  }
  if (env.GITHUB_REF_TYPE !== "branch") {
    problems.push(`GITHUB_REF_TYPE must be "branch", got ${JSON.stringify(env.GITHUB_REF_TYPE ?? null)}`);
  }
  if (env.GITHUB_REPOSITORY !== REPOSITORY) {
    problems.push(`GITHUB_REPOSITORY must be "${REPOSITORY}", got ${JSON.stringify(env.GITHUB_REPOSITORY ?? null)}`);
  }
  if (!HEX40.test(env.GITHUB_SHA ?? "")) {
    problems.push(`GITHUB_SHA must be a 40-hex commit SHA, got ${JSON.stringify(env.GITHUB_SHA ?? null)}`);
  }
  if (problems.length > 0) {
    throw new ReleaseError(`release event context rejected: ${problems.join("; ")}`);
  }
  return { target: env.GITHUB_SHA, repository: REPOSITORY, ref: MAIN_REF };
}

// ---------------------------------------------------------------------------
// Exact release-branch plan
//
// The release coordinator emits one complete plan per workflow run attempt.
// Every field is required, no other field is accepted, and every value is
// re-validated against the live run environment here: the plan base must be
// the event SHA, the run identity must be this run attempt, and the branch name
// is a pure function of N and that run identity. Diagnostics name the
// offending fields only; plan values and the raw plan text are never echoed.
// The release number N is the number the controller folded into the exact
// changelog; it is NOT a first-parent distance and is never reported as one.
// ---------------------------------------------------------------------------
const RELEASE_BRANCH_PLAN_SCHEMA = "pi-review-gate-release-branch-plan/1";
const RELEASE_BRANCH_EVENTS = Object.freeze(["schedule", "workflow_dispatch"]);
// The only workflow allowed to run the exact release-branch path: the release
// controller workflow file on main of the scoped repository.
const RELEASE_BRANCH_WORKFLOW_REF = `${REPOSITORY}/.github/workflows/release.yml@${MAIN_REF}`;
const RELEASE_BRANCH_PLAN_KEYS = Object.freeze([
  "schema", "base", "target", "n", "branch", "runId", "attempt", "notesSha256", "mainCiRunId", "mainCiAttempt",
]);
const MAX_RELEASE_BRANCH_PLAN_BYTES = 4096;
// Same upper bound as the Android versionCode range the six-asset contract uses.
const MAX_RELEASE_NUMBER = 2100000000;
const HEX64 = /^[0-9a-f]{64}$/;
const POSITIVE_DECIMAL = /^[1-9][0-9]{0,15}$/;

// A run/attempt identifier as a canonical positive decimal string. Accepts a
// positive safe integer or its exact canonical decimal string; anything else
// (leading zeros, signs, whitespace, fractions, overflow) is rejected.
function canonicalPositiveId(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value === "string" && POSITIVE_DECIMAL.test(value) && Number.isSafeInteger(Number(value))) {
    return value;
  }
  return null;
}

function releaseBranchName(n, runId, attempt) {
  return `release/b${n}-${runId}-${attempt}`;
}

function parseReleaseBranchPlan(text) {
  if (typeof text !== "string" || text.length === 0) {
    throw new ReleaseError("RELEASE_BRANCH_PLAN is missing or not a string");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_RELEASE_BRANCH_PLAN_BYTES) {
    throw new ReleaseError(`RELEASE_BRANCH_PLAN exceeds ${MAX_RELEASE_BRANCH_PLAN_BYTES} bytes`);
  }
  let plan;
  try {
    plan = JSON.parse(text);
  } catch {
    throw new ReleaseError("RELEASE_BRANCH_PLAN is not valid JSON");
  }
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    throw new ReleaseError("RELEASE_BRANCH_PLAN must be a JSON object");
  }
  const problems = [];
  const keys = Object.keys(plan);
  const unknown = keys.filter((key) => !RELEASE_BRANCH_PLAN_KEYS.includes(key));
  const missing = RELEASE_BRANCH_PLAN_KEYS.filter((key) => !Object.hasOwn(plan, key));
  if (unknown.length > 0) problems.push(`unknown field(s) ${unknown.length > 8 ? `(${unknown.length})` : unknown.map((key) => JSON.stringify(key.slice(0, 40))).join(", ")}`);
  if (missing.length > 0) problems.push(`missing field(s) ${missing.join(", ")}`);
  if (plan.schema !== RELEASE_BRANCH_PLAN_SCHEMA) problems.push(`schema must be "${RELEASE_BRANCH_PLAN_SCHEMA}"`);
  if (!isHexSha(plan.base)) problems.push("base must be a 40-hex commit SHA");
  if (!isHexSha(plan.target)) problems.push("target must be a 40-hex commit SHA");
  if (isHexSha(plan.base) && plan.base === plan.target) problems.push("target must differ from base (the fold is its own commit)");
  const nId = canonicalPositiveId(plan.n);
  const n = nId === null ? null : Number(nId);
  if (n === null || n > MAX_RELEASE_NUMBER) problems.push(`n must be an integer in 1..${MAX_RELEASE_NUMBER}`);
  const runId = canonicalPositiveId(plan.runId);
  const attempt = canonicalPositiveId(plan.attempt);
  const mainCiRunId = canonicalPositiveId(plan.mainCiRunId);
  const mainCiAttempt = canonicalPositiveId(plan.mainCiAttempt);
  if (runId === null) problems.push("runId must be a positive integer");
  if (attempt === null) problems.push("attempt must be a positive integer");
  if (mainCiRunId === null) problems.push("mainCiRunId must be a positive integer");
  if (mainCiAttempt === null) problems.push("mainCiAttempt must be a positive integer");
  if (typeof plan.notesSha256 !== "string" || !HEX64.test(plan.notesSha256)) problems.push("notesSha256 must be a 64-hex SHA-256 digest");
  if (n !== null && n <= MAX_RELEASE_NUMBER && runId !== null && attempt !== null) {
    if (plan.branch !== releaseBranchName(n, runId, attempt)) problems.push("branch must be exactly release/b<n>-<runId>-<attempt>");
  } else if (typeof plan.branch !== "string") {
    problems.push("branch must be a string");
  }
  if (problems.length > 0) {
    throw new ReleaseError(`RELEASE_BRANCH_PLAN rejected: ${problems.join("; ")}`);
  }
  return Object.freeze({
    schema: RELEASE_BRANCH_PLAN_SCHEMA,
    base: plan.base,
    target: plan.target,
    n,
    branch: plan.branch,
    runId,
    attempt,
    notesSha256: plan.notesSha256,
    mainCiRunId,
    mainCiAttempt,
  });
}

function assertReleaseBranchContext(env, planText) {
  const problems = [];
  if (!RELEASE_BRANCH_EVENTS.includes(env.GITHUB_EVENT_NAME)) {
    problems.push(`a release branch plan is only accepted for ${RELEASE_BRANCH_EVENTS.map((name) => `"${name}"`).join(" or ")} events, got ${JSON.stringify(env.GITHUB_EVENT_NAME ?? null)}`);
  }
  if (env.GITHUB_REF !== MAIN_REF) {
    problems.push(`GITHUB_REF must be "${MAIN_REF}", got ${JSON.stringify(env.GITHUB_REF ?? null)}`);
  }
  if (env.GITHUB_REF_TYPE !== "branch") {
    problems.push(`GITHUB_REF_TYPE must be "branch", got ${JSON.stringify(env.GITHUB_REF_TYPE ?? null)}`);
  }
  if (env.GITHUB_REPOSITORY !== REPOSITORY) {
    problems.push(`GITHUB_REPOSITORY must be "${REPOSITORY}", got ${JSON.stringify(env.GITHUB_REPOSITORY ?? null)}`);
  }
  if (!HEX40.test(env.GITHUB_SHA ?? "")) {
    problems.push(`GITHUB_SHA must be a 40-hex commit SHA, got ${JSON.stringify(env.GITHUB_SHA ?? null)}`);
  }
  if (env.GITHUB_WORKFLOW_REF !== RELEASE_BRANCH_WORKFLOW_REF) {
    problems.push(`GITHUB_WORKFLOW_REF must be "${RELEASE_BRANCH_WORKFLOW_REF}"`);
  }
  const runId = typeof env.GITHUB_RUN_ID === "string" ? canonicalPositiveId(env.GITHUB_RUN_ID) : null;
  const attempt = typeof env.GITHUB_RUN_ATTEMPT === "string" ? canonicalPositiveId(env.GITHUB_RUN_ATTEMPT) : null;
  if (runId === null) problems.push("GITHUB_RUN_ID must be a positive integer");
  if (attempt === null) problems.push("GITHUB_RUN_ATTEMPT must be a positive integer");
  let plan = null;
  if (planText === undefined) {
    problems.push("RELEASE_BRANCH_PLAN is required for the exact release-branch path");
  } else {
    try {
      plan = parseReleaseBranchPlan(planText);
    } catch (error) {
      problems.push(error instanceof ReleaseError ? error.message : "RELEASE_BRANCH_PLAN rejected");
    }
  }
  if (plan) {
    if (HEX40.test(env.GITHUB_SHA ?? "") && plan.base !== env.GITHUB_SHA) problems.push("plan base must equal GITHUB_SHA");
    if (runId !== null && plan.runId !== runId) problems.push("plan runId must equal GITHUB_RUN_ID");
    if (attempt !== null && plan.attempt !== attempt) problems.push("plan attempt must equal GITHUB_RUN_ATTEMPT");
  }
  if (problems.length > 0) {
    throw new ReleaseError(`release branch context rejected: ${problems.join("; ")}`);
  }
  return Object.freeze({
    mode: "branch",
    event: env.GITHUB_EVENT_NAME,
    repository: REPOSITORY,
    ref: MAIN_REF,
    workflowRef: RELEASE_BRANCH_WORKFLOW_REF,
    base: plan.base,
    target: plan.target,
    n: plan.n,
    branch: plan.branch,
    runId: plan.runId,
    attempt: plan.attempt,
    notesSha256: plan.notesSha256,
    mainCiRunId: plan.mainCiRunId,
    mainCiAttempt: plan.mainCiAttempt,
  });
}

function isReleaseBranchContext(context) {
  return Boolean(context && context.mode === "branch");
}

function sha256Buffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function isHexSha(value) {
  return typeof value === "string" && HEX40.test(value);
}

// All git access goes through argv arrays with execFileSync: no shell, no
// interpolation of untrusted values into a command string.
function git(args, options = {}) {
  return execFileSync("git", ["-C", options.repoRoot, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

// Exact object bytes (no trimming) for digest-bound reads such as a blob at a
// pinned commit. Same argv-only invocation as git().
function gitBuffer(args, options = {}) {
  return execFileSync("git", ["-C", options.repoRoot, ...args], {
    maxBuffer: 64 * 1024 * 1024,
  });
}

function describeApiError(response, bodyText) {
  return `status ${response.status}${bodyText ? ` body ${JSON.stringify(bodyText.slice(0, 400))}` : ""}`;
}

// ---------------------------------------------------------------------------
// Transport attribution for the release API client
//
// A publication that died at the network reported only
// `release failed closed: fetch failed`: Node reports every failed fetch with
// that one message and the publisher CLI printed the rejection's message, so
// which API call died, whether it died sending the request or reading the
// response body, and the underlying code were all discarded. These helpers
// attribute a rejection at the two fetch boundaries of this client so the CLI
// can add one bounded diagnostics line.
//
// Invariants:
//  - The original rejection is always rethrown unchanged: same object identity,
//    prototype, message, and stack. Attribution is stored only in this module
//    (the WeakMap below for object rejections, or the single primitive slot) and
//    never on the error, so frozen and non-extensible errors are attributed
//    without being modified, and a failure inside attribution can never replace
//    the original failure.
//  - A rejection that is not an object — a bare secret-bearing string, for
//    example — is attributed too, so the CLI can never echo it: it gets the same
//    closed operation and boundary labels with the static `unclassified`
//    transport.
//  - The line is built only from static literals: a closed operation label, a
//    closed boundary label, and error `name`/`code` values matching the closed
//    allowlists below exactly. Messages, stacks, URLs, query values, headers,
//    bodies, hostnames, addresses, paths, environment, argv, and raw objects
//    are never echoed; anything unmatched becomes the static `unclassified`.
//  - Every property read is guarded and traversal is bounded (visited set, node
//    cap, aggregate-child cap, label cap), so circular, throwing, or proxied
//    error trees terminate with a short line.
//  - Reporting-only: no retry, timeout, gate, or publication-policy behavior
//    lives here.
const RELEASE_TRANSPORT_OPERATIONS = Object.freeze({
  getCommitPullRequests: "get-commit-pull-requests",
  getPullRequest: "get-pull-request",
  getTag: "get-tag",
  createTagRef: "create-tag-ref",
  getReleaseByTag: "get-release-by-tag",
  listReleases: "list-releases",
  createRelease: "create-release-draft",
  getRelease: "get-release",
  updateRelease: "update-release",
  // The draft identity write and the final publication write are the same API
  // method, so their call sites label them apart: that distinction is the
  // attribution this client could not previously make at all.
  updateDraftIdentity: "update-draft-identity",
  publishRelease: "publish-release",
  uploadAsset: "upload-asset",
  downloadAsset: "download-asset",
  deleteAsset: "delete-asset",
  // Read-only lookups of the exact release-branch path.
  getBranchRef: "get-branch-ref",
  getWorkflowRunAttempt: "get-workflow-run-attempt",
  listWorkflowRunAttemptJobs: "list-workflow-run-attempt-jobs",
  // Post-publication changelog backport pull request.
  listBranchPullRequests: "list-branch-pull-requests",
  createPullRequest: "create-pull-request",
});
const RELEASE_TRANSPORT_BOUNDARIES = Object.freeze({
  request: "request",
  responseBody: "response-body",
});
const TRANSPORT_UNCLASSIFIED = "unclassified";
const TRANSPORT_DIAGNOSTICS_PREFIX = "release diagnostics: ";
// Closed allowlists of the underlying failure identities. Only these exact
// literals can ever be emitted; every other name or code contributes nothing
// and a chain with no match reports the static `unclassified`.
const TRANSPORT_ERROR_NAMES = Object.freeze([
  "TypeError", "SocketError", "ConnectTimeoutError", "HeadersTimeoutError",
  "BodyTimeoutError", "AbortError", "TimeoutError", "AggregateError",
]);
const TRANSPORT_ERROR_CODES = Object.freeze([
  // Socket and DNS level failures.
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN",
  "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "ENETRESET", "EADDRNOTAVAIL",
  // Process resource exhaustion while opening a socket.
  "EMFILE", "ENFILE",
  // Undici (Node fetch) own error codes.
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET", "UND_ERR_DESTROYED", "UND_ERR_ABORTED",
  // TLS trust and handshake failures.
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT", "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID", "CERT_UNTRUSTED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_SSL_PROTOCOL_ERROR", "WRONG_VERSION_NUMBER",
]);
// Hard bounds on the traversal of an attacker-shaped cause tree.
const MAX_TRANSPORT_NODES = 8;
const MAX_TRANSPORT_AGGREGATE_CHILDREN = 3;
const MAX_TRANSPORT_LABELS = 3;
// The single canonical metadata store: keyed by the rejected value itself, so
// nothing is ever written onto a caller's error and no second copy exists.
// Object/function rejections use the WeakMap; a primitive rejection value cannot
// key one, so it uses the one-slot `primitiveTransportAttribution` below. Each
// rejection lives in exactly one of the two, never both.
const transportAttributions = new WeakMap();
let primitiveTransportAttribution;
const TRANSPORT_OPERATION_LABELS = new Set(Object.values(RELEASE_TRANSPORT_OPERATIONS));
const TRANSPORT_BOUNDARY_LABELS = new Set(Object.values(RELEASE_TRANSPORT_BOUNDARIES));

// Reads one property defensively: a hostile getter or a revoked Proxy yields no
// value instead of throwing out of the classifier.
function readTransportField(target, key) {
  try {
    return target[key];
  } catch {
    return undefined;
  }
}

function transportLabelOf(node) {
  const code = readTransportField(node, "code");
  if (typeof code === "string" && TRANSPORT_ERROR_CODES.includes(code)) return code;
  const name = readTransportField(node, "name");
  if (typeof name === "string" && TRANSPORT_ERROR_NAMES.includes(name)) return name;
  return undefined;
}

// Next nodes to walk: the `cause` of every node, plus bounded members of
// `errors` for an AggregateError. Index reads are individually guarded because
// a hostile array can throw on `length`, on an index, or on both.
function transportChildrenOf(node) {
  const children = [];
  if (readTransportField(node, "name") === "AggregateError") {
    const errors = readTransportField(node, "errors");
    let isArray = false;
    try {
      isArray = Array.isArray(errors);
    } catch {
      isArray = false;
    }
    if (isArray) {
      for (let index = 0; index < MAX_TRANSPORT_AGGREGATE_CHILDREN; index += 1) {
        const child = readTransportField(errors, index);
        if (child === undefined) break;
        children.push(child);
      }
    }
  }
  const cause = readTransportField(node, "cause");
  if (cause !== undefined) children.push(cause);
  return children;
}

function transportChain(error) {
  const labels = [];
  const visited = new Set();
  const pending = [error];
  while (pending.length > 0 && labels.length < MAX_TRANSPORT_LABELS && visited.size < MAX_TRANSPORT_NODES) {
    const node = pending.shift();
    if (!node || (typeof node !== "object" && typeof node !== "function")) continue;
    if (visited.has(node)) continue;
    visited.add(node);
    const label = transportLabelOf(node);
    if (label && !labels.includes(label)) labels.push(label);
    for (const child of transportChildrenOf(node)) pending.push(child);
  }
  return labels;
}

// Records which operation and boundary a rejection came from. Called only from
// the catch of a fetch boundary; the caller always rethrows the original value.
// An object or function rejection is keyed by identity in the WeakMap. A
// primitive rejection (a thrown string, number, bigint, symbol, null, boolean,
// or undefined) has no identity a WeakMap can key and can never be annotated, so
// the single most recent primitive transport rejection is kept in one bounded
// invocation-scoped slot. Every rejection is recorded in exactly one place: the
// slot never duplicates a WeakMap entry, and only the slot's own value ever
// matches it. The stored value is never emitted — it is compared by Object.is.
function attributeTransport(operation, boundary, error) {
  const attribution = Object.freeze({
    operation: TRANSPORT_OPERATION_LABELS.has(operation) ? operation : TRANSPORT_UNCLASSIFIED,
    boundary: TRANSPORT_BOUNDARY_LABELS.has(boundary) ? boundary : TRANSPORT_UNCLASSIFIED,
  });
  if (error && (typeof error === "object" || typeof error === "function")) {
    transportAttributions.set(error, attribution);
    return;
  }
  primitiveTransportAttribution = Object.freeze({ value: error, ...attribution });
}

// Runs one fetch boundary, attributing a rejection before rethrowing it whole.
async function observeTransport(operation, boundary, run) {
  try {
    return await run();
  } catch (error) {
    try {
      attributeTransport(operation, boundary, error);
    } catch {
      // Attribution is best effort and must never replace the real failure.
    }
    throw error;
  }
}

// The one diagnostics line for an attributed failure, or null when this error
// never crossed a fetch boundary. Every field is a closed literal; the line is
// short, single-line, and carries no `::` workflow-command prefix.
function describeReleaseTransport(error) {
  let attribution;
  try {
    if (error && (typeof error === "object" || typeof error === "function")) {
      attribution = transportAttributions.get(error);
    } else if (primitiveTransportAttribution && Object.is(primitiveTransportAttribution.value, error)) {
      attribution = primitiveTransportAttribution;
    }
  } catch {
    return null;
  }
  if (!attribution) return null;
  let transport = TRANSPORT_UNCLASSIFIED;
  try {
    const labels = transportChain(error);
    if (labels.length > 0) transport = labels.join("<");
  } catch {
    transport = TRANSPORT_UNCLASSIFIED;
  }
  return `${TRANSPORT_DIAGNOSTICS_PREFIX}op=${attribution.operation} boundary=${attribution.boundary} transport=${transport}`;
}

// Minimal GitHub REST client. `fetchImpl` is injectable for deterministic
// local tests; in CI it is the global fetch. Tokens are only ever sent as
// request headers and are never logged.
//
// Request payload handling and response decoding are kept strictly separate:
// a body is attached only to POST/PATCH/PUT calls that carry an explicit
// payload, and GET requests never set `init.body` at all (Node's native fetch
// rejects a GET with any body). Binary responses (asset download) are read via
// arrayBuffer; JSON responses via text.
// `exactTagRefs` (release-branch path only; legacy behavior is unchanged):
// a successful tag read must name exactly the requested ref as a lightweight
// commit ref, and a successful create must return the requested ref at the
// requested SHA. Anything else is not proof of the exact `b<N>` tag.
function createApi({ fetchImpl, token, repository, exactTagRefs = false }) {
  if (!token) throw new ReleaseError("GITHUB_TOKEN is required for release API calls");
  if (!/^[^\r\n]+$/.test(token)) throw new ReleaseError("GITHUB_TOKEN contains control characters");
  const root = `https://api.github.com/repos/${repository}`;
  function authHeaders(extra) {
    return {
      "X-GitHub-Api-Version": API_VERSION,
      Authorization: `Bearer ${token}`,
      "User-Agent": "pi-review-gate-release",
      ...extra,
    };
  }

  // JSON request/response for the repository REST endpoints. `body` is only
  // ever provided for POST/PATCH calls; GET/DELETE carry no body. `operation` is
  // always a source literal from RELEASE_TRANSPORT_OPERATIONS.
  async function jsonRequest(operation, method, path, body) {
    const url = `${root}${path}`;
    const headers = authHeaders({ Accept: "application/vnd.github+json" });
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const init = { method, headers };
    if (payload !== undefined) init.body = payload;
    const response = await observeTransport(operation, RELEASE_TRANSPORT_BOUNDARIES.request, () => fetchImpl(url, init));
    const text = await observeTransport(operation, RELEASE_TRANSPORT_BOUNDARIES.responseBody, () => response.text());
    let json;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    return { status: response.status, json, text };
  }

  // Binary request/response for asset upload and download. `payload` is a
  // Buffer carried only on POST; GETs never carry a body. The response bytes
  // are read raw (asset downloads redirect to blob storage and return the
  // file bytes; uploads return JSON, which is parsed best-effort).
  async function binaryRequest(operation, method, url, { headers, payload } = {}) {
    if ((method === "GET" || method === "HEAD") && payload !== undefined) {
      throw new ReleaseError(`binary ${method} requests must not carry a body`);
    }
    const init = { method, headers: authHeaders(headers ?? {}) };
    if (payload !== undefined) init.body = payload;
    const response = await observeTransport(operation, RELEASE_TRANSPORT_BOUNDARIES.request, () => fetchImpl(url, init));
    const bytes = Buffer.from(await observeTransport(operation, RELEASE_TRANSPORT_BOUNDARIES.responseBody, () => response.arrayBuffer()));
    const text = bytes.toString("utf8");
    let json;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    return { status: response.status, json, text, bytes };
  }

  function assertOk(result, action) {
    if (result.status < 200 || result.status >= 300) {
      throw new ReleaseError(`GitHub API ${action} failed: ${describeApiError(result, result.text)}`);
    }
    return result;
  }

  // GitHub documents the release upload_url as
  // ".../assets?name={name}&label={label}"; template-style ".../assets{?name,label}"
  // is also handled. The resulting URL carries exactly one name parameter and
  // never sends a placeholder value (the unused label param is dropped).
  function assetUploadUrl(uploadUrl, name) {
    if (uploadUrl.includes("{name}")) {
      const url = new URL(uploadUrl);
      url.searchParams.set("name", name);
      url.searchParams.delete("label");
      return url.toString();
    }
    const base = uploadUrl.split("{")[0];
    const separator = base.includes("?") ? "&" : "?";
    return `${base}${separator}name=${encodeURIComponent(name)}`;
  }

  function assertExactTagRef(record, ref) {
    if (!record || typeof record !== "object" || record.ref !== ref || record.object?.type !== "commit" || !isHexSha(record.object?.sha)) {
      throw new ReleaseError("GitHub API did not return the requested lightweight tag ref; failing closed");
    }
  }

  return {
    async getTag(ref) {
      // GET /git/ref/{ref} expects the ref WITHOUT the refs/ prefix
      // (e.g. tags/b1); the create-ref JSON body keeps the full refs/tags form.
      const bareRef = ref.startsWith("refs/") ? ref.slice("refs/".length) : ref;
      const result = await jsonRequest(RELEASE_TRANSPORT_OPERATIONS.getTag, "GET", `/git/ref/${encodeURIComponent(bareRef)}`);
      // Only an explicit 404 proves absence. Any other non-200 (403, 5xx,
      // rate limiting, an unparseable body) is ambiguous and fails closed: it
      // must never be read as "no tag" and allow creation or publication to
      // advance.
      if (result.status === 404) return null;
      if (result.status !== 200 || !result.json || typeof result.json !== "object" || Array.isArray(result.json)) {
        throw new ReleaseError(`GitHub API get tag ref failed: status ${result.status}`);
      }
      if (exactTagRefs) assertExactTagRef(result.json, `refs/${bareRef}`);
      return result.json;
    },
    async createTagRef(ref, sha) {
      const result = await jsonRequest(RELEASE_TRANSPORT_OPERATIONS.createTagRef, "POST", "/git/refs", { ref, sha });
      if (exactTagRefs && result.status === 201) {
        assertExactTagRef(result.json, ref);
        if (result.json.object.sha !== sha) throw new ReleaseError("created tag does not point at the exact target; failing closed");
      }
      return result;
    },
    // GET /releases/tags/{tag} returns only PUBLISHED releases; unpublished
    // drafts are 404 here and must be located via listReleases instead.
    async getReleaseByTag(tag) {
      const result = await jsonRequest(RELEASE_TRANSPORT_OPERATIONS.getReleaseByTag, "GET", `/releases/tags/${encodeURIComponent(tag)}`);
      if (result.status === 404) return null;
      if (result.status !== 200) {
        throw new ReleaseError(`GitHub API get release by tag failed: ${describeApiError(result, result.text)}`);
      }
      return result.json;
    },
    // Authenticated release listing, which (unlike the tag endpoint) includes
    // draft releases. Bounded pagination: at most maxPages pages of perPage
    // (defaulting to the shared release-inventory contract above).
    // A short (partial) page proves the listing is complete. Exhausting the
    // cap with a still-full final page means the listing may be truncated, so
    // it cannot certify the absence of any release (for example an orphaned
    // owned draft); the walk then fails closed with a bounded, body-free
    // error instead of returning a partial result or issuing more requests.
    async listReleases({ perPage = RELEASE_INVENTORY_PER_PAGE, maxPages = RELEASE_INVENTORY_MAX_PAGES } = {}) {
      const releases = [];
      let complete = false;
      for (let page = 1; page <= maxPages; page += 1) {
        const result = await jsonRequest(RELEASE_TRANSPORT_OPERATIONS.listReleases, "GET", `/releases?per_page=${perPage}&page=${page}`);
        if (result.status !== 200) {
          throw new ReleaseError(`GitHub API list releases failed: ${describeApiError(result, result.text)}`);
        }
        if (!Array.isArray(result.json)) {
          throw new ReleaseError("GitHub API list releases returned a malformed body");
        }
        releases.push(...result.json);
        if (result.json.length < perPage) {
          complete = true;
          break;
        }
      }
      if (!complete) {
        throw new ReleaseError(
          `GitHub API list releases reached the bounded pagination cap of ${maxPages} pages of ${perPage} with a full final page; the listing may be truncated and cannot certify the absence of a release; failing closed (request count stays bounded)`,
        );
      }
      return releases;
    },
    async createRelease(body) {
      return jsonRequest(RELEASE_TRANSPORT_OPERATIONS.createRelease, "POST", "/releases", body);
    },
    // `operation` distinguishes the two draft PATCHes (identity write versus the
    // publication write). It is only ever a RELEASE_TRANSPORT_OPERATIONS label;
    // anything else reports the static `unclassified` operation.
    async updateRelease(releaseId, body, operation) {
      return jsonRequest(operation ?? RELEASE_TRANSPORT_OPERATIONS.updateRelease, "PATCH", `/releases/${releaseId}`, body);
    },
    async getRelease(releaseId) {
      const result = await jsonRequest(RELEASE_TRANSPORT_OPERATIONS.getRelease, "GET", `/releases/${releaseId}`);
      return result.status === 200 ? result.json : null;
    },
    // List-shaped association items for a commit (simplified PR objects; they
    // do not carry the detailed `merged` boolean). Bounded pagination.
    async getCommitPullRequests(sha, { perPage = 100, maxPages = 3 } = {}) {
      const all = [];
      for (let page = 1; page <= maxPages; page += 1) {
        const result = await jsonRequest(
          RELEASE_TRANSPORT_OPERATIONS.getCommitPullRequests,
          "GET",
          `/commits/${encodeURIComponent(sha)}/pulls?per_page=${perPage}&page=${page}`,
        );
        if (result.status !== 200) {
          throw new ReleaseError(`GitHub API list commit pull requests failed: ${describeApiError(result, result.text)}`);
        }
        if (!Array.isArray(result.json)) {
          throw new ReleaseError("GitHub API commit pull request association is malformed");
        }
        all.push(...result.json);
        if (result.json.length < perPage) break;
      }
      return all;
    },
    // Detailed pull request record: carries the authoritative `merged`
    // boolean, merge_commit_sha, and base identity. 404 resolves to null.
    async getPullRequest(number) {
      const result = await jsonRequest(RELEASE_TRANSPORT_OPERATIONS.getPullRequest, "GET", `/pulls/${number}`);
      if (result.status === 404) return null;
      if (result.status !== 200) {
        throw new ReleaseError(`GitHub API fetch pull request #${number} failed: ${describeApiError(result, result.text)}`);
      }
      return result.json;
    },
    async uploadAsset(uploadUrl, name, buffer) {
      const url = assetUploadUrl(uploadUrl, name);
      const result = await binaryRequest(RELEASE_TRANSPORT_OPERATIONS.uploadAsset, "POST", url, {
        headers: { Accept: "application/vnd.github+json", "Content-Type": "application/octet-stream" },
        payload: buffer,
      });
      return assertOk(result, `upload asset ${name}`).json;
    },
    async downloadAsset(assetId) {
      // Binary GET: no body at all; the 302 to blob storage is followed by
      // fetch and the final response carries the raw asset bytes.
      const result = await binaryRequest(RELEASE_TRANSPORT_OPERATIONS.downloadAsset, "GET", `${root}/releases/assets/${assetId}`, {
        headers: { Accept: "application/octet-stream" },
      });
      return { buffer: result.bytes, status: result.status };
    },
    // Read-only exact branch ref lookup (GET /git/ref/heads/{branch}). The
    // singular endpoint matches the exact ref only; 404 resolves to null and
    // any other non-200 status fails closed.
    async getBranchRef(branch) {
      if (typeof branch !== "string" || branch === "" || branch.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
        throw new ReleaseError("branch ref lookup requires a well-formed branch name");
      }
      const encoded = branch.split("/").map(encodeURIComponent).join("/");
      const result = await jsonRequest(RELEASE_TRANSPORT_OPERATIONS.getBranchRef, "GET", `/git/ref/heads/${encoded}`);
      if (result.status === 404) return null;
      if (result.status !== 200 || !result.json || typeof result.json !== "object" || Array.isArray(result.json)) {
        throw new ReleaseError(`GitHub API get branch ref failed: status ${result.status}`);
      }
      return result.json;
    },
    // Read-only workflow run attempt record (GET /actions/runs/{id}/attempts/{n}).
    // Any status other than 200 fails closed: a cited run must be readable.
    async getWorkflowRunAttempt(runId, attempt) {
      const id = canonicalPositiveId(runId);
      const number = canonicalPositiveId(attempt);
      if (id === null || number === null) {
        throw new ReleaseError("workflow run lookup requires positive integer run id and attempt");
      }
      const result = await jsonRequest(RELEASE_TRANSPORT_OPERATIONS.getWorkflowRunAttempt, "GET", `/actions/runs/${id}/attempts/${number}`);
      if (result.status !== 200 || !result.json || typeof result.json !== "object" || Array.isArray(result.json)) {
        throw new ReleaseError(`GitHub API get workflow run attempt failed: status ${result.status}`);
      }
      return result.json;
    },
    // Read-only job list of one workflow run attempt
    // (GET /actions/runs/{id}/attempts/{n}/jobs): one bounded page. Any
    // non-200, malformed, incomplete, or possibly truncated answer fails closed.
    async listWorkflowRunAttemptJobs(runId, attempt, { perPage = 100 } = {}) {
      const id = canonicalPositiveId(runId);
      const number = canonicalPositiveId(attempt);
      if (id === null || number === null) {
        throw new ReleaseError("workflow run job lookup requires positive integer run id and attempt");
      }
      const result = await jsonRequest(RELEASE_TRANSPORT_OPERATIONS.listWorkflowRunAttemptJobs, "GET",
        `/actions/runs/${id}/attempts/${number}/jobs?per_page=${perPage}&page=1`);
      const jobs = result.json?.jobs;
      if (result.status !== 200 || !Array.isArray(jobs) || result.json.total_count !== jobs.length) {
        throw new ReleaseError(`GitHub API list workflow run attempt jobs failed: status ${result.status}`);
      }
      if (jobs.length >= perPage) {
        throw new ReleaseError("GitHub API workflow run attempt job listing may be truncated; failing closed");
      }
      return jobs;
    },
    // Every pull request (any state, any base) whose head is this
    // repository's `branch`: one bounded page; a full page may be truncated
    // and fails closed, as does any non-200 or non-array answer.
    async listBranchPullRequests(branch, { perPage = 100 } = {}) {
      const query = new URLSearchParams({ state: "all", head: `${repository.split("/")[0]}:${branch}`, per_page: String(perPage), page: "1" });
      const result = await jsonRequest(RELEASE_TRANSPORT_OPERATIONS.listBranchPullRequests, "GET", `/pulls?${query}`);
      if (result.status !== 200 || !Array.isArray(result.json)) {
        throw new ReleaseError(`GitHub API list pull requests for ${branch} failed: status ${result.status}`);
      }
      if (result.json.length >= perPage) {
        throw new ReleaseError(`GitHub API pull request listing for ${branch} may be truncated; failing closed`);
      }
      return result.json;
    },
    // POST /pulls; the raw result is returned so the caller decides how an
    // unexpected status is handled (never retried here).
    async createPullRequest(body) {
      return jsonRequest(RELEASE_TRANSPORT_OPERATIONS.createPullRequest, "POST", "/pulls", body);
    },
    async deleteAsset(assetId, name) {
      const result = await jsonRequest(RELEASE_TRANSPORT_OPERATIONS.deleteAsset, "DELETE", `/releases/assets/${assetId}`);
      if (result.status !== 204) {
        throw new ReleaseError(`GitHub API delete asset ${name} failed: ${describeApiError(result, result.text)}`);
      }
    },
  };
}

module.exports = {
  API_VERSION,
  BASELINE_SHA,
  HEX64,
  MAX_RELEASE_NUMBER,
  RELEASE_BRANCH_EVENTS,
  RELEASE_BRANCH_PLAN_KEYS,
  RELEASE_BRANCH_PLAN_SCHEMA,
  RELEASE_BRANCH_WORKFLOW_REF,
  RELEASE_INVENTORY_BOUNDS,
  RELEASE_INVENTORY_MAX_PAGES,
  RELEASE_INVENTORY_PER_PAGE,
  canonicalPositiveId,
  gitBuffer,
  isReleaseBranchContext,
  parseReleaseBranchPlan,
  releaseBranchName,
  BASE_VERSION,
  POLICY_ADOPTION_ANCHOR,
  HEX40,
  MAIN_REF,
  RELEASE_TRANSPORT_BOUNDARIES,
  RELEASE_TRANSPORT_OPERATIONS,
  ReleaseError,
  REPOSITORY,
  TAG_PREFIX,
  assertReleaseEventContext,
  createApi,
  describeReleaseTransport,
  git,
  isHexSha,
  sha256Buffer,
};
