/** Identical input strings across Pi's recorder, Claude's hook and Codex's root item. */
export const invocationCases = [
  ["gh pr checks 123", true],
  ["/bin/bash -lc 'gh pr checks 123'", true],
  [`/bin/bash -lc "rg --glob '"'!.cache'"' -n 'one|two' src/{a,b}.ts | head -28; rg -n 'three|four' src/c.ts | head -18"`, true],
  [`/bin/bash -lc "rg 'a|b' README.md | head -3; git status --short"`, true],
  ["/bin/bash -lc 'git status' other", false],
  ["/bin/bash -lc 'git status; printf changed > ../outside.txt'", false],
  [`/bin/bash -lc "git status $(touch outside)"`, false],
  ["git status --short && git diff --stat; git log -1", true],
  ["rg -n 'one|two' src/{a,b}.ts | head -28; rg -n 'three|four' src/c.ts | head -18", true],
  ["cat ../outside.txt", true],
  ["git status; touch ../outside.txt", false],
  ["rg -n word file | head > ../outside.txt", false],
  ["git diff --output=../outside.txt", false],
  ["rg --pre=writer pattern file", false],
  ["git status $(touch ../outside.txt)", false],
  ["", false],
] as const;
