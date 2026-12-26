import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { materializeLandingConflicts, unresolvedConflictMarkers } from "../src/execution/conflict-materialization";
import { normalizeCandidate } from "../src/execution/wave-commits";
import { integrateWave } from "../src/execution/wave-integration";
import { executeWaveLanding, planWaveLanding } from "../src/execution/wave-landing";
import { captureWaveBase, WaveCaptureResult } from "../src/execution/wave-repository";
import { createWorkerWorktree, pinCommit } from "../src/execution/wave-worktrees";
import { buildOrCopyRepository } from "./helpers/repository-copies";

const execFileAsync = promisify(execFile);

async function initRepo(cwd: string): Promise<void> {
  await buildOrCopyRepository("empty", cwd, async () => {
    await execFileAsync("git", ["init", "-q"], { cwd });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd });
  });
}

async function pinFixtureLf(cwd: string): Promise<void> {
  // These cases assert exact LF checkout bytes. Pin only their source repo
  // before staging and capture instead of inheriting host Git defaults.
  await execFileAsync("git", ["config", "--local", "core.autocrlf", "false"], { cwd });
}

test("conflict materialization applies clean paths and leaves ordinary markers only on conflicts", async () => {
  const source = await mkdtemp(join(tmpdir(), "pi-review-conflict-source-"));
  const artifacts = await mkdtemp(join(tmpdir(), "pi-review-conflict-artifacts-"));
  try {
    await execFileAsync("git", ["init", "-q"], { cwd: source });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: source });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: source });
    await pinFixtureLf(source);
    await writeFile(join(source, "common.txt"), "base\n", "utf8");
    await writeFile(join(source, "clean.txt"), "clean base\n", "utf8");
    await writeFile(join(source, "delete.txt"), "delete me\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: source });
    await execFileAsync("git", ["commit", "-qm", "base"], { cwd: source });
    const capture = await captureWaveBase({ cwd: source, maxSnapshotBytes: 1_000_000, artifactDir: artifacts, waveId: "conflict-wave" });
    const worker = await createWorkerWorktree(capture, "task-one");
    await writeFile(join(worker.worktreeRoot, "common.txt"), "worker\n", "utf8");
    await writeFile(join(worker.worktreeRoot, "clean.txt"), "clean worker\n", "utf8");
    await rm(join(worker.worktreeRoot, "delete.txt"));
    const candidate = await normalizeCandidate(capture, worker.worktreeRoot, "task-one", "worker result");
    await pinCommit(capture, candidate.commitSha, { type: "worker", taskId: "task-one" });
    const integration = await integrateWave(capture, [{ taskId: "task-one", commitSha: candidate.commitSha }]);
    assert.equal(integration.status, "integrated");
    if (integration.status !== "integrated") return;
    await writeFile(join(source, "common.txt"), "user\n", "utf8");
    const plan = await planWaveLanding(capture, integration.finalCommitSha, source);
    assert.deepEqual(plan.conflicts.map((entry) => entry.path), ["common.txt"]);
    const materialized = await materializeLandingConflicts(capture, plan, "subtask task-one");
    assert.deepEqual(materialized.paths, ["common.txt"]);
    const conflict = await readFile(join(source, "common.txt"), "utf8");
    assert.match(conflict, /<<<<<<< current workspace/);
    assert.match(conflict, /user/);
    assert.match(conflict, /worker/);
    assert.equal(await readFile(join(source, "clean.txt"), "utf8"), "clean worker\n");
    await assert.rejects(access(join(source, "delete.txt")));
    assert.deepEqual(await unresolvedConflictMarkers(source, materialized.paths), ["common.txt"]);
    await writeFile(join(source, "common.txt"), "resolved\n", "utf8");
    assert.deepEqual(await unresolvedConflictMarkers(source, materialized.paths), []);
    assert.equal(JSON.parse(await readFile(materialized.manifestPath, "utf8")).paths.length, 3);
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

test("ordinary reviewed landing refuses a binary conflict before any source mutation", async () => {
  const source = await mkdtemp(join(tmpdir(), "pi-review-binary-refuse-"));
  const artifacts = await mkdtemp(join(tmpdir(), "pi-review-binary-refuse-art-"));
  try {
    await initRepo(source);
    await writeFile(join(source, "bin.dat"), "base\n", "utf8");
    await writeFile(join(source, "clean.txt"), "clean base\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: source });
    await execFileAsync("git", ["commit", "-qm", "base"], { cwd: source });
    const capture = await captureWaveBase({ cwd: source, maxSnapshotBytes: 1_000_000, artifactDir: artifacts, waveId: "binary-refuse" });
    const worker = await createWorkerWorktree(capture, "task-one");
    await writeFile(join(worker.worktreeRoot, "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
    await writeFile(join(worker.worktreeRoot, "clean.txt"), "clean worker\n", "utf8");
    const candidate = await normalizeCandidate(capture, worker.worktreeRoot, "task-one", "worker result");
    await pinCommit(capture, candidate.commitSha, { type: "worker", taskId: "task-one" });
    const integration = await integrateWave(capture, [{ taskId: "task-one", commitSha: candidate.commitSha }]);
    assert.equal(integration.status, "integrated");
    if (integration.status !== "integrated") return;
    // The source's own copy diverged to incompatible binary content.
    await writeFile(join(source, "bin.dat"), Buffer.from([0x09, 0x08, 0x07]));
    const plan = await planWaveLanding(capture, integration.finalCommitSha, source);
    assert.deepEqual(plan.conflicts.map((entry) => entry.path), ["bin.dat"]);

    // No options: the whole transfer is refused before any mutation.
    await assert.rejects(
      materializeLandingConflicts(capture, plan, "subtask task-one"),
      /Cannot represent .* conflict\(s\); nothing was transferred/,
    );
    // The target binary is untouched…
    assert.deepEqual(await readFile(join(source, "bin.dat")), Buffer.from([0x09, 0x08, 0x07]));
    // …and the clean path was NOT applied (whole-transfer refusal, not clean-only).
    assert.equal(await readFile(join(source, "clean.txt"), "utf8"), "clean base\n");
    // No sidecar was written.
    const entries = await readdir(source);
    assert.ok(!entries.some((entry) => /^bin\.dat\.worker-/.test(entry)), "no worker sidecar is written on refusal");
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

test("force-merge preserves an oversized worker blob by streaming it alongside", async () => {
  const source = await mkdtemp(join(tmpdir(), "pi-review-oversized-"));
  const artifacts = await mkdtemp(join(tmpdir(), "pi-review-oversized-art-"));
  try {
    await initRepo(source);
    await writeFile(join(source, "big.dat"), "base\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: source });
    await execFileAsync("git", ["commit", "-qm", "base"], { cwd: source });
    const capture = await captureWaveBase({ cwd: source, maxSnapshotBytes: 1_000_000, artifactDir: artifacts, waveId: "oversized" });
    const worker = await createWorkerWorktree(capture, "task-one");
    // A worker blob above the 32 MiB text-materialization limit (also binary).
    const big = Buffer.alloc(33 * 1024 * 1024);
    big[big.length - 1] = 0xab;
    await writeFile(join(worker.worktreeRoot, "big.dat"), big);
    const candidate = await normalizeCandidate(capture, worker.worktreeRoot, "task-one", "worker result");
    await pinCommit(capture, candidate.commitSha, { type: "worker", taskId: "task-one" });
    const integration = await integrateWave(capture, [{ taskId: "task-one", commitSha: candidate.commitSha }]);
    assert.equal(integration.status, "integrated");
    if (integration.status !== "integrated") return;
    await writeFile(join(source, "big.dat"), Buffer.from([0x11, 0x22]));
    const plan = await planWaveLanding(capture, integration.finalCommitSha, source);
    assert.deepEqual(plan.conflicts.map((entry) => entry.path), ["big.dat"]);

    const materialized = await materializeLandingConflicts(capture, plan, "forced subtask task-one", {
      binarySidecars: true,
      preserveUnrepresentable: true,
    });
    // The target is preserved intact…
    assert.deepEqual(await readFile(join(source, "big.dat")), Buffer.from([0x11, 0x22]));
    // …and the oversized worker blob is saved alongside with its exact bytes.
    const sidecar = materialized.sidecars.find((entry) => entry.path === "big.dat");
    assert.ok(sidecar?.sidecarPath, "the oversized worker blob is preserved alongside");
    const sidecarStat = await stat(sidecar!.sidecarPath!);
    assert.equal(sidecarStat.size, big.length, "the streamed sidecar must hold the full oversized blob");
    const sidecarHash = createHash("sha256").update(await readFile(sidecar!.sidecarPath!)).digest("hex");
    assert.equal(sidecarHash, createHash("sha256").update(big).digest("hex"), "streamed sidecar bytes must match the worker blob exactly");
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

test("force-merge sidecar never takes the path of an incoming clean file at the same destination", async () => {
  // Canonicalize: plan.sourceRoot is realpath-ed, so gate paths compare only
  // against the canonical source root (macOS /tmp -> /private/tmp).
  const source = await realpath(await mkdtemp(join(tmpdir(), "pi-review-sidecar-incoming-")));
  const artifacts = await mkdtemp(join(tmpdir(), "pi-review-sidecar-incoming-art-"));
  try {
    await initRepo(source);
    await pinFixtureLf(source);
    await writeFile(join(source, "bin.dat"), "base\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: source });
    await execFileAsync("git", ["commit", "-qm", "base"], { cwd: source });
    const capture = await captureWaveBase({ cwd: source, maxSnapshotBytes: 1_000_000, artifactDir: artifacts, waveId: "sidecar-incoming" });
    const worker = await createWorkerWorktree(capture, "task-one");
    const workerBytes = Buffer.from([0x00, 0xde, 0xad]);
    await writeFile(join(worker.worktreeRoot, "bin.dat"), workerBytes);
    // The worker also creates a clean file whose name is exactly the
    // deterministic sidecar name for its own binary blob. Neither exists in
    // the target yet, so only planner-level reservation can keep them apart.
    const blobId = (await execFileAsync("git", ["hash-object", join(worker.worktreeRoot, "bin.dat")], { cwd: source })).stdout.trim();
    const stemName = `bin.dat.worker-${blobId.slice(0, 12)}`;
    const cleanBytes = Buffer.from("clean incoming bytes\n", "utf8");
    await writeFile(join(worker.worktreeRoot, stemName), cleanBytes);
    const candidate = await normalizeCandidate(capture, worker.worktreeRoot, "task-one", "worker result");
    await pinCommit(capture, candidate.commitSha, { type: "worker", taskId: "task-one" });
    const integration = await integrateWave(capture, [{ taskId: "task-one", commitSha: candidate.commitSha }]);
    assert.equal(integration.status, "integrated");
    if (integration.status !== "integrated") return;
    // The source's own copy diverged to incompatible binary content.
    await writeFile(join(source, "bin.dat"), Buffer.from([0x09, 0x08, 0x07]));
    const plan = await planWaveLanding(capture, integration.finalCommitSha, source);
    assert.deepEqual(plan.paths.map(({ path, action }) => [path, action]), [
      ["bin.dat", "conflict"],
      [stemName, "apply"],
    ]);

    const materialized = await materializeLandingConflicts(capture, plan, "forced subtask task-one", {
      binarySidecars: true,
      preserveUnrepresentable: true,
    });
    // The sidecar must not take the planned clean file's destination…
    const sidecar = materialized.sidecars.find((entry) => entry.path === "bin.dat");
    assert.ok(sidecar?.sidecarPath, "a sidecar is written for the binary conflict");
    assert.notEqual(sidecar!.sidecarPath, join(source, stemName), "the sidecar must not reuse the incoming clean file's path");
    assert.match(sidecar!.sidecarPath!, /bin\.dat\.worker-[0-9a-f]{12}-\d+$/, "the collision-safe name is suffixed");
    // …and BOTH incoming bytes and sidecar bytes survive at the gate-named paths.
    assert.deepEqual(await readFile(join(source, stemName)), cleanBytes, "the incoming clean file keeps its exact bytes");
    assert.deepEqual(await readFile(sidecar!.sidecarPath!), workerBytes, "the worker binary survives at the gate-referenced sidecar");
    // The conflicted target itself is preserved intact.
    assert.deepEqual(await readFile(join(source, "bin.dat")), Buffer.from([0x09, 0x08, 0x07]));
    // The gate names the real locations: conflict path plus applied clean path.
    assert.deepEqual(materialized.paths, ["bin.dat"]);
    assert.ok(materialized.appliedPaths.includes(stemName), "the clean file is reported as applied");
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

test("force-merge sidecar skips occupied and planned names before installing", async () => {
  // The deterministic base name is occupied on disk by an unrelated existing
  // file, and the worker's clean work includes files at BOTH collision
  // suffixes. The sidecar must land past all of them without overwriting any.
  const source = await realpath(await mkdtemp(join(tmpdir(), "pi-review-sidecar-suffix-")));
  const artifacts = await mkdtemp(join(tmpdir(), "pi-review-sidecar-suffix-art-"));
  try {
    await initRepo(source);
    await pinFixtureLf(source);
    await writeFile(join(source, "bin.dat"), "base\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: source });
    await execFileAsync("git", ["commit", "-qm", "base"], { cwd: source });
    const capture = await captureWaveBase({ cwd: source, maxSnapshotBytes: 1_000_000, artifactDir: artifacts, waveId: "sidecar-suffix" });
    const worker = await createWorkerWorktree(capture, "task-one");
    const workerBytes = Buffer.from([0x00, 0xde, 0xad]);
    await writeFile(join(worker.worktreeRoot, "bin.dat"), workerBytes);
    const blobId = (await execFileAsync("git", ["hash-object", join(worker.worktreeRoot, "bin.dat")], { cwd: source })).stdout.trim();
    const stemName = `bin.dat.worker-${blobId.slice(0, 12)}`;
    // Both collision suffixes are incoming clean files (planned, absent in the
    // target): only planner-level reservation can keep the sidecar apart from
    // them, since neither exists on disk while the sidecar name is chosen.
    const cleanOne = Buffer.from("clean suffix one\n", "utf8");
    const cleanTwo = Buffer.from("clean suffix two\n", "utf8");
    await writeFile(join(worker.worktreeRoot, `${stemName}-1`), cleanOne);
    await writeFile(join(worker.worktreeRoot, `${stemName}-2`), cleanTwo);
    const candidate = await normalizeCandidate(capture, worker.worktreeRoot, "task-one", "worker result");
    await pinCommit(capture, candidate.commitSha, { type: "worker", taskId: "task-one" });
    const integration = await integrateWave(capture, [{ taskId: "task-one", commitSha: candidate.commitSha }]);
    assert.equal(integration.status, "integrated");
    if (integration.status !== "integrated") return;
    // Pre-occupy the deterministic base sidecar name with unrelated content.
    await writeFile(join(source, stemName), "pre-existing\n", "utf8");
    await writeFile(join(source, "bin.dat"), Buffer.from([0x09, 0x08, 0x07]));
    const plan = await planWaveLanding(capture, integration.finalCommitSha, source);
    assert.deepEqual(plan.paths.map(({ path, action }) => [path, action]), [
      ["bin.dat", "conflict"],
      [`${stemName}-1`, "apply"],
      [`${stemName}-2`, "apply"],
    ]);

    const materialized = await materializeLandingConflicts(capture, plan, "forced subtask task-one", {
      binarySidecars: true,
      preserveUnrepresentable: true,
    });
    const sidecar = materialized.sidecars.find((entry) => entry.path === "bin.dat");
    assert.ok(sidecar?.sidecarPath, "a sidecar is written for the binary conflict");
    assert.equal(sidecar!.sidecarPath, join(source, `${stemName}-3`), "the sidecar skips the occupied base name and both planned suffixes");
    // All four files survive with their exact bytes.
    assert.deepEqual(await readFile(join(source, stemName)), Buffer.from("pre-existing\n", "utf8"), "the unowned on-disk occupant is untouched");
    assert.deepEqual(await readFile(join(source, `${stemName}-1`)), cleanOne, "the first incoming clean file keeps its exact bytes");
    assert.deepEqual(await readFile(join(source, `${stemName}-2`)), cleanTwo, "the second incoming clean file keeps its exact bytes");
    assert.deepEqual(await readFile(sidecar!.sidecarPath!), workerBytes, "the worker binary survives at the gate-referenced sidecar");
    assert.deepEqual(await readFile(join(source, "bin.dat")), Buffer.from([0x09, 0x08, 0x07]));
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

test("force-merge streams a large clean file alongside an ordinary conflict", async () => {
  const source = await mkdtemp(join(tmpdir(), "pi-review-large-clean-"));
  const artifacts = await mkdtemp(join(tmpdir(), "pi-review-large-clean-art-"));
  try {
    await initRepo(source);
    await writeFile(join(source, "note.txt"), "base\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: source });
    await execFileAsync("git", ["commit", "-qm", "base"], { cwd: source });
    const capture = await captureWaveBase({ cwd: source, maxSnapshotBytes: 1_000_000, artifactDir: artifacts, waveId: "large-clean" });
    const worker = await createWorkerWorktree(capture, "task-one");
    // A clean (nonconflicting) file above the 32 MiB text-materialization
    // limit: a plain byte copy that carries no conflict markers.
    const big = Buffer.alloc(33 * 1024 * 1024, 0x61);
    big.fill("wave", 0, big.length, "utf8");
    big[big.length - 1] = 0xab;
    await writeFile(join(worker.worktreeRoot, "large.dat"), big);
    await writeFile(join(worker.worktreeRoot, "note.txt"), "worker note\n", "utf8");
    const candidate = await normalizeCandidate(capture, worker.worktreeRoot, "task-one", "worker result");
    await pinCommit(capture, candidate.commitSha, { type: "worker", taskId: "task-one" });
    const integration = await integrateWave(capture, [{ taskId: "task-one", commitSha: candidate.commitSha }]);
    assert.equal(integration.status, "integrated");
    if (integration.status !== "integrated") return;
    // An ordinary text conflict on another path in the same plan.
    await writeFile(join(source, "note.txt"), "user note\n", "utf8");
    const plan = await planWaveLanding(capture, integration.finalCommitSha, source);
    assert.deepEqual(plan.paths.map(({ path, action }) => [path, action]), [
      ["large.dat", "apply"],
      ["note.txt", "conflict"],
    ]);

    // Explicit force-merge transfers the whole identified work: the oversized
    // clean file must not abort the operation via the marker-size limit.
    const materialized = await materializeLandingConflicts(capture, plan, "forced subtask task-one", {
      binarySidecars: true,
      preserveUnrepresentable: true,
    });
    assert.deepEqual(materialized.paths, ["note.txt"]);
    assert.ok(materialized.appliedPaths.includes("large.dat"), "the large clean file is reported as applied");
    const landed = await readFile(join(source, "large.dat"));
    assert.equal(landed.length, big.length, "the full oversized clean file was transferred");
    assert.equal(createHash("sha256").update(landed).digest("hex"), createHash("sha256").update(big).digest("hex"), "clean bytes match the worker blob exactly");
    // The ordinary text conflict still materializes standard markers.
    const conflict = await readFile(join(source, "note.txt"), "utf8");
    assert.match(conflict, /<<<<<<< current workspace/);
    assert.match(conflict, /user note/);
    assert.match(conflict, /worker note/);
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

test("ordinary reviewed landing still refuses a large clean file before any mutation", async () => {
  const source = await mkdtemp(join(tmpdir(), "pi-review-large-clean-ordinary-"));
  const artifacts = await mkdtemp(join(tmpdir(), "pi-review-large-clean-ordinary-art-"));
  try {
    await initRepo(source);
    await writeFile(join(source, "note.txt"), "base\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: source });
    await execFileAsync("git", ["commit", "-qm", "base"], { cwd: source });
    const capture = await captureWaveBase({ cwd: source, maxSnapshotBytes: 1_000_000, artifactDir: artifacts, waveId: "large-clean-ordinary" });
    const worker = await createWorkerWorktree(capture, "task-one");
    const big = Buffer.alloc(33 * 1024 * 1024, 0x62);
    big[big.length - 1] = 0xcd;
    await writeFile(join(worker.worktreeRoot, "large.dat"), big);
    await writeFile(join(worker.worktreeRoot, "note.txt"), "worker note\n", "utf8");
    const candidate = await normalizeCandidate(capture, worker.worktreeRoot, "task-one", "worker result");
    await pinCommit(capture, candidate.commitSha, { type: "worker", taskId: "task-one" });
    const integration = await integrateWave(capture, [{ taskId: "task-one", commitSha: candidate.commitSha }]);
    assert.equal(integration.status, "integrated");
    if (integration.status !== "integrated") return;
    await writeFile(join(source, "note.txt"), "user note\n", "utf8");
    const plan = await planWaveLanding(capture, integration.finalCommitSha, source);

    // No options (ordinary reviewed landing): the pre-#126 fail-closed limit on
    // buffered clean content stays in place and nothing is transferred.
    await assert.rejects(materializeLandingConflicts(capture, plan, "subtask task-one"));
    assert.equal(await readFile(join(source, "note.txt"), "utf8"), "user note\n", "no mutation on refusal");
    await assert.rejects(access(join(source, "large.dat")), "the large clean file must not transfer on refusal");
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

test("force-merge uses a collision-safe sidecar name when the base name is taken", async () => {
  const source = await mkdtemp(join(tmpdir(), "pi-review-collision-"));
  const artifacts = await mkdtemp(join(tmpdir(), "pi-review-collision-art-"));
  try {
    await initRepo(source);
    await writeFile(join(source, "img.bin"), "base\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: source });
    await execFileAsync("git", ["commit", "-qm", "base"], { cwd: source });
    const capture = await captureWaveBase({ cwd: source, maxSnapshotBytes: 1_000_000, artifactDir: artifacts, waveId: "collision" });
    const worker = await createWorkerWorktree(capture, "task-one");
    const workerBytes = Buffer.from([0x00, 0xde, 0xad]);
    await writeFile(join(worker.worktreeRoot, "img.bin"), workerBytes);
    const candidate = await normalizeCandidate(capture, worker.worktreeRoot, "task-one", "worker result");
    await pinCommit(capture, candidate.commitSha, { type: "worker", taskId: "task-one" });
    const integration = await integrateWave(capture, [{ taskId: "task-one", commitSha: candidate.commitSha }]);
    assert.equal(integration.status, "integrated");
    if (integration.status !== "integrated") return;
    await writeFile(join(source, "img.bin"), Buffer.from([0x00, 0xbe, 0xef]));
    const plan = await planWaveLanding(capture, integration.finalCommitSha, source);
    assert.deepEqual(plan.conflicts.map((entry) => entry.path), ["img.bin"]);

    // Pre-occupy the deterministic base sidecar name so the collision branch
    // must choose a suffixed name instead of overwriting.
    const blobId = (await execFileAsync("git", ["hash-object", join(worker.worktreeRoot, "img.bin")], { cwd: source })).stdout.trim();
    const baseSidecar = join(source, `img.bin.worker-${blobId.slice(0, 12)}`);
    await writeFile(baseSidecar, "pre-existing\n", "utf8");

    const materialized = await materializeLandingConflicts(capture, plan, "forced subtask task-one", { binarySidecars: true });
    const sidecar = materialized.sidecars.find((entry) => entry.path === "img.bin");
    assert.ok(sidecar?.sidecarPath, "a sidecar is written for the binary conflict");
    assert.notEqual(sidecar!.sidecarPath, baseSidecar, "the occupied base name must not be reused");
    assert.match(sidecar!.sidecarPath!, /img\.bin\.worker-[0-9a-f]{12}-\d+$/, "the collision-safe name is suffixed");
    // The pre-existing occupant is untouched; the new sidecar holds worker bytes.
    assert.equal(await readFile(baseSidecar, "utf8"), "pre-existing\n");
    assert.deepEqual(await readFile(sidecar!.sidecarPath!), workerBytes);
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

test("force-merge sidecar install failure keeps an unowned occupant and rolls back earlier installs", async () => {
  // Exercises the install-time no-overwrite guard deterministically through
  // the @internal hook seam: an unowned file appears at the chosen sidecar
  // destination between prepare and install. The call must reject without
  // overwriting it, and rollback must restore earlier installs while leaving
  // the unowned occupant byte-for-byte intact.
  const source = await realpath(await mkdtemp(join(tmpdir(), "pi-review-sidecar-late-")));
  const artifacts = await mkdtemp(join(tmpdir(), "pi-review-sidecar-late-art-"));
  try {
    await initRepo(source);
    await writeFile(join(source, "a-clean.txt"), "clean base\n", "utf8");
    await writeFile(join(source, "z.bin"), "base\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: source });
    await execFileAsync("git", ["commit", "-qm", "base"], { cwd: source });
    const capture = await captureWaveBase({ cwd: source, maxSnapshotBytes: 1_000_000, artifactDir: artifacts, waveId: "sidecar-late" });
    const worker = await createWorkerWorktree(capture, "task-one");
    const workerBytes = Buffer.from([0x00, 0xfe, 0xed]);
    await writeFile(join(worker.worktreeRoot, "z.bin"), workerBytes);
    await writeFile(join(worker.worktreeRoot, "a-clean.txt"), "clean worker\n", "utf8");
    const candidate = await normalizeCandidate(capture, worker.worktreeRoot, "task-one", "worker result");
    await pinCommit(capture, candidate.commitSha, { type: "worker", taskId: "task-one" });
    const integration = await integrateWave(capture, [{ taskId: "task-one", commitSha: candidate.commitSha }]);
    assert.equal(integration.status, "integrated");
    if (integration.status !== "integrated") return;
    // z.bin drifts to incompatible binary content → sidecar conflict; the
    // clean modify sorts first and installs before the sidecar.
    await writeFile(join(source, "z.bin"), Buffer.from([0x09, 0x08]));
    const plan = await planWaveLanding(capture, integration.finalCommitSha, source);
    assert.deepEqual(plan.paths.map(({ path, action }) => [path, action]), [
      ["a-clean.txt", "apply"],
      ["z.bin", "conflict"],
    ]);

    let destination: string | undefined;
    await assert.rejects(
      materializeLandingConflicts(capture, plan, "forced subtask task-one", { binarySidecars: true }, {
        beforeSidecarInstall: async (sidecarDestination) => {
          destination = sidecarDestination;
          // Exclusive create: fails loudly if the destination is not free.
          await writeFile(sidecarDestination, "unowned occupant\n", { flag: "wx" });
        },
      }),
      /occupied at install time/,
    );
    assert.ok(destination, "the hook observed the chosen sidecar destination");
    // The unowned occupant survives byte-for-byte (rollback never deletes it) …
    assert.equal(await readFile(destination!, "utf8"), "unowned occupant\n", "rollback must not delete an unowned occupant");
    // …the earlier clean install was rolled back …
    assert.equal(await readFile(join(source, "a-clean.txt"), "utf8"), "clean base\n", "earlier installs roll back on a late collision");
    // …the conflicted target is untouched …
    assert.deepEqual(await readFile(join(source, "z.bin")), Buffer.from([0x09, 0x08]));
    // …and no same-directory install temp was left behind in the target tree.
    const entries = await readdir(source);
    assert.ok(!entries.some((entry) => entry.startsWith(".pi-review-conflict-")), "no install temp is leaked on a late collision");
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

// Shared setup for the unsupported-atomic-link regressions: one clean apply
// (sorts first, installs before the sidecar) plus one binary conflict that
// force-merge represents as a sidecar.
async function setupSidecarInstallWave(
  prefix: string, binaryPath = "z.bin", laterCleanPath?: string, options: { exactLf?: boolean } = {},
) {
  const source = await realpath(await mkdtemp(join(tmpdir(), `pi-review-${prefix}-`)));
  const artifacts = await mkdtemp(join(tmpdir(), `pi-review-${prefix}-art-`));
  try {
    await initRepo(source);
    if (options.exactLf) await pinFixtureLf(source);
    await writeFile(join(source, "a-clean.txt"), "clean base\n", "utf8");
    await writeFile(join(source, binaryPath), "base\n", "utf8");
    if (laterCleanPath) await writeFile(join(source, laterCleanPath), "late base\n");
    await execFileAsync("git", ["add", "."], { cwd: source });
    await execFileAsync("git", ["commit", "-qm", "base"], { cwd: source });
    const capture = await captureWaveBase({ cwd: source, maxSnapshotBytes: 1_000_000, artifactDir: artifacts, waveId: prefix });
    const worker = await createWorkerWorktree(capture, "task-one");
    const workerBytes = Buffer.from([0x00, 0xfe, 0xed]);
    await writeFile(join(worker.worktreeRoot, binaryPath), workerBytes);
    await writeFile(join(worker.worktreeRoot, "a-clean.txt"), "clean worker\n", "utf8");
    if (laterCleanPath) await writeFile(join(worker.worktreeRoot, laterCleanPath), "late worker\n");
    const candidate = await normalizeCandidate(capture, worker.worktreeRoot, "task-one", "worker result");
    await pinCommit(capture, candidate.commitSha, { type: "worker", taskId: "task-one" });
    const integration = await integrateWave(capture, [{ taskId: "task-one", commitSha: candidate.commitSha }]);
    assert.equal(integration.status, "integrated");
    if (integration.status !== "integrated") throw new Error("setup: expected an integrated wave");
    await writeFile(join(source, binaryPath), Buffer.from([0x09, 0x08]));
    const plan = await planWaveLanding(capture, integration.finalCommitSha, source);
    assert.deepEqual(plan.paths.map(({ path, action }) => [path, action]), [
      ["a-clean.txt", "apply"],
      [binaryPath, "conflict"],
      ...(laterCleanPath ? [[laterCleanPath, "apply"]] : []),
    ].sort(([left], [right]) => left.localeCompare(right)));
    return { source, artifacts, capture, plan };
  } catch (error) {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
    throw error;
  }
}

test("a mixed conflict transaction refuses clean-path drift after staging", async () => {
  const { source, artifacts, capture, plan } = await setupSidecarInstallWave("sidecar-clean-drift", "0-conflict.bin");
  try {
    const cleanPath = join(source, "a-clean.txt");
    const concurrent = Buffer.from("clean base\r\n");
    let cleanHookRan = false;
    let sidecarHookRan = false;
    await assert.rejects(materializeLandingConflicts(capture, plan, "forced subtask task-one", { binarySidecars: true }, {
      beforeCleanInstall: async (path) => {
        assert.equal(path, "a-clean.txt");
        cleanHookRan = true;
        await writeFile(cleanPath, concurrent);
      },
      beforeSidecarInstall: () => { sidecarHookRan = true; },
    }), /Path drift: a-clean\.txt/);
    assert.deepEqual(await readFile(cleanPath), concurrent);
    assert.equal(cleanHookRan, true);
    assert.equal(sidecarHookRan, false, "the refusal must precede all conflict installs");
    assert.deepEqual(await readFile(join(source, "0-conflict.bin")), Buffer.from([0x09, 0x08]));
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

test("mixed rollback preserves an edit to an earlier clean install when a later clean path drifts", async () => {
  // The concurrent CRLF edit must differ from the LF bytes just installed.
  const { source, artifacts, capture, plan } = await setupSidecarInstallWave(
    "sidecar-rollback-drift", "b-conflict.bin", "c-clean.txt", { exactLf: true },
  );
  let sidecarHookRan = false;
  let recoveryDir: string | undefined;
  try {
    const early = join(source, "a-clean.txt");
    const late = join(source, "c-clean.txt");
    const earlyEdit = Buffer.from("clean worker\r\n");
    const lateEdit = Buffer.from("late base\r\n");
    await assert.rejects(materializeLandingConflicts(capture, plan, "forced subtask task-one", { binarySidecars: true }, {
      beforeCleanInstall: async (path) => {
        if (path !== "c-clean.txt") return;
        assert.deepEqual(await readFile(early), Buffer.from("clean worker\n"));
        await writeFile(early, earlyEdit);
        await writeFile(late, lateEdit);
      },
      beforeSidecarInstall: () => { sidecarHookRan = true; },
    }), (error: Error) => {
      assert.match(error.message, /Path drift: c-clean\.txt/);
      assert.match(error.message, /a-clean\.txt: .*Destination changed after install/);
      recoveryDir = /Rollback incomplete; artifacts retained at (.+?): a-clean\.txt:/.exec(error.message)?.[1];
      assert.ok(recoveryDir?.startsWith(join(capture.waveRoot, "conflict-")));
      return true;
    });
    assert.deepEqual(await readFile(early), earlyEdit);
    assert.deepEqual(await readFile(late), lateEdit);
    assert.equal(sidecarHookRan, false, "rollback must not have any conflict output to remove");
    assert.deepEqual(await readFile(join(source, "b-conflict.bin")), Buffer.from([0x09, 0x08]));
    const backups = join(recoveryDir!, "backups");
    const retained = await Promise.all((await readdir(backups)).map((file) => readFile(join(backups, file), "utf8")));
    assert.ok(retained.includes("clean base\n"), "the original content remains available for manual recovery");
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

test("force-merge sidecar install refuses an unsupported atomic link instead of renaming over a free destination", async () => {
  // Deterministic fault-path regression for the removed lstat-then-rename
  // fallback: when the atomic hard-link install fails with an errno meaning
  // the filesystem cannot hard-link (ENOTSUP), the install must fail closed.
  // The destination is free, so the old fallback would have renamed the temp
  // over it; after the refusal it must still not exist, earlier installs must
  // roll back, and no install temp may leak into the target tree.
  const { source, artifacts, capture, plan } = await setupSidecarInstallWave("sidecar-nolink");
  try {
    let destination: string | undefined;
    await assert.rejects(
      materializeLandingConflicts(capture, plan, "forced subtask task-one", { binarySidecars: true }, {
        failSidecarLink: async (sidecarDestination) => {
          destination = sidecarDestination;
          const error = new Error("operation not supported on this filesystem") as NodeJS.ErrnoException;
          error.code = "ENOTSUP";
          throw error;
        },
      }),
      /atomic sidecar install is unsupported on this filesystem/i,
    );
    assert.ok(destination, "the hook observed the chosen sidecar destination");
    // No rename fallback: a free destination must stay free.
    await assert.rejects(access(destination!), "an unsupported atomic link must not be papered over with a rename");
    // The earlier clean install was rolled back …
    assert.equal(await readFile(join(source, "a-clean.txt"), "utf8"), "clean base\n", "earlier installs roll back on an unsupported atomic link");
    // …the conflicted target is untouched …
    assert.deepEqual(await readFile(join(source, "z.bin")), Buffer.from([0x09, 0x08]));
    // …and no same-directory install temp was left behind in the target tree.
    const entries = await readdir(source);
    assert.ok(!entries.some((entry) => entry.startsWith(".pi-review-conflict-")), "no install temp is leaked on an unsupported atomic link");
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

test("force-merge sidecar install failure on an unsupported atomic link preserves an unowned occupant and rolls back", async () => {
  // Same refusal path with a different errno (EPERM) and an unowned file
  // occupying the chosen destination: the occupant must survive byte-for-byte
  // — the refusal happens before any rename could clobber it — while earlier
  // installs roll back and no install temp leaks.
  const { source, artifacts, capture, plan } = await setupSidecarInstallWave("sidecar-nolink-occupied");
  try {
    let destination: string | undefined;
    await assert.rejects(
      materializeLandingConflicts(capture, plan, "forced subtask task-one", { binarySidecars: true }, {
        beforeSidecarInstall: async (sidecarDestination) => {
          // Exclusive create: fails loudly if the destination is not free.
          await writeFile(sidecarDestination, "unowned occupant\n", { flag: "wx" });
        },
        failSidecarLink: async (sidecarDestination) => {
          destination = sidecarDestination;
          const error = new Error("operation not permitted") as NodeJS.ErrnoException;
          error.code = "EPERM";
          throw error;
        },
      }),
      /atomic sidecar install is unsupported on this filesystem/i,
    );
    assert.ok(destination, "the hook observed the chosen sidecar destination");
    // The unowned occupant survives byte-for-byte (rollback never deletes it) …
    assert.equal(await readFile(destination!, "utf8"), "unowned occupant\n", "an unsupported atomic link must not clobber an unowned occupant");
    // …the earlier clean install was rolled back …
    assert.equal(await readFile(join(source, "a-clean.txt"), "utf8"), "clean base\n", "earlier installs roll back on an unsupported atomic link");
    // …the conflicted target is untouched …
    assert.deepEqual(await readFile(join(source, "z.bin")), Buffer.from([0x09, 0x08]));
    // …and no same-directory install temp was left behind in the target tree.
    const entries = await readdir(source);
    assert.ok(!entries.some((entry) => entry.startsWith(".pi-review-conflict-")), "no install temp is leaked on an unsupported atomic link");
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

// Shared fixture for the checkout line-ending regressions: one disposable
// repository configured for a single checkout policy, a base commit, and one
// integrated worker edit. Cleanup is registered on the test, so both temp roots
// are removed on every branch, including a failed setup.
async function setupEolWave(t: TestContext, options: {
  waveId: string;
  taskId: string;
  /** `git config` applied to the source repository before the base commit. */
  config?: Record<string, string>;
  /** Files written to the source repository before the base commit. */
  base: Record<string, string | Buffer>;
  /** `git config --local` applied to the disposable worker worktree only. */
  workerConfig?: Record<string, string>;
  /** Files written to the worker worktree. */
  worker: Record<string, string | Buffer>;
}): Promise<{ source: string; artifacts: string; capture: WaveCaptureResult; finalCommitSha: string }> {
  const { waveId, taskId } = options;
  // Keep scratch shallow: the candidate ref already carries both IDs, and
  // repeating the task ID in the artifact path can overflow Windows ref locks.
  const source = await mkdtemp(join(tmpdir(), "prg-eol-"));
  t.after(() => rm(source, { recursive: true, force: true }));
  const artifacts = await mkdtemp(join(tmpdir(), "prg-eol-a-"));
  t.after(() => rm(artifacts, { recursive: true, force: true }));
  await initRepo(source);
  for (const [key, value] of Object.entries(options.config ?? {})) {
    await execFileAsync("git", ["config", key, value], { cwd: source });
  }
  for (const [path, contents] of Object.entries(options.base)) {
    const file = join(source, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  await execFileAsync("git", ["add", "."], { cwd: source });
  await execFileAsync("git", ["commit", "-qm", "base"], { cwd: source });
  const capture = await captureWaveBase({ cwd: source, maxSnapshotBytes: 1_000_000, artifactDir: artifacts, waveId });
  const worker = await createWorkerWorktree(capture, taskId);
  for (const [key, value] of Object.entries(options.workerConfig ?? {})) {
    await execFileAsync("git", ["config", "--local", key, value], { cwd: worker.worktreeRoot });
  }
  for (const [path, contents] of Object.entries(options.worker)) {
    const file = join(worker.worktreeRoot, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  const candidate = await normalizeCandidate(capture, worker.worktreeRoot, taskId, "worker result");
  await pinCommit(capture, candidate.commitSha, { type: "worker", taskId });
  const integration = await integrateWave(capture, [{ taskId, commitSha: candidate.commitSha }]);
  assert.equal(integration.status, "integrated");
  if (integration.status !== "integrated") throw new Error("setup: expected an integrated wave");
  return { source, artifacts, capture, finalCommitSha: integration.finalCommitSha };
}

/** True when a line feed appears anywhere without a preceding carriage return. */
const hasBareLineFeed = (bytes: Buffer): boolean =>
  [...bytes].some((byte, index) => byte === 0x0a && bytes[index - 1] !== 0x0d);

test("a CRLF checkout conflicts only the overlapping line instead of the whole file", async (t) => {
  const { source, capture, finalCommitSha } = await setupEolWave(t, {
    waveId: "conflict-eol-wave",
    taskId: "task-eol",
    // A checkout that stores LF and works in CRLF — the shape that used to make
    // every line of every touched file look changed.
    config: { "core.autocrlf": "true" },
    base: {
      "untouched.txt": "one\r\ntwo\r\nthree\r\n",
      "clash.txt": "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n",
    },
    worker: {
      "untouched.txt": "one\r\ntwo worker\r\nthree\r\n",
      "clash.txt": "one worker\r\ntwo\r\nthree\r\nfour worker\r\nfive\r\n",
    },
  });

  // The workspace changes the same first line of clash.txt that the worker
  // changed, and does not touch untouched.txt at all. Forced text conversion
  // removes the terminator CR of `\r\r\n` but must retain the literal CR, so
  // the user's side carries a byte that is content, not a line ending.
  await writeFile(join(source, ".git", "info", "attributes"), "clash.txt text eol=crlf\n", "utf8");
  await writeFile(join(source, "clash.txt"), "one user\r\r\ntwo\r\nthree\r\nfour\r\nfive\r\n", "utf8");

  const plan = await planWaveLanding(capture, finalCommitSha, source);
  // A CRLF workspace file whose repository form matches the worker's blob is
  // not a conflict: only the genuinely overlapping edit is.
  assert.deepEqual(plan.conflicts.map((entry) => entry.path), ["clash.txt"]);

  const materialized = await materializeLandingConflicts(capture, plan, "subtask task-eol");
  assert.deepEqual(materialized.paths, ["clash.txt"]);
  assert.deepEqual(materialized.appliedPaths, ["untouched.txt"]);
  assert.equal(await readFile(join(source, "untouched.txt"), "utf8"), "one\r\ntwo worker\r\nthree\r\n");

  const clash = await readFile(join(source, "clash.txt"), "utf8");
  // The conflict block covers only the overlapping first line...
  assert.match(
    clash,
    /<<<<<<< current workspace\r\none user\r\r\n\|\|\|\|\|\|\| subtask base\r\none\r\n=======\r\none worker\r\n>>>>>>> subtask task-eol\r\n/,
  );
  // ...and the worker's other edit merges in outside the markers.
  assert.match(clash.split(">>>>>>> subtask task-eol\r\n")[1] ?? "", /four worker\r\n/);
  assert.deepEqual(await unresolvedConflictMarkers(source, materialized.paths), ["clash.txt"]);

  // Everything that was written keeps the checkout's CRLF form.
  for (const path of ["untouched.txt", "clash.txt"]) {
    const bytes = await readFile(join(source, path));
    assert.ok(bytes.includes(0x0d), `${path} must keep the working-tree line endings`);
    assert.equal(hasBareLineFeed(bytes), false, `${path} must not mix in repository-form line endings`);
  }
  assert.equal(JSON.parse(await readFile(materialized.manifestPath, "utf8")).paths.length, 2);
});

test("CRLF conflicts preserve an unterminated literal CR in both marker paths", async (t) => {
  const paths = ["fallback.txt", "overlap.txt"];
  const base = "first\r\nsecond\r\nthird\r\nfourth\r\nlast\r\n";
  // The user's side ends in an unterminated literal CR, not a line ending.
  const current = base.replace(/last\r\n$/, "last user\r");
  const { source, capture, finalCommitSha } = await setupEolWave(t, {
    waveId: "literal-cr",
    taskId: "task-literal-cr",
    base: {
      ".gitattributes": "*.txt text eol=crlf\n",
      "fallback.txt": base,
      "overlap.txt": base,
    },
    worker: {
      "fallback.txt": base.replace("first", "first worker"),
      "overlap.txt": base.replace("last", "last worker"),
    },
  });

  for (const path of paths) await writeFile(join(source, path), current);
  const plan = await planWaveLanding(capture, finalCommitSha, source);
  assert.deepEqual(plan.conflicts.map((entry) => entry.path), paths);
  const label = "subtask task-literal-cr";
  await materializeLandingConflicts(capture, plan, label);

  // The unterminated CR survives verbatim in both the whole-file fallback block
  // and the overlapping block.
  assert.deepEqual(await readFile(join(source, "fallback.txt")), Buffer.from(
    `<<<<<<< current workspace\r\n${current}\r\n||||||| subtask base\r\n${base}=======\r\n${base.replace("first", "first worker")}>>>>>>> ${label}\r\n`,
  ));
  assert.deepEqual(await readFile(join(source, "overlap.txt")), Buffer.from(
    `first\r\nsecond\r\nthird\r\nfourth\r\n<<<<<<< current workspace\r\nlast user\r\r\n||||||| subtask base\r\nlast\r\n=======\r\nlast worker\r\n>>>>>>> ${label}\r\n`,
  ));
});

test("CRLF auto mode preserves a mixed stored side that Git checks out verbatim", async (t) => {
  const path = "mixed.txt";
  const base = "first\nsecond\nthird\nfourth\nlast\n";
  const mixed = "first worker\r\nsecond worker\nthird\nfourth\nlast\n";
  const { source, capture, finalCommitSha } = await setupEolWave(t, {
    waveId: "mixed-stored-eol",
    taskId: "task-mixed",
    config: { "core.autocrlf": "true" },
    base: { [path]: base },
    // The private worker tree can store bytes that the source's checkout does
    // not normalize again. Pin only this disposable repository's staging rule.
    workerConfig: { "core.autocrlf": "false" },
    worker: { [path]: mixed },
  });

  const stored = await execFileAsync("git", ["show", `${finalCommitSha}:${path}`], { cwd: capture.repositoryPath });
  assert.equal(stored.stdout, mixed);
  await writeFile(join(source, path), base.replace("first\nsecond", "first user\nsecond user"));
  const plan = await planWaveLanding(capture, finalCommitSha, source);
  assert.deepEqual(plan.conflicts.map((item) => item.path), [path]);
  await materializeLandingConflicts(capture, plan, "subtask task-mixed");
  assert.ok((await readFile(join(source, path))).includes(Buffer.from("=======\nfirst worker\r\nsecond worker\n>>>>>>> subtask task-mixed\n")));
});

test("a CRLF checkout installs conflict markers in the checkout's own line endings even when every side is LF", async (t) => {
  const { source, capture, finalCommitSha } = await setupEolWave(t, {
    waveId: "eol-markers",
    taskId: "task-eol-markers",
    config: { "core.autocrlf": "true" },
    base: { "overlap.txt": "one\r\ntwo\r\nthree\r\n" },
    worker: { "overlap.txt": "one\r\ntwo worker\r\nthree\r\n" },
  });

  // Every side reaches the merge as line feeds: the workspace file is written
  // in repository form, so no input needs normalizing and only the checkout's
  // policy can decide how the markers are rendered.
  await writeFile(join(source, "overlap.txt"), "one\r\nuser\r\nthree\r\n", "utf8");
  const plan = await planWaveLanding(capture, finalCommitSha, source);
  assert.deepEqual(plan.conflicts.map((entry) => entry.path), ["overlap.txt"]);
  const materialized = await materializeLandingConflicts(capture, plan, "subtask task-eol-markers");
  assert.deepEqual(materialized.paths, ["overlap.txt"]);

  const installed = await readFile(join(source, "overlap.txt"));
  assert.match(installed.toString("utf8"), /<<<<<<< current workspace/);
  assert.match(installed.toString("utf8"), /user/);
  assert.match(installed.toString("utf8"), /two worker/);
  // No bare line feed anywhere: the whole block, markers included, uses the
  // checkout's line ending.
  assert.equal(hasBareLineFeed(installed), false, "a CRLF checkout must not install LF markers");
  assert.deepEqual(await unresolvedConflictMarkers(source, materialized.paths), ["overlap.txt"]);
});

test("a conflicted .gitattributes lends no rule to the clean paths it governs", async (t) => {
  const { source, capture, finalCommitSha } = await setupEolWave(t, {
    waveId: "conflicted-attrs",
    taskId: "task-conflicted-attrs",
    base: {
      ".gitattributes": "*.txt text eol=crlf\n",
      "clean.txt": "one\r\ntwo\r\nthree\r\n",
    },
    worker: {
      // Both sides only comment on the same CRLF rule, so either disputed
      // version still renders `clean.txt` as CRLF. Only the stored blob's own
      // bytes can answer LF, which is what a rule this transaction does not
      // decide must fall back to.
      ".gitattributes": "*.txt text eol=crlf\n# worker comment\n",
      "clean.txt": "one\ntwo worker\nthree\n",
    },
  });
  // Both sides rewrote the rule file, so its final content is undecided while
  // an unrelated clean file travels in the same transfer.
  await writeFile(join(source, ".gitattributes"), "*.txt text eol=crlf\n# user comment\n", "utf8");
  const plan = await planWaveLanding(capture, finalCommitSha, source);
  assert.deepEqual(plan.conflicts.map((entry) => entry.path), [".gitattributes"]);
  const materialized = await materializeLandingConflicts(capture, plan, "subtask task-conflicted-attrs");
  assert.deepEqual(materialized.appliedPaths, ["clean.txt"]);
  // The clean install keeps the stored blob's exact bytes: an attribute file
  // this transaction does not decide can never lend its rule to a rendering —
  // neither the old rule nor the worker's would have produced these LF bytes.
  assert.deepEqual(await readFile(join(source, "clean.txt")), Buffer.from("one\ntwo worker\nthree\n"));
});

test("a conflicted configured attributes file lends no rule outside its directory", async (t) => {
  const path = "rules/.gitattributes";
  const rule = "*.txt text eol=crlf\n";
  const worker = "one\ntwo worker\nthree\n";
  const { source, capture, finalCommitSha } = await setupEolWave(t, {
    waveId: "conflicted-configured-attrs",
    taskId: "task-conflicted-configured-attrs",
    config: { "core.attributesFile": path, "core.autocrlf": "false" },
    base: { [path]: rule, "clean.txt": "one\ntwo\nthree\n" },
    worker: { [path]: `${rule}# worker comment\n`, "clean.txt": worker },
  });
  await writeFile(join(source, path), `${rule}# user comment\n`);
  const plan = await planWaveLanding(capture, finalCommitSha, source);
  assert.deepEqual(plan.conflicts.map((entry) => entry.path), [path]);
  const materialized = await materializeLandingConflicts(capture, plan, "subtask task-conflicted-configured-attrs");
  assert.deepEqual(materialized.appliedPaths, ["clean.txt"]);
  assert.deepEqual(await readFile(join(source, "clean.txt")), Buffer.from(worker));
});

test("an old configured attributes rule cannot prove a root-level -text result already applied", async (t) => {
  const rules = "rules/.gitattributes";
  const path = "shared.txt";
  const base = "one\ntwo\nthree\n";
  const worker = "one\ntwo shared\nthree\n";
  const { source, capture, finalCommitSha } = await setupEolWave(t, {
    waveId: "configured-stale-rule",
    taskId: "task-configured-stale-rule",
    config: { "core.attributesFile": rules, "core.autocrlf": "false" },
    base: { [rules]: "*.txt text eol=crlf\n", [path]: base },
    worker: { [rules]: "*.txt -text\n", [path]: worker },
  });
  const plan = () => planWaveLanding(capture, finalCommitSha, source);
  const classify = async () => (await plan()).paths.find((entry) => entry.path === path)?.action;

  // The old rule still proves base equality; raw result equality still counts.
  await writeFile(join(source, path), base.replace(/\n/g, "\r\n"));
  assert.equal(await classify(), "apply");
  await writeFile(join(source, path), worker);
  assert.equal(await classify(), "already_applied");

  const concurrent = worker.replace(/\n/g, "\r\n");
  await writeFile(join(source, path), concurrent);
  const conflicted = await plan();
  assert.equal(conflicted.paths.find((entry) => entry.path === rules)?.action, "apply");
  assert.deepEqual(conflicted.conflicts.map((entry) => entry.path), [path]);
  assert.deepEqual(await readFile(join(source, path)), Buffer.from(concurrent));
});

test("landing recognizes a configured attributes file with a custom name", (t) => assertCustomAttributeLanding(t, "direct"));
test("landing recognizes a configured attributes file reached through a directory alias", (t) => assertCustomAttributeLanding(t, "alias"));
test("landing recognizes a new configured attributes file reached through a directory alias", (t) => assertCustomAttributeLanding(t, "new-via-alias"));
test("landing recognizes configured attributes under a new directory reached through an alias", (t) => assertCustomAttributeLanding(t, "new-dir-via-alias"));
test("landing recognizes configured attributes reached through an initially dangling directory alias",
  (t) => assertCustomAttributeLanding(t, "dangling-dir-alias"));
test("landing recognizes configured attributes reached through a directory alias followed by ..",
  { skip: process.platform === "win32" }, (t) => assertCustomAttributeLanding(t, "alias-dotdot"));

async function assertCustomAttributeLanding(t: TestContext,
  mode: "direct" | "alias" | "new-via-alias" | "new-dir-via-alias" | "dangling-dir-alias" | "alias-dotdot"): Promise<void> {
  const dangling = mode === "dangling-dir-alias";
  const createsDirectory = dangling || mode === "new-dir-via-alias";
  const suffix = createsDirectory ? "pending/extra-attrs" : "extra-attrs";
  const rules = `rules/${suffix}`;
  const path = "shared.txt";
  const base = "one\ntwo\nthree\n";
  const worker = "one\ntwo worker\nthree\n";
  const createsRules = mode === "new-via-alias" || createsDirectory;
  const { source, artifacts, capture, finalCommitSha } = await setupEolWave(t, {
    waveId: "custom-configured-attrs",
    taskId: "task-custom-configured-attrs",
    config: { "core.attributesFile": rules, "core.autocrlf": createsRules ? "true" : "false" },
    base: createsRules ? { "rules/keep": "keep\n", [path]: base }
      : { [rules]: "*.txt text eol=crlf\n", [path]: base },
    worker: { [rules]: "*.txt -text\n", [path]: worker },
  });
  if (mode !== "direct") {
    const alias = join(artifacts, "rules-alias");
    const dotdot = mode === "alias-dotdot";
    const target = dotdot ? join(source, "rules", "child")
      : dangling ? dirname(join(source, rules)) : join(source, "rules");
    if (dotdot) await mkdir(target);
    await symlink(target, alias, "junction");
    const configured = dotdot ? `${alias}/../${suffix}` : join(alias, dangling ? "extra-attrs" : suffix);
    await execFileAsync("git", ["config", "core.attributesFile", configured], { cwd: source });
  }
  const readRule = async () => (await execFileAsync("git", ["check-attr", "text", "eol", "--", path], { cwd: source })).stdout;
  if (createsRules) {
    if (createsDirectory) await assert.rejects(access(dirname(join(source, rules))), { code: "ENOENT" });
    await assert.rejects(access(join(source, rules)), { code: "ENOENT" });
    assert.match(await readRule(), /^shared\.txt: eol: unspecified\r?$/m);
  } else {
    assert.match(await readRule(), /^shared\.txt: eol: crlf\r?$/m);
  }
  const destination = join(source, path);
  await writeFile(destination, worker.replace(/\n/g, "\r\n"));
  const conflicted = await planWaveLanding(capture, finalCommitSha, source);
  assert.deepEqual(conflicted.conflicts.map((entry) => entry.path), [path]);

  await writeFile(destination, base.replace(/\n/g, "\r\n"));
  const clean = await planWaveLanding(capture, finalCommitSha, source);
  assert.deepEqual(clean.conflicts, []);
  assert.equal((await executeWaveLanding(clean, capture)).status, "landed");
  assert.match(await readFile(join(source, rules), "utf8"), /^\*\.txt -text\r?\n$/);
  assert.match(await readRule(), /^shared\.txt: text: unset\r?$/m);
  assert.deepEqual(await readFile(destination), Buffer.from(worker));
}

test("landing retries recognize CRLF copies of already-installed attributes", async (t) => {
  for (const rules of [".gitattributes", "extra-attrs"]) {
    const path = "shared.txt";
    const rule = "*.txt text eol=crlf\n";
    const { source, capture, finalCommitSha } = await setupEolWave(t, {
      waveId: "retry-crlf-rules",
      taskId: "task-retry-crlf-rules",
      config: rules === ".gitattributes" ? { "core.autocrlf": "true" }
        : { "core.autocrlf": "true", "core.attributesFile": rules },
      base: { [rules]: `${rule}# base\n`, [path]: "base\n" },
      worker: { [rules]: `${rule}# worker\n`, [path]: "worker\n" },
    });
    const plan = () => planWaveLanding(capture, finalCommitSha, source);
    const initial = await plan();
    assert.deepEqual(initial.conflicts, [], rules);
    assert.equal((await executeWaveLanding(initial, capture)).status, "landed", rules);
    assert.deepEqual(await readFile(join(source, rules)), Buffer.from("*.txt text eol=crlf\r\n# worker\r\n"));
    assert.deepEqual(await readFile(join(source, path)), Buffer.from("worker\r\n"));

    const retry = await plan();
    assert.deepEqual(retry.conflicts, [], rules);
    assert.deepEqual(retry.paths.map(({ action }) => action), ["already_applied", "already_applied"], rules);
    const result = await executeWaveLanding(retry, capture);
    assert.equal(result.status, "landed", rules);
    assert.deepEqual(result.appliedPaths, [], rules);
    assert.deepEqual(result.alreadyAppliedPaths, [rules, path], rules);
  }
});

test("configured attributes with a trailing slash cannot name an incoming regular file",
  { skip: process.platform === "win32" }, async (t) => {
    const path = "shared.txt";
    const rules = "extra-attrs";
    const { source, capture, finalCommitSha } = await setupEolWave(t, {
      waveId: "configured-trailing-slash",
      taskId: "task-configured-trailing-slash",
      config: { "core.attributesFile": `${rules}/`, "core.autocrlf": "true" },
      base: { [path]: "base\n" },
      worker: { [rules]: "*.txt -text\n", [path]: "worker\n" },
    });
    const destination = join(source, path);
    await assert.rejects(access(join(source, rules)), { code: "ENOENT" });
    await writeFile(destination, "worker\r\n");
    const existing = await planWaveLanding(capture, finalCommitSha, source);
    assert.deepEqual(existing.conflicts, []);
    assert.equal(existing.paths.find((entry) => entry.path === path)?.action, "already_applied");

    await writeFile(destination, "base\r\n");
    const clean = await planWaveLanding(capture, finalCommitSha, source);
    assert.deepEqual(clean.conflicts, []);
    assert.equal((await executeWaveLanding(clean, capture)).status, "landed");
    assert.equal((await stat(join(source, rules))).isFile(), true);
    const { stdout } = await execFileAsync("git", ["check-attr", "text", "--", path], { cwd: source });
    assert.match(stdout, /^shared\.txt: text: unspecified\r?$/m);
    assert.deepEqual(await readFile(destination), Buffer.from("worker\r\n"));
  });

test("whole-file conflict markers preserve content that is not valid UTF-8 byte for byte", async (t) => {
  const baseSide = Buffer.from([0xff, 0xfe, 0x0a, 0x62, 0x0a, 0x63, 0x0a, 0x1b, 0x41, 0x0a]);
  // The workspace edits a separated line, so git merge-file merges the two
  // sides cleanly while the landing plan still gates the path as a conflict.
  const workspaceSide = Buffer.from([0xff, 0xf0, 0x0a, 0x62, 0x0a, 0x63, 0x0a, 0x1b, 0x41, 0x0a]);
  const { source, capture, finalCommitSha } = await setupEolWave(t, {
    waveId: "eol-bytes",
    taskId: "task-eol-bytes",
    config: { "core.autocrlf": "false" },
    base: { "notes.bin": baseSide },
    // The worker edits the last line only.
    worker: { "notes.bin": Buffer.from([0xff, 0xfe, 0x0a, 0x62, 0x0a, 0x63, 0x0a, 0x1b, 0x42, 0x0a]) },
  });

  await writeFile(join(source, "notes.bin"), workspaceSide);
  const plan = await planWaveLanding(capture, finalCommitSha, source);
  assert.deepEqual(plan.conflicts.map((entry) => entry.path), ["notes.bin"]);
  const materialized = await materializeLandingConflicts(capture, plan, "subtask task-eol-bytes");
  assert.deepEqual(materialized.paths, ["notes.bin"]);

  const installed = await readFile(join(source, "notes.bin"));
  // The three sides appear verbatim: no replacement character anywhere, and
  // every original byte is still present.
  assert.equal(installed.includes(0xef), false, "invalid UTF-8 must not be re-encoded through a string");
  for (const side of [workspaceSide, baseSide, Buffer.from([0xff, 0xfe, 0x0a, 0x62, 0x0a, 0x63, 0x0a, 0x1b, 0x42, 0x0a])]) {
    assert.ok(installed.includes(side), "each side must appear with its original bytes");
  }
  assert.equal(installed.includes(Buffer.from([0x1b, 0x42])), true);
});

test("force-merge installs a clean blob carrying NUL and bare line feeds byte for byte", async (t) => {
  // A clean (uncontested) worker blob with a NUL byte and bare line feeds, and
  // no carriage return at all: the streaming form must not convert it.
  const cleanBlob = Buffer.from([0x68, 0x00, 0x62, 0x0a, 0x63, 0x0a, 0x64, 0x0a]);
  const { source, capture, finalCommitSha } = await setupEolWave(t, {
    waveId: "force-merge-nul",
    taskId: "task-nul",
    config: { "core.autocrlf": "true" },
    base: { "clash.txt": "one\r\ntwo\r\n", "data.bin": Buffer.from([0x68, 0x00, 0x62, 0x0a, 0x63, 0x0a]) },
    worker: { "clash.txt": "one worker\r\ntwo\r\n", "data.bin": cleanBlob },
  });

  await writeFile(join(source, "clash.txt"), "one user\r\ntwo\r\n", "utf8");
  const plan = await planWaveLanding(capture, finalCommitSha, source);
  assert.deepEqual(plan.conflicts.map((entry) => entry.path), ["clash.txt"]);
  const materialized = await materializeLandingConflicts(capture, plan, "forced subtask task-nul", {
    binarySidecars: true,
    preserveUnrepresentable: true,
  });
  assert.deepEqual(materialized.appliedPaths, ["data.bin"]);
  assert.deepEqual(await readFile(join(source, "data.bin")), cleanBlob,
    "a clean blob Git would not convert must be installed verbatim");
});

test("a new conflicted file follows core.eol for its markers in a text checkout", async (t) => {
  const { source, capture, finalCommitSha } = await setupEolWave(t, {
    waveId: "conflict-eol-new-wave",
    taskId: "task-eol-new",
    // A bare `text` rule with the working-tree ending coming from core.eol.
    config: { "core.autocrlf": "false", "core.eol": "crlf" },
    base: { ".gitattributes": "* text\n", "readme.md": "base\n" },
    worker: { "notes.md": "worker side\n" },
  });

  // The user created the same path independently: an add/add conflict on a path
  // the source index has never held.
  await writeFile(join(source, "notes.md"), "user side\n", "utf8");
  const plan = await planWaveLanding(capture, finalCommitSha, source);
  assert.deepEqual(plan.conflicts.map((entry) => entry.path), ["notes.md"]);

  const materialized = await materializeLandingConflicts(capture, plan, "subtask task-eol-new");
  assert.deepEqual(materialized.paths, ["notes.md"]);
  const bytes = await readFile(join(source, "notes.md"));
  const text = bytes.toString("utf8");
  assert.match(text, /<<<<<<< current workspace/);
  assert.match(text, /user side/);
  assert.match(text, /worker side/);
  // Every line, markers included, uses the checkout's carriage returns.
  assert.equal(hasBareLineFeed(bytes), false, `expected only CRLF line endings, got ${JSON.stringify(text)}`);
  assert.ok(bytes.includes(0x0d));
});

test("a historical CRLF stage-0 blob keeps the user's carriage returns in the markers", async (t) => {
  const { source, artifacts, capture, finalCommitSha } = await setupEolWave(t, {
    waveId: "conflict-eol-stage0-wave",
    taskId: "task-eol-stage0",
    // `input` normalizes on check-in and never converts on checkout, so a side
    // that already carries carriage returns must be preserved as it is.
    config: { "core.autocrlf": "input" },
    base: { "clash.txt": "one\nthree\n" },
    worker: { "clash.txt": "one worker\nthree\n" },
  });

  // The historical state: this path's stage-0 entry itself stores carriage
  // returns, so Git stores the workspace bytes unchanged and would never
  // rewrite the user's line endings.
  const objectFile = join(artifacts, "historical-crlf.bin");
  await writeFile(objectFile, Buffer.from("one\r\nthree\r\n"));
  const crlfOid = (await execFileAsync(
    "git", ["hash-object", "--no-filters", "-w", "--", objectFile],
    { cwd: source, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, encoding: "utf8", timeout: 30_000 },
  )).stdout.trim();
  await execFileAsync("git", ["update-index", "--add", "--cacheinfo", `100644,${crlfOid},clash.txt`], { cwd: source });
  await writeFile(join(source, "clash.txt"), "one user\r\nthree\r\n", "utf8");

  const plan = await planWaveLanding(capture, finalCommitSha, source);
  assert.deepEqual(plan.conflicts.map((entry) => entry.path), ["clash.txt"]);

  const materialized = await materializeLandingConflicts(capture, plan, "subtask task-eol-stage0");
  assert.deepEqual(materialized.paths, ["clash.txt"]);
  const text = await readFile(join(source, "clash.txt"), "utf8");
  // The user's side keeps its carriage returns: the historical stage-0 content
  // blocks the canonical form, exactly as it blocks the classifier.
  assert.match(text, /<<<<<<< current workspace\none user\r\n/);
  assert.match(text, />>>>>>> subtask task-eol-stage0/);
  assert.ok(text.includes("one worker"), "the worker side is still represented");
});
