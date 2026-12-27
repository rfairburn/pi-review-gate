import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  decodeFrame, encodeSessionHostsResultFrames, MAX_STATUS_FRAME_BYTES, parseSessionHostsSnapshot,
  SessionHostsResultAssembler,
} from "../src/session-host/protocol";

const identity = { requestId: randomUUID(), instanceId: randomUUID(), generation: randomUUID(), token: "a".repeat(64) };
const resources = {
  freeMemoryBytes: 0, cpuUsagePercent: 10.5,
  volumes: Array.from({ length: 1800 }, (_, i) => ({ mount: `/Disk ${i} あ`, freeBytes: i })),
};

test("SessionHosts reassembles oversized local and remote volume lists with twenty other hosts", () => {
  const snapshot = {
    ownKinds: ["pi"], ownHostName: "here", ownPlatform: "linux", ownArch: "arm64", ownResources: resources,
    hosts: [
      ...Array.from({ length: 20 }, (_, i) => ({ id: `legacy-${i}`, label: "Legacy", kinds: ["pi"] })),
      { id: "remote", label: "Remote", kinds: ["codex"], platform: "darwin", arch: "arm64", resources },
    ],
  };
  const frames = encodeSessionHostsResultFrames(identity, snapshot);
  assert.ok(frames.length > 2);
  const assembler = new SessionHostsResultAssembler(identity.requestId);
  const missing = new SessionHostsResultAssembler(identity.requestId);
  for (const [index, frame] of frames.entries()) {
    assert.ok(Buffer.byteLength(frame) <= MAX_STATUS_FRAME_BYTES);
    const page = decodeFrame(frame);
    assert.ok(page?.type === "hosts_result");
    const step = assembler.accept(page);
    if (index < frames.length - 1) assert.equal(step.status, "pending");
    else assert.deepEqual(step, { status: "complete", snapshot });
    if (index === 0) assert.equal(missing.accept(page).status, "pending");
    if (index === 2) assert.equal(missing.accept(page).status, "invalid");
  }
});

test("SessionHosts rejects malformed observations without inventing resource data", () => {
  const entry = { id: "remote", label: "Remote", kinds: [] };
  const snapshot = { ownKinds: [], hosts: [entry] };
  for (const invalid of [{ cpuUsagePercent: 101 }, { cpuUsagePercent: NaN }, { freeMemoryBytes: -1 },
    { volumes: [{ mount: "/", freeBytes: 1, extra: true }] }, { volumes: [null] }, { extra: 0 }]) {
    assert.equal(parseSessionHostsSnapshot({ ...snapshot, ownResources: invalid }), undefined);
    assert.equal(parseSessionHostsSnapshot({ ...snapshot, hosts: [{ ...entry, resources: invalid }] }), undefined);
  }
  assert.equal(parseSessionHostsSnapshot({ ...snapshot, ownArch: "garbage" }), undefined);
  assert.equal(parseSessionHostsSnapshot({ ...snapshot, hosts: [{ ...entry, platform: true }] }), undefined);
  assert.deepEqual(parseSessionHostsSnapshot(snapshot), snapshot);
});
