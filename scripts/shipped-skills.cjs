"use strict";

/*
 * Shipped skill installation.
 *
 * This module owns which skill files are installed where, when a recorded
 * installation is still current, how files are published, when the pre-#151
 * generic copies are removed, and what the completed marker records. The
 * preparation authority supplies only its shared path, marker, and output
 * primitives; it decides when to ask and how a failure stops the launch.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const SKILLS_MARKER_NAME = "skills.json";

/** Skill provisioning manifest: every shipped skill file with its install destination. */
const SKILL_PUBLISH_PLAN = [
  {
    name: "pi-review-gate-orchestrator",
    label: "orchestrator",
    files: [
      { source: ["skills", "pi-review-gate-orchestrator", "SKILL.md"], destination: ["SKILL.md"] },
      { source: ["skills", "pi-review-gate-orchestrator", "references", "recovery.md"], destination: ["references", "recovery.md"] },
    ],
  },
  { name: "pi-review-gate-execution", label: "execution", files: [{ source: ["skills", "pi-review-gate-execution", "SKILL.md"], destination: ["SKILL.md"] }] },
  { name: "pi-review-gate-research", label: "research", files: [{ source: ["skills", "pi-review-gate-research", "SKILL.md"], destination: ["SKILL.md"] }] },
  { name: "pi-review-gate-completion", label: "completion", files: [{ source: ["skills", "pi-review-gate-completion", "SKILL.md"], destination: ["SKILL.md"] }] },
];

const SKILL_PUBLISH_TRANSIENT_ERRNOS = new Set(["EPERM", "EACCES", "EBUSY"]);
const SKILL_PUBLISH_RETRY_ATTEMPTS = 5;
const SKILL_PUBLISH_RETRY_DELAY_MS = 50;

const skillPublishSleepSignal = new Int32Array(new SharedArrayBuffer(4));

/**
 * One-time migration manifest for the pre-#151 generic install locations. The
 * installed file is compared against the EXPECTED HISTORICAL BYTES by digest;
 * anything else is preserved untouched. `renames` is documentary only.
 */
const SKILL_MIGRATION_PLAN = [
  {
    installed: ["orchestrator", "SKILL.md"],
    source: ["skills", "pi-review-gate-orchestrator", "SKILL.md"],
    historicalSha256: "4dadaf85c56070a4e7026d90b8ebb786968435f0d412c312eff2ef5b1898934f",
    renames: [
      ["name: orchestrator", "name: pi-review-gate-orchestrator"],
      ["../execution/SKILL.md", "../pi-review-gate-execution/SKILL.md"],
      ["../research/SKILL.md", "../pi-review-gate-research/SKILL.md"],
    ],
  },
  {
    installed: ["orchestrator", "references", "recovery.md"],
    source: ["skills", "pi-review-gate-orchestrator", "references", "recovery.md"],
    historicalSha256: "59ffd05775dcdbdce75d329aeee53b5d792c7c8153000ca9058c4ea19bff7400",
    renames: [],
    pairedWith: ["orchestrator", "SKILL.md"],
  },
  {
    installed: ["execution", "SKILL.md"],
    source: ["skills", "pi-review-gate-execution", "SKILL.md"],
    historicalSha256: "d01c322f83c3b246d910aaa57f84ca8e5700a7e9f4dc8c8009491d304436b298",
    renames: [["name: execution", "name: pi-review-gate-execution"]],
  },
  {
    installed: ["research", "SKILL.md"],
    source: ["skills", "pi-review-gate-research", "SKILL.md"],
    historicalSha256: "b50bb6eaa013ba36952d5d6663cb7b278c86d18daa6117b7c0c0cb9f61eeb4d8",
    renames: [["name: research", "name: pi-review-gate-research"]],
  },
];

/**
 * The metadata that identifies an installed file, in record order. Recording,
 * marker validation, and the readiness check all read this list.
 */
const INSTALLED_FILE_STAT_FIELDS = ["size", "mtimeNs", "ino"];

function isUsableRegularFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isDirectory(candidate) {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Move a staged file into place with rename-replace, retrying only the transient
 * Windows rename-contention errnos while the destination is not a directory.
 * POSIX rename(2) has no sharing violations, so no retry happens off win32.
 */
function renameIntoPlaceWithContentionRetry(rename, options = {}) {
  const attempts = options.attempts ?? SKILL_PUBLISH_RETRY_ATTEMPTS;
  const delayMs = options.delayMs ?? SKILL_PUBLISH_RETRY_DELAY_MS;
  const sleepFor = options.sleep ?? ((ms) => {
    Atomics.wait(skillPublishSleepSignal, 0, 0, ms);
  });
  const platform = options.platform ?? process.platform;
  const destinationOccupiedByDirectory = options.isDirectory
    ?? (options.destination === undefined
      ? () => false
      : () => isDirectory(options.destination));
  let lastError = null;
  for (let attempt = 1; ; attempt += 1) {
    try {
      rename();
      return { published: true, attempts: attempt, lastError: attempt > 1 ? lastError : null };
    } catch (error) {
      lastError = error;
      const code = error && typeof error === "object" ? error.code : undefined;
      const retriable = attempt < attempts
        && platform === "win32"
        && typeof code === "string"
        && SKILL_PUBLISH_TRANSIENT_ERRNOS.has(code)
        && !destinationOccupiedByDirectory();
      if (!retriable) return { published: false, attempts: attempt, lastError };
      sleepFor(delayMs);
    }
  }
}

function createShippedSkills({
  APPLICATION_SCHEMA,
  applicationStateRoot,
  isPlainObject,
  isPositiveIntegerString,
  isSafeAbsolutePath,
  joinForPlatform,
  note,
  readMarker,
  removeQuietly,
  writeMarker,
}) {
  /**
   * Publish one shipped skill file atomically: stage complete bytes in a private
   * temporary file inside the destination directory, then move it into place with
   * one atomic rename. Readers never observe a missing or partial file, concurrent
   * launches cannot fail over each other, and a destination directory is rejected
   * instead of published into.
   */
  function publishSkillFile(skillSource, skillDestination) {
    const dir = path.dirname(skillDestination);
    const tmp = path.join(dir, `.skill-publish.${crypto.randomBytes(8).toString("hex")}`);
    let fd;
    try {
      fd = fs.openSync(tmp, "wx", 0o644);
    } catch {
      note(`pi-review-gate: could not create a temporary file in ${dir} (permission denied?); the skill file cannot be published to ${skillDestination}\n`);
      return false;
    }
    try {
      fs.writeFileSync(fd, fs.readFileSync(skillSource));
    } catch {
      fs.closeSync(fd);
      removeQuietly(tmp);
      note(`pi-review-gate: could not stage ${skillSource} for publication to ${skillDestination} (disk full?)\n`);
      return false;
    }
    fs.closeSync(fd);
    try {
      fs.chmodSync(tmp, 0o644);
    } catch {
      removeQuietly(tmp);
      note(`pi-review-gate: could not set permissions on the staged skill file in ${dir}; refusing to continue\n`);
      return false;
    }
    const outcome = renameIntoPlaceWithContentionRetry(
      () => fs.renameSync(tmp, skillDestination),
      { destination: skillDestination },
    );
    if (outcome.published) {
      if (outcome.attempts > 1) {
        note(`pi-review-gate: publishing the skill file to ${skillDestination} was contended (${outcome.lastError.code}: ${outcome.lastError.message}); published whole after ${outcome.attempts} attempts\n`);
      }
      return true;
    }
    removeQuietly(tmp);
    if (isDirectory(skillDestination)) {
      note(`pi-review-gate: ${skillDestination} exists but is not a replaceable regular file (a directory appeared there?); move or rename that path and re-run the launcher\n`);
    } else {
      const detail = outcome.lastError && typeof outcome.lastError === "object" && outcome.lastError.code
        ? ` (${outcome.lastError.code}: ${outcome.lastError.message})`
        : "";
      note(`pi-review-gate: unexpected failure publishing the skill file to ${skillDestination}${detail}; re-run the launcher\n`);
    }
    return false;
  }

  /** Refresh a shipped skill file only when the installed file is missing or differs from the source. */
  function refreshSkillFile(skillSource, skillDestination) {
    try {
      const installed = fs.readFileSync(skillDestination);
      if (installed.equals(fs.readFileSync(skillSource))) return true;
    } catch {
      // Missing or unreadable destination: republish below.
    }
    return publishSkillFile(skillSource, skillDestination);
  }

  /**
   * Delete proven unmodified package-owned copies at the prior generic locations.
   * Only an exact historical digest match is removed; anything else — modified or
   * user-owned content, a directory, a dangling symlink, anything unreadable — is
   * preserved. Best effort and fail-safe.
   */
  function migrateGenericSkillFiles(homeDir, platform = process.platform) {
    const provenRemovals = new Set();
    const skillsRoot = joinForPlatform(platform, homeDir, ".agents", "skills");
    const dirnameFor = platform === "win32" ? path.win32.dirname : path.posix.dirname;
    for (const entry of SKILL_MIGRATION_PLAN) {
      const installedPath = joinForPlatform(platform, homeDir, ".agents", "skills", ...entry.installed);
      let probe = installedPath;
      let aliased = false;
      while (probe.length > skillsRoot.length) {
        let stats;
        try {
          stats = fs.lstatSync(probe);
        } catch {
          aliased = true;
          break;
        }
        if (stats.isSymbolicLink()) {
          aliased = true;
          break;
        }
        probe = dirnameFor(probe);
      }
      if (aliased) continue;
      if (entry.pairedWith) {
        const pairedPath = joinForPlatform(platform, homeDir, ".agents", "skills", ...entry.pairedWith);
        if (!provenRemovals.has(pairedPath)) continue;
      }
      let installed;
      try {
        installed = fs.readFileSync(installedPath);
      } catch {
        continue;
      }
      let matchesRecordedIdentity = false;
      try {
        matchesRecordedIdentity =
          crypto.createHash("sha256").update(installed).digest("hex") === entry.historicalSha256;
      } catch {
        matchesRecordedIdentity = false;
      }
      if (matchesRecordedIdentity) {
        removeQuietly(installedPath);
        if (!fs.existsSync(installedPath)) {
          provenRemovals.add(installedPath);
          note(`pi-review-gate: removed the unmodified prior copy at ${installedPath} (the shipped skills are now provisioned under the pi-review-gate- namespace)\n`);
        }
      }
    }
  }

  /**
   * The one resolved destination plan for a home: every manifest file, in
   * publication order, plus one launch entry per shipped skill. Readiness,
   * publication, the marker, and the returned skill paths all use it.
   */
  function resolveInstallationPlan(homeDir, platform) {
    const files = [];
    const skills = [];
    for (const skill of SKILL_PUBLISH_PLAN) {
      const skillDir = joinForPlatform(platform, homeDir, ".agents", "skills", skill.name);
      for (const file of skill.files) {
        files.push({ source: file.source, destination: joinForPlatform(platform, skillDir, ...file.destination) });
      }
      skills.push({ label: skill.label, path: joinForPlatform(platform, skillDir, "SKILL.md") });
    }
    return { files, skills };
  }

  /** Stat one installed file; null when it is not a regular file. Throws when it cannot be read. */
  function statInstalledFile(destination) {
    const stats = fs.lstatSync(destination, { bigint: true });
    return stats.isFile() && !stats.isSymbolicLink() ? stats : null;
  }

  function installedFileRecord(destination, stats) {
    const record = { destination };
    for (const field of INSTALLED_FILE_STAT_FIELDS) record[field] = stats[field].toString();
    return record;
  }

  function validInstalledFileRecord(record) {
    return isPlainObject(record)
      && isSafeAbsolutePath(record.destination)
      && INSTALLED_FILE_STAT_FIELDS.every((field) => isPositiveIntegerString(record[field]));
  }

  function installedFileMatches(record) {
    try {
      const stats = statInstalledFile(record.destination);
      return stats !== null
        && INSTALLED_FILE_STAT_FIELDS.every((field) => stats[field].toString() === record[field]);
    } catch {
      return false;
    }
  }

  function validateSkillsMarker(marker) {
    return isPlainObject(marker)
      && marker.schema === APPLICATION_SCHEMA
      && typeof marker.applicationIdentity === "string"
      && Array.isArray(marker.files)
      && marker.files.every(validInstalledFileRecord);
  }

  /**
   * Readiness is judged against THIS invocation's complete destination plan:
   * the marker must describe exactly the files this launch would publish (same
   * HOME, every manifest entry, in order). A marker from a previous HOME, or an
   * empty/partial file list, is never accepted as ready.
   */
  function installationIsCurrent(stateRoot, applicationIdentity, plan) {
    const marker = readMarker(stateRoot, SKILLS_MARKER_NAME, validateSkillsMarker);
    return marker !== null
      && marker.applicationIdentity === applicationIdentity
      && marker.files.length === plan.files.length
      && marker.files.every((file, index) => file.destination === plan.files[index].destination)
      && marker.files.every(installedFileMatches);
  }

  /** Publish one planned file and describe what is now installed there. */
  function installFile({ source, destination }) {
    try {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
    } catch {
      return { ok: false, error: `could not create the skill directory ${path.dirname(destination)} (permission denied?)` };
    }
    if (!refreshSkillFile(source, destination)) {
      return { ok: false, error: `could not refresh the shipped skill file at ${destination}; re-run the launcher` };
    }
    const stats = statInstalledFile(destination);
    if (stats === null) {
      return { ok: false, error: `the published skill file at ${destination} is not a regular file` };
    }
    return { ok: true, record: installedFileRecord(destination, stats) };
  }

  /**
   * Ensure every shipped skill file is installed and current. A completed marker
   * keyed to the application identity (source digest for a checkout, exact package
   * version for an installed package) plus each destination's recorded metadata
   * makes a current start perform no copy, no comparison, and no source read.
   */
  function ensureShippedSkills(options) {
    const stateRoot = options.stateRoot || applicationStateRoot(options.agentDir);
    const platform = options.platform || process.platform;
    const { applicationIdentity, homeDir } = options;
    const plan = resolveInstallationPlan(homeDir, platform);
    if (installationIsCurrent(stateRoot, applicationIdentity, plan)) {
      return { ok: true, published: false, skills: plan.skills };
    }
    const packageRoot = path.resolve(options.packageRoot);
    const publications = plan.files.map((file) => ({
      source: joinForPlatform(platform, packageRoot, ...file.source),
      destination: file.destination,
    }));
    // Fail closed before any publication when a packaged skill file is missing.
    const missing = publications.find(({ source }) => !isUsableRegularFile(source));
    if (missing) return { ok: false, error: `packaged skill file is missing: ${missing.source}` };
    const recorded = [];
    for (const publication of publications) {
      const installed = installFile(publication);
      if (!installed.ok) return installed;
      recorded.push(installed.record);
    }
    // Only after every namespaced skill published successfully: ownership-safe
    // migration of the pre-#151 generic locations (best effort, fail-safe).
    migrateGenericSkillFiles(homeDir, platform);
    try {
      writeMarker(stateRoot, SKILLS_MARKER_NAME, {
        schema: APPLICATION_SCHEMA,
        applicationIdentity,
        files: recorded,
        installed: plan.skills,
        publishedAt: new Date().toISOString(),
      });
    } catch {
      // A marker that cannot be written simply means the next preparation
      // revalidates byte-for-byte; the published files are still correct.
    }
    return { ok: true, published: true, skills: plan.skills };
  }

  return { ensureShippedSkills, migrateGenericSkillFiles, publishSkillFile, refreshSkillFile };
}

module.exports = {
  SKILLS_MARKER_NAME,
  SKILL_MIGRATION_PLAN,
  SKILL_PUBLISH_PLAN,
  SKILL_PUBLISH_RETRY_ATTEMPTS,
  SKILL_PUBLISH_RETRY_DELAY_MS,
  createShippedSkills,
  renameIntoPlaceWithContentionRetry,
};
