// Narrow shared Windows private-state ACL evidence for the #833 native
// profile-creation and saved-session witness cases. Exactly two things live
// here, and both concern real objects only:
//
// 1. `createWindowsProtectedParent` creates one fresh disposable fixture
//    parent through the production exclusive creator
//    (`scripts/session-host-state-directory.cjs`), which claims
//    `created-protected` only from the created directory's own descriptor:
//    this account as owner with a protected (no-inheritance) DACL granting
//    exactly this account, LocalSystem, and the built-in Administrators
//    alias full control, inheritable to children (OICI). The helper then
//    re-reads that descriptor through the trusted ACL reader and runs the
//    production private-directory classification on it.
// 2. `assertWindowsPrivateChild` proves one actual created object beneath
//    that host is private from the object's own security descriptor — the
//    real owner SID, the real granting ACE SIDs, and the object's real kind
//    — classified by `classifyHostChildDescriptor`. An object's protection
//    is never inferred from the parent's descriptor alone.
//
// Nothing here repairs, re-ACLs, chmods, broadens, or deletes any object it
// touches, and no proof here consults mode bits: where a test separately
// proves a creation-time mode request, that request proves the request only,
// never Windows ACL privacy. Callers use these only on win32 and only on
// objects inside their own freshly created fixture trees.

import assert from "node:assert/strict";
import { join } from "node:path";
import {
  classifyHostChildDescriptor,
  classifyPrivateAclEvidence,
  inspectPeerStateAcl,
  type WindowsAclEvidence,
} from "../../src/session-host/network/peer-state-windows-permissions";
import { currentNumericSid } from "./windows-fixture-deny";

const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
  createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
};

/** The justified OS-privileged principals the private proof admits. */
const OS_PRIVILEGED_SIDS: readonly string[] = ["S-1-5-18", "S-1-5-32-544"];

let accountSid: string | undefined;
function thisAccountSid(): string {
  accountSid ??= currentNumericSid().toUpperCase();
  return accountSid;
}

/** One real descriptor observation of the exact object at `target`. */
function observe(target: string, label: string): { evidence: WindowsAclEvidence; currentSid: string } {
  const observed = inspectPeerStateAcl(target);
  assert.ok(observed !== null, `${label}: the trusted helper must read a real descriptor for this exact object`);
  assert.equal(observed.currentSid, thisAccountSid(), `${label}: the descriptor must be read by this test's own account`);
  assert.equal(observed.evidence.isReparsePoint, false, `${label}: the actual object must not be a reparse point`);
  return observed;
}

/**
 * Create `<area>/<name>` exclusively and privately at creation through the
 * production creator, prove the created parent's own descriptor is private
 * (this account as owner, a protected DACL of exactly the three trusted
 * full-control OICI grants), and return its path. The target must not exist:
 * anything `existing` or unverified fails the case rather than being adopted,
 * repaired, or adopted-then-deleted.
 */
export function createWindowsProtectedParent(area: string, name: string): string {
  const target = join(area, name);
  assert.deepEqual(
    creator.createPrivateStateDirectory(target),
    { outcome: "created-protected" },
    `${name}: the production exclusive creator must report created-protected`,
  );
  const { evidence, currentSid } = observe(target, name);
  // The creator installs this exact account as owner in the creation
  // descriptor itself, so the created parent — unlike an ordinary child —
  // never carries the elevated token's Administrators creation default.
  assert.equal(evidence.ownerSid, currentSid, `${name}: this account must own the created parent`);
  assert.equal(evidence.isDirectory, true, `${name}: the created parent really is a directory`);
  assert.equal(evidence.entryCount, 0, `${name}: the created parent is created empty`);
  assert.equal(evidence.daclPresent, true, `${name}: the created parent has a real DACL`);
  assert.equal(evidence.daclProtected, true, `${name}: the created parent's DACL is protected against later inherited broadening`);
  assert.deepEqual(evidence.aces.map((ace) => ace.sid).sort(), [currentSid, ...OS_PRIVILEGED_SIDS].sort(),
    `${name}: the created parent grants exactly this account, LocalSystem, and Administrators`);
  assert.equal(classifyPrivateAclEvidence(evidence, currentSid, "dir"), null,
    `${name}: the created parent's own descriptor proves a private directory`);
  return target;
}

/**
 * Read the actual security descriptor of the exact object at `target` and
 * prove it is a private child of the proven private host: real kind, this
 * account as owner, a present DACL whose every ACE is a plain allow entry
 * held only by this account or a justified OS-privileged SID, and the
 * current account's own usable private rights — all from the object's own
 * descriptor, never from the parent's. Returns the evidence for further
 * case-specific checks.
 */
export function assertWindowsPrivateChild(target: string, kind: "dir" | "file", label: string): WindowsAclEvidence {
  const { evidence, currentSid } = observe(target, label);
  // The actual owner is this account or, for a fresh object created by an
  // elevated token, the built-in Administrators creation default the child
  // proof admits; no other owner passes.
  assert.ok(evidence.ownerSid === currentSid || OS_PRIVILEGED_SIDS.includes(evidence.ownerSid),
    `${label}: unexpected owner ${evidence.ownerSid} must own this object`);
  if (kind === "dir") {
    assert.equal(evidence.isDirectory, true, `${label}: the inspected object really is the directory`);
  } else {
    assert.equal(evidence.isDirectory, false, `${label}: the inspected object really is a regular file`);
    assert.ok(evidence.fileLength > 0, `${label}: the inspected file is non-empty`);
  }
  assert.equal(evidence.daclPresent, true, `${label}: the object has a real DACL`);
  assert.ok(evidence.aces.length > 0, `${label}: the object carries positively present grants`);
  for (const ace of evidence.aces) {
    assert.equal(ace.aceType, "allow", `${label}: every actual ACE must be an allow entry`);
    assert.ok(ace.sid === currentSid || OS_PRIVILEGED_SIDS.includes(ace.sid),
      `${label}: untrusted principal ${ace.sid} must hold no rights on this object`);
  }
  assert.equal(classifyHostChildDescriptor(evidence, currentSid, kind), null,
    `${label}: the actual descriptor must prove private-child rights for this account`);
  return evidence;
}
