import { isRecord } from "../record-guard";

/** Clone inputs are bounded in UTF-8 bytes on every request path. */
export const CLONE_URL_MAX_BYTES = 2048;
export const CLONE_BRANCH_MAX_BYTES = 255;

/** One fresh workspace choice. A clone requires a new or empty directory. */
export type WorkspaceClone = { readonly clone: { readonly url: string; readonly branch?: string } };
export type WorkspaceCreation = boolean | WorkspaceClone;

const FAILURE_NOTICES = {
  destination: "Git clone needs a new or empty, accessible destination.",
  git: "Git clone failed. Check the destination, repository, branch or tag, and host Git access.",
  timeout: "Git clone timed out.",
  cancelled: "Clone request cancelled. Any completed checkout was kept.",
} as const;
export type CloneFailureReason = keyof typeof FAILURE_NOTICES;

export function isCloneFailureReason(value: unknown): value is CloneFailureReason {
  return typeof value === "string" && Object.hasOwn(FAILURE_NOTICES, value);
}

export function cloneFailureNotice(reason: CloneFailureReason): string {
  return FAILURE_NOTICES[reason] + " No session launched. Inspect the destination before retrying.";
}

/** Only fixed failure messages may be included in managed review evidence. */
export const SAFE_CLONE_NOTICES: ReadonlySet<string> = new Set(
  (Object.keys(FAILURE_NOTICES) as CloneFailureReason[]).map(cloneFailureNotice),
);

function field(value: unknown, bytes: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= bytes
    && !/[\s\x00-\x1f\x7f-\x9f\u200b\u2060\ud800-\udfff]/u.test(value)
    && Buffer.byteLength(value, "utf8") <= bytes;
}

/** Admit network URLs only. Match the actual spelling passed to Git, without URL normalisation. */
function repositoryUrl(value: unknown): value is string {
  if (!field(value, CLONE_URL_MAX_BYTES) || /[\\?#]/u.test(value) || /%(?:00|0a|0d)/iu.test(value)) return false;
  const scheme = /^(https|ssh):\/\/([^/]+)\/(.+)$/u.exec(value);
  if (scheme) {
    const authority = scheme[2];
    const hostPort = scheme[1] === "ssh" ? authority.replace(/^[A-Za-z0-9_][A-Za-z0-9._-]*@/u, "") : authority;
    const match = /^(?:[a-zA-Z0-9_][a-zA-Z0-9._-]*|\[[a-fA-F0-9:]+\])(?::([0-9]{1,5}))?$/u.exec(hostPort);
    return !!match && (!match[1] || (Number(match[1]) > 0 && Number(match[1]) <= 65535));
  }
  // Require an explicit SSH login for scp syntax. This excludes drive paths and helper::address.
  return /^[A-Za-z0-9_][A-Za-z0-9._-]*@(?:[a-zA-Z0-9_][a-zA-Z0-9._-]*|\[[a-fA-F0-9:]+\]):[^:].*$/u.test(value);
}

function refName(value: unknown): value is string {
  return field(value, CLONE_BRANCH_MAX_BYTES) && value !== "@" && !value.startsWith("-") && !value.endsWith(".")
    && !value.includes("..") && !value.includes("@{") && !/[~^:?*\[\\]/u.test(value)
    && value.split("/").every(part => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}

/** Reject accessors and extra fields before copying the exact request into owned immutable data. */
function readClone(value: unknown): WorkspaceClone | undefined {
  if (!isRecord(value) || Reflect.ownKeys(value).length !== 1) return undefined;
  const clone: unknown = Object.getOwnPropertyDescriptor(value, "clone")?.value;
  if (!isRecord(clone)) return undefined;
  const keys = Reflect.ownKeys(clone);
  if (keys.some(key => key !== "url" && key !== "branch")) return undefined;
  const url: unknown = Object.getOwnPropertyDescriptor(clone, "url")?.value;
  if (!repositoryUrl(url)) return undefined;
  if (!keys.includes("branch")) return Object.freeze({ clone: Object.freeze({ url }) });
  const branch: unknown = Object.getOwnPropertyDescriptor(clone, "branch")?.value;
  if (!refName(branch)) return undefined;
  return Object.freeze({ clone: Object.freeze({ url, branch }) });
}

export function isWorkspaceClone(value: unknown): value is WorkspaceClone {
  try { return readClone(value) !== undefined; } catch { return false; }
}

export function parseWorkspaceCreation(value: unknown): true | WorkspaceClone | undefined {
  if (value === undefined || value === false) return undefined;
  if (value === true) return true;
  try {
    const request = readClone(value);
    if (request) return request;
  } catch { /* Invalid caller data never reaches the owner or its diagnostics. */ }
  throw new Error("createWorkspace must be a boolean or an explicit clone with an HTTPS or SSH URL and optional branch or tag.");
}
