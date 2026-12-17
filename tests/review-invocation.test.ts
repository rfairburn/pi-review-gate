import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { isReadOnlyInvocation } from "../src/review-invocation";

type Row = readonly [tool: string, command: string];

/** Assert each row and report every mismatch at once. */
function expectAll(rows: readonly Row[], expected: boolean, extra: Record<string, unknown> = {}): void {
  const wrong = rows.filter(([tool, command]) => isReadOnlyInvocation(tool, { command, ...extra }) !== expected);
  assert.deepEqual(wrong, [], `expected ${expected ? "read-only" : "not read-only"}`);
}

test("known read tools are trusted by exact name only", () => {
  const trusted = [
    "read", "Read", "grep", "Grep", "glob", "Glob", "find", "ls", "LS", "NotebookRead", "TodoRead",
    "TodoWrite", "ListMcpResourcesTool", "ReadMcpResourceTool",
    "GitRead", "WebSearch", "web_search", "WebFetch", "BrowserScreenshot", "SubtasksInspect", "ShellList", "ShellLog",
  ];
  for (const name of trusted) assert.equal(isReadOnlyInvocation(name), true, name);
  for (const name of trusted) assert.equal(isReadOnlyInvocation(name, { path: "/outside/file" }), true, name);
  const untrusted = [
    "", "READ", " read", "Edit", "Write", "MultiEdit", "NotebookEdit", "ApplyPatch", "Task", "Agent", "mcp__third_party__TodoWrite",
    "ShellSend", "ShellStop", "SubtasksStart", "SubtasksForceMerge", "BrowserClick", "codemode",
    "mcp__server__read", "mcp__pi_review_gate_0123456789abcdef0123456789abcdef__GitRead",
    "mcp__third_party__ReadMcpResourceTool", "mcp__third_party__ListMcpResourcesTool", "constructor", "__proto__", "toString",
  ];
  for (const name of untrusted) assert.equal(isReadOnlyInvocation(name, { command: "git status" }), false, name);
});

test("shell calls need one string command and only ordinary metadata", () => {
  assert.equal(isReadOnlyInvocation("bash"), false, "missing input");
  assert.equal(isReadOnlyInvocation("bash", {}), false, "missing command");
  assert.equal(isReadOnlyInvocation("Bash", { description: "status" }), false, "metadata without command");
  assert.equal(isReadOnlyInvocation("bash", { command: ["git", "status"] }), false, "argv array");
  assert.equal(isReadOnlyInvocation("bash", { command: 7 }), false, "non-string");
  assert.equal(isReadOnlyInvocation("bash", { command: "" }), false, "empty");
  assert.equal(isReadOnlyInvocation("bash", { command: " \n\t " }), false, "blank");
  assert.equal(isReadOnlyInvocation("bash", { command: `cat ${"a".repeat(5000)}` }), false, "over length bound");
  assert.equal(isReadOnlyInvocation("bash", null as unknown as Record<string, unknown>), false, "null input");
  assert.equal(isReadOnlyInvocation("bash", { command: "git status", cwd: "/tmp" }), false, "unknown key");
  assert.equal(isReadOnlyInvocation("Bash", { command: "git status", dangerouslyDisableSandbox: true }), false, "unknown key");
  assert.equal(isReadOnlyInvocation("Bash", { command: "git status", description: "Show status", timeout: 5000, run_in_background: false }), true);
  assert.equal(isReadOnlyInvocation("ShellStart", { command: "rg -n TODO src", label: "scan", wake_on: { exit: true } }), true);
  assert.equal(isReadOnlyInvocation("bash", { command: "git log --oneline -5", timeout: 10 }), true);
  assert.equal(isReadOnlyInvocation("bash", { command: "git status\n" }), true, "trailing newline");
  assert.equal(isReadOnlyInvocation("bash", { command: "git status;" }), true, "trailing separator");
});

test("the original composite rg pipelines are read-only", () => {
  expectAll([
    ["Bash", "rg --glob '!.cache' -n 'a|b' src/{a,b}.ts | head -28; rg -n 'x|y' src/y.ts | head -18"],
    ["bash", "rg --glob '!.cache' -n 'a|b' src/{a,b}.ts scripts/a.cjs | head -28; rg -n 'x|y' src/y.ts | head -18"],
    ["Bash", "rg --glob '!.cache/**' -n 'a|b' src/{a,b}.ts scripts/a.cjs | head -28\nrg -n 'x|y' src/y.ts | head -18"],
    ["bash", "rg --glob='!.generated' -n \"a|b\" src/{a,b}.ts | head -n 28"],
  ], true);
});

