import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createEvidenceState, extractCandidatePaths, isWriteObservation, recordObservedToolEventEvidence,
  restoreEvidenceState, serializeEvidenceState } from "../src/evidence";
import { shellWrites } from "../src/review-invocation";

function expectAll(rows: string[][], quiet: boolean): void {
  for (const [toolName, command] of rows) {
    const { paths, riskSignals } = extractCandidatePaths(toolName!, { command });
    assert.equal(isWriteObservation({ toolName: toolName!, phase: "tool_call", candidatePaths: paths.map(p => p.path), riskSignals }),
      !quiet, command);
  }
}

test("the original composite rg pipelines are read-only", () => {
  expectAll([
    ["Bash", "rg --glob '!.cache' -n 'a|b' src/{a,b}.ts | head -28; rg -n 'x|y' src/y.ts | head -18"],
    ["bash", "rg --glob '!.cache' -n 'a|b' src/{a,b}.ts scripts/a.cjs | head -28; rg -n 'x|y' src/y.ts | head -18"],
    ["Bash", "rg --glob '!.cache/**' -n 'a|b' src/{a,b}.ts scripts/a.cjs | head -28\nrg -n 'x|y' src/y.ts | head -18"],
    ["bash", "rg --glob='!.generated' -n \"a|b\" src/{a,b}.ts | head -n 28"],
  ], true);
});


test("no write indication from ambiguity, discard, dry runs or quoted examples", () => {
  expectAll([
    "[[ a > b ]]", "echo $((1 > 2))", "find . -name '-delete'",
    "gh pr checks 1191 --watch", "unknown --something", "npm run build", "python script.py",
    'bash -c "$UNKNOWN_COMMAND"', "echo 'touch file'", 'echo "foo > bar"', "rg 'rm -rf' src",
    "cat <<EOF\ntouch file\nEOF", "git clean -fn", "git apply --check x", "git diff -- --output=file",
    "echo > /dev/null", "echo >> '/dev/null'", "echo 2>/dev/null", "echo &>/dev/null",
    "echo >/dev/null 2>&1", "echo 2>&1", "cat input | tee /dev/null", "cat >",
    "notbash -c 'touch file'", "echo rm file", "echo 'x' # > file", "rm --help",
  ].map(command => ["bash", command]), true);
  expectAll([["PowerShell", "'Set-Content' 'example'"], ["PowerShell", "echo x > $null"], ["PowerShell", "echo x > NUL"],
    ["PowerShell", "Remove-Item file -WhatIf"], ["PowerShell", "cmd.exe /d /c 'echo x > NUL'"]], true);
});

test("positive rules include composites, outputs, direct mutations and in-place edits", () => {
  expectAll([
    "echo x > out", "cmd 2>error", "echo x &>out", "unknown > /dev/null.log",
    "echo x >out 2>/dev/null", "echo >/dev/null; touch file", "echo x | tee -a /dev/null out",
    "mkdir -p out", "rm file", "mv a b", "cp a b", "sed -i 's/a/b/' f", "sort -o out in",
    "find . -name '*.tmp' -delete", "git apply patch", "git clean -fd", "git restore file",
    "git --no-pager log --output=../history", "rg x | head; echo done > out",
  ].map(command => ["Bash", command]), false);
  for (const toolName of ["Write", "Edit", "MultiEdit", "NotebookEdit", "ApplyPatch"]) {
    assert.ok(isWriteObservation({ phase: "tool_call", toolName, candidatePaths: [], riskSignals: [] }));
  }
  for (const name of ["Set-Content", "Add-Content", "Out-File", "Remove-Item", "New-Item", "Copy-Item", "Move-Item"]) {
    assert.ok(shellWrites(name + " file other", true).length, name);
  }
});

