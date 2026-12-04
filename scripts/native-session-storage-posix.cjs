"use strict";

const fs = require("node:fs");
const path = require("node:path").posix;

const failure = () => new Error("the missing Pi session directory could not be prepared safely");

function directory(at) {
  const stat = fs.lstatSync(at, { bigint: true });
  if (!stat.isDirectory() || stat.ino <= 0n) throw failure();
  return stat;
}

function same(a, b) {
  return a.ino === b.ino && a.dev === b.dev;
}

function missing(error) {
  return error?.code === "ENOENT";
}

function verify(at, identity) {
  if (!same(directory(at), identity)) throw failure();
}

function syncOwnedParent() {
  try {
    const fd = fs.openSync(".", fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch {
    // As with sidecar publication, directory fsync is best-effort.
  }
}

/**
 * Only run in a disposable child. The kernel's cwd retains the directory
 * object even when an ancestor is renamed. Every mkdir takes a single relative
 * name, never a pathname through any checked ancestor. chdir may follow a
 * concurrent replacement, but its resulting identity must match the observed
 * no-follow entry before the child can perform any mkdir in it.
 */
function prepareInDedicatedChild(target) {
  if (typeof target !== "string" || !target.startsWith("/") || path.resolve(target) !== target
    || target.length > 4096 || /[\x00-\x1f\x7f]/u.test(target)) throw failure();
  let absolute = target;
  if (process.platform === "darwin") {
    const alias = /^\/(?:tmp|var)(?=\/|$)/u.exec(target)?.[0];
    if (alias && fs.realpathSync(alias) === `/private${alias}`) absolute = `/private${target}`;
  }

  process.chdir("/");
  const chain = [{ at: "/", identity: directory(".") }];
  const verifyChain = () => {
    for (const { at, identity } of chain) verify(at, identity);
    verify(".", chain.at(-1).identity);
  };
  for (const name of absolute.split("/").filter(Boolean)) {
    const at = path.join(chain.at(-1).at, name);
    let child;
    try {
      child = directory(name);
    } catch (error) {
      if (!missing(error)) throw error;
      verifyChain();
      try {
        fs.mkdirSync(name, { mode: 0o700 });
        syncOwnedParent();
      } catch (mkdirError) {
        if (mkdirError?.code !== "EEXIST") throw mkdirError;
      }
      child = directory(name);
    }
    process.chdir(name);
    verify(".", child);
    chain.push({ at, identity: child });
    verifyChain();
  }
  if (target !== absolute && fs.realpathSync(target) !== absolute) throw failure();
}

if (require.main === module) {
  try {
    if (process.platform !== "linux" && process.platform !== "darwin") throw failure();
    prepareInDedicatedChild(JSON.parse(fs.readFileSync(0, "utf8")));
  } catch {
    process.exitCode = 1;
  }
}

module.exports = { prepareInDedicatedChild };