test("ordinary POSIX read invocations are read-only", () => {
  expectAll([
    ["bash", "gh pr checks 123 --repo owner/repo"],
    ["bash", "gh pr view 123 -R owner/repo --json title,body --jq '.title'"],
    ["bash", "gh run view 456 --log-failed --repo owner/repo"],
    ["bash", "git status"],
    ["bash", "git status --short --branch"],
    ["bash", "git status -sb"],
    ["bash", "git --no-pager diff --stat HEAD~1 -- src/a.ts"],
    ["bash", "git -C ../other diff --cached --name-only"],
    ["bash", "git diff -U3 main...HEAD"],
    ["bash", "git log --oneline -20"],
    ["bash", "git log -n 5 '--format=%h %s' --author alice"],
    ["bash", "git show HEAD:src/a.ts"],
    ["bash", "git rev-parse --show-toplevel && git branch --show-current"],
    ["bash", "cat /etc/hosts"],
    ["bash", "cat ~/.config/tool/settings.json"],
    ["bash", "sed -n '10,40p' ../elsewhere/file.txt"],
    ["bash", "head -n 50 src/a.ts && tail -20 src/a.ts"],
    ["bash", "grep -rn --include='*.ts' TODO src | wc -l"],
    ["bash", "find src -name '*.ts' -mtime -1 -type f | sort | uniq -c"],
    ["bash", "ls -la src || echo missing"],
    ["bash", "rg -in pattern src 2>&1 | head -5"],
    ["bash", "rg -A3 -e pattern src/*.ts"],
    ["bash", "pwd"],
  ], true);
});

test("ShellStart uses the platform runner's fixed shell grammar", () => {
  const windows = process.platform === "win32";
  for (const command of ["Get-ChildItem -Recurse -Filter *.ts", String.raw`Get-Content -LiteralPath 'C:\Temp\O''Brien outside A&B.txt'`]) {
    assert.equal(isReadOnlyInvocation("ShellStart", { command }), windows);
  }
  assert.equal(isReadOnlyInvocation("ShellStart", { command: "rg x src/{a,b}.ts" }), !windows);
  assert.equal(isReadOnlyInvocation("ShellStart", { command: "git status; Set-Content x y" }), false);
  // Exercise both platform selections without changing the test runner or
  // starting either shell. The evaluator binds the dialect on module load.
  for (const platform of ["linux", "win32"]) {
    const result = execFileSync(process.execPath, ["-e", `
      Object.defineProperty(process, "platform", { value: process.argv[1] });
      const { isReadOnlyInvocation } = require(process.argv[2]);
      console.log(JSON.stringify(["Get-Content 'O''Brien'", "rg x src/{a,b}.ts", "git status; Set-Content x y"]
        .map(command => isReadOnlyInvocation("ShellStart", { command }))));
    `, platform, require.resolve("../src/review-invocation")], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(result), [platform === "win32", platform !== "win32", false]);
  }
});

test("ordinary PowerShell and cross-shell read invocations are read-only", () => {
  expectAll([
    ["PowerShell", "Get-Content C:\\repo\\notes.txt -TotalCount 20"],
    ["PowerShell", "Get-Content -Path src\\a.ts | Select-Object -First 28"],
    ["PowerShell", "Get-Content 'a''b'"],
    ["PowerShell", "Select-String -Path src\\*.ts -Pattern 'x|y' | Select-Object -First 18"],
    ["PowerShell", "get-childitem -Recurse -Filter *.ts | Measure-Object"],
    ["powershell", "git status; git diff --stat"],
    ["PowerShell", "rg -n 'a|b' src/a.ts 2>&1"],
    ["PowerShell", "gh pr checks 123 --repo owner/repo"],
    ["PowerShell", "Test-Path -Path C:\\repo\\package.json"],
    ["ShellStart", "git log --oneline -5"],
    ["ShellStart", "rg -n 'x|y' src/y.ts | head -18"],
  ], true);
});