test("cd && rebases only subsequent relative writes in the same shell", () => {
  const targets = (command: string, windows = false) => shellWrites(command, windows).map(write => write.target);
  assert.deepEqual(targets('cd src && echo "updated" > index.ts'), [join("src", "index.ts")]);
  assert.deepEqual(targets("touch before; cd 'two words' && cd src && echo ok | tee out && touch /absolute"),
    ["before", join("two words", "src", "out"), "/absolute"]);
  assert.deepEqual(targets("(cd ../outside && touch file); touch here"), [join("..", "outside", "file"), "here"]);
  assert.deepEqual(targets("cd src && sleep 1 & touch out"), ["out"]);
  assert.deepEqual(targets("cd src && touch a; cd sub && touch b & touch c"),
    [join("src", "a"), undefined, undefined]);
  assert.deepEqual(targets("cd src &&\n echo updated > index.ts"), [join("src", "index.ts")]);
  for (const command of [
    "cd missing && true; echo x > index.ts", "cd missing && true\necho x > index.ts",
    "cd src && make || echo failed > log", "cd src && true; touch c", "echo x | cd src && touch a",
  ]) {
    assert.deepEqual(targets(command), [undefined], command);
    expectAll([["bash", command]], false);
  }
  assert.deepEqual(targets("sh -c 'cd src && git -C sub diff --output=log'"), [join("src", "sub", "log")]);
  assert.deepEqual(targets("cd src && Set-Content file value", true), [join("src", "file")]);
  assert.deepEqual(targets('cd "$dir" && echo updated > index.ts'), [undefined]);
  expectAll([["bash", 'cd "$dir" && echo updated > index.ts']], false);
  expectAll([["bash", "cd src && cat index.ts"], ["bash", "cd src && echo ok >/dev/null"],
    ["PowerShell", "cd src && echo ok > NUL"]], true);
});

test("ShellStart applies the platform dialect to writes, not reads", () => {
  for (const platform of ["linux", "win32"]) {
    const result = execFileSync(process.execPath, ["-e", `
      const { extractCandidatePaths } = require(process.argv[2]);
      Object.defineProperty(process, "platform", { value: process.argv[1] });
      console.log(JSON.stringify(["Get-Content 'O''Brien'", "echo x > file", "Set-Content 'O''Brien' x"]
        .map(command => extractCandidatePaths("ShellStart", { command }).paths.map(p => p.path))));
    `, platform, require.resolve("../src/evidence")], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(result), [[], ["file"], platform === "win32" ? ["O'Brien"] : []]);
  }
});

test("wrapper matching uses executable basename; finding carries the decoded target", () => {
  for (const wrapper of ["sh -c", "/opt/local/bin/zsh -lc", "'/custom dir/bash' -lc", "bash -c",
    "pwsh -Command", "powershell.exe -Command", String.raw`"D:\Other Tools\pwsh.exe" -NoProfile -Command`,
    String.raw`D:\bin\pwsh.exe -Command`]) {
    assert.deepEqual(shellWrites(wrapper + " 'echo hi > ../out'", false),
      [{ operation: "shell_redirection", target: "../out" }], wrapper);
  }
});

test("overflow and incomplete arguments disclose gaps but only writes advance the review revision", () => {
  for (const observedEventRolling of [false, true]) {
    const state = createEvidenceState();
    state.observedEventRolling = observedEventRolling;
    const add = (command: string) => recordObservedToolEventEvidence({ state, adapter: "pi-model",
      cwd: process.cwd(), selectedRoot: process.cwd(), stage: "start", toolName: "bash", toolInput: { command } });
    for (let i = 0; i < 210; i++) add("unknown");
    add("x".repeat(100000));
    const restored = createEvidenceState();
    restoreEvidenceState(restored, serializeEvidenceState(state), process.cwd());
    assert.ok(restored.toolObservationsTruncated);
    assert.equal(restored.requiresReview, false);
    assert.equal(restored.externalObservationRevision, 0);
    add("touch file");
    add("gh pr checks 1191");
    assert.equal(state.externalObservationRevision, 1);
    assert.equal(state.requiresReview, true);
  }
});
