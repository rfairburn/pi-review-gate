- Share one waiter queue implementation between Pi's two settlement counts.

  The wake-hint count and the final-settlement count each kept their own copy
  of the wait, release, and failure code. Both now use the same mechanism while
  staying independent. Event meanings, guard order, error messages, waiter
  order, and teardown are unchanged.
