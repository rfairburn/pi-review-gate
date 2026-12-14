- Fix five Windows-only false negatives in the #833 fresh-checkpoint
  controls: the `git rev-parse --show-toplevel` checks in
  `tests/review-checkpoint-fresh-transition-classifier.test.ts` and
  `tests/background-controller-fresh-dispatch-checkpoint-transition.test.ts`
  compared Git for Windows' slash spelling to the native backslash
  `await realpath(root)`. Each expected side is now
  `(await realpath(root)).split(sep).join("/")`, while the actual
  stays the raw trimmed Git result under strict equality. On POSIX
  `sep` is `/`, so the expected value and literal backslashes are
  unchanged. Refusal logic, cleanup, deadlines and every other
  control are untouched; no production code changed.
