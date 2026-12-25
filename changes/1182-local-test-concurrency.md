- Run the local full test suite with more test files at once on machines with
  enough CPUs: three quarters of the logical CPUs, at least 4 and at most 12.
  `PI_TEST_CONCURRENCY` sets another number. CI keeps its own fixed limits.
- Fix three tests that failed on a busy machine because of their own timing. One
  gave a capture 30 ms that earlier steps could use up, and two allowed a cleanup
  lock only 200 ms of slack. Product code is unchanged.