test("hidden effects, substitutions, and redirects are not read-only", () => {
  expectAll([
    // Program-running options and abbreviations.
    ["bash", "rg --pre=sh x src"],
    ["bash", "rg --pre sh x src"],
    ["bash", "rg --pre-glob '*' --pre sh x"],
    ["bash", "rg -z x src"],
    ["bash", "rg --pr=sh x"],
    ["bash", "rg -nz x"],
    ["bash", "git diff --ext-diff"],
    ["bash", "git diff --ext"],
    ["bash", "git diff --output=out.patch"],
    ["bash", "git log --outp=x"],
    ["bash", "git -c core.pager=sh log"],
    ["bash", "git --exec-path=/tmp status"],
    ["bash", "git --git-dir=/tmp/x status"],
    ["bash", "git grep -O x"],
    ["bash", "git branch topic"],
    ["bash", "git checkout main"],
    ["bash", "git"],
    ["bash", "git constructor"],
    ["bash", "gh pr checkout 1"],
    ["bash", "gh pr view 1 --web"],
    ["bash", "gh api repos/o/r -X DELETE"],
    ["bash", "gh pr constructor"],
    ["bash", "sed -i s/a/b/ f"],
    ["bash", "sed -n '1w out' f"],
    ["bash", "find . -delete"],
    ["bash", "find -- . -delete"],
    ["bash", "uniq src/*"],
    ["bash", "find . -exec rm '{}' ';'"],
    ["bash", "find . -fprint out"],
    ["bash", "sort -o out f"],
    ["bash", "sort --compress-program=sh f"],
    ["bash", "uniq in out"],
    ["bash", "tail -f log"],
    ["bash", "grep --colour=always x"],
    // Substitutions, variables, and shell syntax.
    ["bash", "rg $(rm -rf x) src"],
    ["bash", "rg `id` src"],
    ["bash", "cat \"$HOME/.ssh/id_rsa\""],
    ["bash", "cat ${HOME}"],
    ["bash", "rg x <(touch y)"],
    ["bash", "(rg x)"],
    ["bash", "{ rg x; }"],
    ["bash", "rg x \\; rm y"],
    ["bash", "cat \"a\\\"b\""],
    ["bash", "rg x # comment"],
    ["bash", "FOO=1 rg x"],
    ["bash", "env rg x"],
    ["bash", "xargs rm"],
    ["bash", "'rg' x"],
    ["bash", "/usr/bin/rg x"],
    // Redirects to disk and background execution.
    ["bash", "rg x src > out.txt"],
    ["bash", "rg x src >> out.txt"],
    ["bash", "rg x src 2>err.txt"],
    ["bash", "rg x src 2>$null"],
    ["bash", "cat <<EOF"],
    ["bash", "rg x &"],
    ["bash", "rg x & rm y"],
    ["bash", "rg x |& head"],
    // Shell expansion that can manufacture options.
    ["bash", "rg x *"],
    ["bash", "rg x *.ts"],
    ["bash", "rg x ''*"],
    ["bash", "rg x \"\"*"],
    ["bash", "rg x ''[-]*"],
    ["bash", "rg x ''?"],
    ["Bash", "rg x ''*"],
    ["PowerShell", "rg x ''*"],
    ["bash", "rg x {--pre=sh,src}"],
    ["bash", "rg x src/{a,{b,c}}.ts"],
    ["bash", "rg x src/{a}.ts"],
    ["bash", "rg x src/{1..3}.ts"],
    ["bash", "rg x 'src'/{a,b}.ts"],
  ], false);
});

test("malformed, ambiguous, and mixed composite calls are not read-only", () => {
  expectAll([
    ["bash", "rg x; rm -rf y"],
    ["bash", "git status && touch y"],
    ["bash", "rg x | tee out"],
    ["bash", "rg x | sh"],
    ["bash", "rg 'x | head"],
    ["bash", "rg \"x | head"],
    ["bash", "| rg x"],
    ["bash", "rg x |"],
    ["bash", "rg x ||"],
    ["bash", "rg x;; rg y"],
    // Conservative: a separate option value that looks like an option.
    ["bash", "rg -e '-flag' src"],
    ["bash", "; rg x"],
    ["bash", "rg x\r\nrm y"],
    ["bash", "rg x \u2013pre sh"],
    ["bash", "cat caf\u00e9.txt"],
    ["bash", "rg\u0000x"],
    ["bash", "Get-Content notes.txt"],
    ["PowerShell", "ls -la"],
    ["PowerShell", "Get-Content $env:USERPROFILE\\x"],
    ["PowerShell", "Get-Content (Remove-Item x)"],
    ["PowerShell", "Get-Content @args"],
    ["PowerShell", "Get-Content x -Pat foo"],
    ["PowerShell", "Get-Content -Path:x"],
    ["PowerShell", "Get-Content x | Set-Content y"],
    ["PowerShell", "Get-Content x | Out-File y"],
    ["PowerShell", "Get-Content x > y"],
    ["PowerShell", "Get-Content x *> y"],
    ["PowerShell", "Get-Content 'a''b'; Set-Content x changed"],
    ["PowerShell", "Get-Content 'a''b"],
    ["PowerShell", "Get-Content \"a`$b\""],
    ["PowerShell", "rg x --% --pre=sh"],
    ["PowerShell", "rg x a,--pre=sh"],
    ["PowerShell", "rg x src/{a,b}.ts"],
    ["PowerShell", "rg x *.ts"],
    ["PowerShell", "Get-ChildItem | Where-Object { $_.Length -gt 1 }"],
    ["PowerShell", "Remove-Item x"],
    ["PowerShell", "& rg x"],
    ["ShellStart", "cat C:\\repo\\notes.txt"],
    ["ShellStart", "rg x 2>/dev/null"],
    ["ShellStart", "npm test"],
    ["ShellStart", "rg x > out"],
  ], false);
});
