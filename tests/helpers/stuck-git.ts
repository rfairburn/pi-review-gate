import { ChildProcess, execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { TestContext } from "node:test";

/**
 * Hang every `git` whose arguments contain `words` in a row. With `stuck`, killing it is
 * accepted but has no effect, and only the settlement bound is shortened; its
 * real length is returned for the caller to assert. With
 * `flood`, the child first exceeds every output limit, so `execFile` kills it.
 * `release` lets later Git commands run normally.
 */
export async function hangGit(t: TestContext, base: string, words: string, stuck: boolean, flood = false, boundMs = 30): Promise<{ pids: () => Promise<number[]>; bounds: number[]; release: () => void }> {
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const bin = await mkdtemp(join(base, "bin-")), log = join(bin, "pids");
  await writeFile(join(bin, "git"), [
    "#!/bin/sh",
    `case " $* " in *' ${words} '*) echo $$ >> '${log}'; ${flood ? "head -c 70000000 /dev/zero; " : ""}exec sleep 25;; esac`,
    `exec '${real}' "$@"`,
  ].join("\n"));
  await chmod(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path ?? ""}`;
  const pids = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
  const release = () => { process.env.PATH = path; };
  t.after(async () => {
    release();
    for (const pid of await pids()) { try { process.kill(pid, "SIGKILL"); } catch { /* already reaped */ } }
  });
  const bounds: number[] = [];
  if (stuck) {
    const kill = ChildProcess.prototype.kill;
    t.mock.method(ChildProcess.prototype, "kill", function (this: ChildProcess, signal?: NodeJS.Signals) {
      if (!` ${this.spawnargs.join(" ")} `.includes(` ${words} `)) return kill.call(this, signal);
      Object.assign(this, { killed: true });
      return true;
    });
    const timeout = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", ((run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (ms === 30_000 || !run.toString().includes("killedChildUnconfirmed")) return timeout(run, ms, ...args);
      bounds.push(ms ?? 0);
      return timeout(run, boundMs, ...args);
    }) as typeof setTimeout);
  }
  return { pids, bounds, release };
}
