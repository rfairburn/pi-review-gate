"use strict";

/*
 * Application source input identity for development checkouts.
 *
 * The preparation authority injects the shared schema, path limit, predicates,
 * and application-build engine. This module therefore owns the input traversal
 * and identity algorithm without duplicating that shared policy or creating a
 * module cycle.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MAX_INPUT_FILES = 50_000;
const MAX_INPUT_BYTES = 512 * 1024 * 1024;
const MAX_INPUT_METADATA_BYTES = 8 * 1024 * 1024;
const INPUT_SCAN_TIMEOUT_MS = 20_000;
const INPUT_HASH_CHUNK_BYTES = 64 * 1024;

function createApplicationInput({
  APPLICATION_SCHEMA,
  MAX_INPUT_PATH_LENGTH,
  isPlainObject,
  isPositiveIntegerString,
  build,
}) {
  /**
   * The stat fields a source index records for each application input, in record
   * order, with their encoding. Recording, validation, and the metadata check all
   * read these lists. Files also record their size.
   */
  const INPUT_DIRECTORY_STAT_FIELDS = [
    ["mtimeNs", (stats) => stats.mtimeNs.toString()],
    ["ctimeNs", (stats) => stats.ctimeNs.toString()],
    ["ino", (stats, identity = stats) => identity.ino.toString()],
    ["dev", (stats) => stats.dev.toString()],
    ["mode", (stats) => Number(stats.mode & 0o777n).toString()],
  ];
  const INPUT_FILE_STAT_FIELDS = [
    ["size", (stats) => stats.size.toString()],
    ...INPUT_DIRECTORY_STAT_FIELDS,
  ];

  function inputStatRecord(relative, stats, fields, identity = stats) {
    const record = { path: relative };
    for (const [name, encode] of fields) record[name] = encode(stats, identity);
    return record;
  }

  function validInputStatRecord(entry, fields) {
    return isPlainObject(entry) && validIndexPath(entry.path)
      && fields.every(([name]) => isPositiveIntegerString(entry[name]));
  }

  function inputStatsMatch(stats, entry, fields) {
    return fields.every(([name, encode]) => encode(stats) === entry[name]);
  }

  /**
   * Walk exactly the application inputs once, bounded, and return both the
   * metadata index (for cheap later change detection) and a content digest (to
   * tell a real edit from a metadata-only touch). Symlinks and special files are
   * refused.
   */
  function computeInputIdentity(packageRoot, testHooks) {
    const root = path.resolve(packageRoot);
    const startedAt = Date.now();
    const budget = { files: 0, bytes: 0, entries: 0, metadataBytes: 0, startedAt };
    const files = [];
    const directories = [];
    const entries = [];

    const checkBounds = () => {
      if (Date.now() - startedAt > INPUT_SCAN_TIMEOUT_MS) throw new Error("application input scan exceeded its elapsed deadline");
      if (budget.files > MAX_INPUT_FILES || budget.entries > MAX_INPUT_FILES) throw new Error("application input file limit exceeded");
      if (budget.bytes > MAX_INPUT_BYTES) throw new Error("application input byte limit exceeded");
      if (budget.metadataBytes > MAX_INPUT_METADATA_BYTES) throw new Error("application input metadata limit exceeded");
    };
    const addEntry = (entry) => {
      budget.metadataBytes += Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
      checkBounds();
      entries.push(entry);
    };

    const hashFile = (file, relative) => {
      checkBounds();
      const before = build.lstatRegularFile(file);
      if (before.size > BigInt(MAX_INPUT_BYTES - budget.bytes)) throw new Error("application input byte limit exceeded");
      budget.files += 1;
      checkBounds();
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino
          || opened.size !== before.size || opened.mtimeNs !== before.mtimeNs) {
          throw new Error("application input changed before it was read");
        }
        const hash = crypto.createHash("sha256");
        const chunk = Buffer.alloc(INPUT_HASH_CHUNK_BYTES);
        let position = 0;
        for (;;) {
          checkBounds();
          const read = fs.readSync(fd, chunk, 0, chunk.length, position);
          if (read === 0) break;
          budget.bytes += read;
          checkBounds();
          hash.update(chunk.subarray(0, read));
          position += read;
        }
        const after = fs.fstatSync(fd, { bigint: true });
        if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs) {
          throw new Error("application input changed while it was read");
        }
        files.push(inputStatRecord(relative, before, INPUT_FILE_STAT_FIELDS));
        // Executable bits are part of the staged input identity: staging preserves
        // them, so a chmod-only change must produce a new generation rather than a
        // touch-only reuse of the previous staged modes.
        addEntry({
          path: relative,
          type: "file",
          size: before.size.toString(),
          mode: Number(before.mode & 0o111n).toString(),
          digest: hash.digest("hex"),
        });
      } finally {
        fs.closeSync(fd);
      }
    };

    const visit = (directory, relative, depth) => {
      if (depth > build.MAX_SOURCE_DEPTH) throw new Error("application input depth limit exceeded");
      checkBounds();
      const before = build.identityOfDirectory(directory);
      const stats = fs.lstatSync(directory, { bigint: true });
      // Keep the inode observed before the visit, not the later directory stat's.
      directories.push(inputStatRecord(relative, stats, INPUT_DIRECTORY_STAT_FIELDS, before));
      addEntry({ path: relative, type: "dir" });
      let handle;
      try {
        handle = fs.opendirSync(directory);
        if (!build.sameDirectoryIdentity(directory, before)) throw new Error("application input directory changed during the scan");
        for (;;) {
          checkBounds();
          const entry = handle.readSync();
          if (!entry) break;
          budget.entries += 1;
          checkBounds();
          if (entry.name.includes("\\")) throw new Error("application input contains a non-portable path");
          const child = path.join(directory, entry.name);
          const childRelative = `${relative}/${entry.name}`;
          if (childRelative.length > MAX_INPUT_PATH_LENGTH) throw new Error("application input path limit exceeded");
          const childStats = fs.lstatSync(child, { bigint: true });
          if (!build.sameDirectoryIdentity(directory, before)) throw new Error("application input directory changed during the scan");
          if (childStats.isSymbolicLink()) throw new Error("application input tree contains a symlink");
          if (childStats.isDirectory()) visit(child, childRelative, depth + 1);
          else if (childStats.isFile()) hashFile(child, childRelative);
          else throw new Error("application input tree contains a special file");
        }
        const after = fs.lstatSync(directory, { bigint: true });
        if (after.mtimeNs !== stats.mtimeNs || !build.sameDirectoryIdentity(directory, before)) {
          throw new Error("application input directory changed during the scan");
        }
        if (typeof testHooks?.afterInputDirectory === "function") testHooks.afterInputDirectory(directory);
      } finally {
        if (handle) {
          try { handle.closeSync(); } catch { /* already closed */ }
        }
      }
    };

    for (const name of build.SOURCE_INPUT_FILES) hashFile(path.join(root, name), name);
    for (const name of build.SOURCE_INPUT_TREES) visit(path.join(root, name), name, 0);
    entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    const digest = crypto.createHash("sha256")
      .update(JSON.stringify({ schema: APPLICATION_SCHEMA, entries }))
      .digest("hex");
    files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    directories.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    return { digest, files, directories, fileCount: budget.files, byteCount: budget.bytes };
  }

  /**
   * A recorded application-input path is always a simple relative path inside the
   * package root: no absolute form, no `..` segment, no separator/control trick,
   * and no Windows backslash. Validating the recorded path before touching the
   * filesystem keeps a marker from steering a stat outside the package.
   */
  function validIndexPath(value) {
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_INPUT_PATH_LENGTH) return false;
    if (value.startsWith("/") || value.includes("\\") || /[\u0000-\u001f\u007f]/u.test(value)) return false;
    const segments = value.split("/");
    return !segments.some((segment) => segment.length === 0 || segment === "." || segment === "..");
  }

  function validateInputIndex(index) {
    if (!isPlainObject(index) || !Array.isArray(index.files) || !Array.isArray(index.directories)) return false;
    if (index.files.length > MAX_INPUT_FILES || index.directories.length > MAX_INPUT_FILES) return false;
    for (const entry of index.files) {
      if (!validInputStatRecord(entry, INPUT_FILE_STAT_FIELDS)) return false;
    }
    for (const entry of index.directories) {
      if (!validInputStatRecord(entry, INPUT_DIRECTORY_STAT_FIELDS)) return false;
    }
    return true;
  }

  /**
   * Stat only the paths the marker already names. Additions and deletions show up
   * as a changed directory timestamp; edits, touches, permission changes, and
   * same-size rewrites (which still change the inode change time) show up in the
   * recorded file metadata. This stays O(application inputs) with no traversal and
   * no content read; only a metadata change is worth the small input checksum.
   */
  function inputMetadataIsUnchanged(packageRoot, index) {
    if (!validateInputIndex(index)) return false;
    const root = path.resolve(packageRoot);
    for (const entry of index.files) {
      let stats;
      try {
        stats = fs.lstatSync(path.join(root, entry.path), { bigint: true });
      } catch {
        return false;
      }
      if (!stats.isFile() || stats.isSymbolicLink()) return false;
      if (!inputStatsMatch(stats, entry, INPUT_FILE_STAT_FIELDS)) return false;
    }
    for (const entry of index.directories) {
      let stats;
      try {
        stats = fs.lstatSync(path.join(root, entry.path), { bigint: true });
      } catch {
        return false;
      }
      if (!stats.isDirectory() || stats.isSymbolicLink()) return false;
      if (!inputStatsMatch(stats, entry, INPUT_DIRECTORY_STAT_FIELDS)) return false;
    }
    return true;
  }

  return { computeInputIdentity, validateInputIndex, inputMetadataIsUnchanged };
}

module.exports = { createApplicationInput };
