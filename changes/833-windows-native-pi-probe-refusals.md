- Run the `session-host-launch.test.ts` unresponsive-wrapper probe and
  caller-path refusal cases natively in one dedicated Windows CI step:
  the wrapper uses `nodeEntryShebang` and the host PATH `delimiter`, and
  the missing Pi path asserts the exact Windows readable-file refusal;
  POSIX assertions are unchanged. The manifest drops the file's
  `nativeCases`, which would otherwise bind to both disjoint steps.
