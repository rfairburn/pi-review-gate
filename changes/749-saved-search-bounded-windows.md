- Search saved conversations' message text in fixed-size windows instead of
  lowercasing and whitespace-normalizing a whole copy of every transcript on
  each keystroke. Results, tiers, and ordering are unchanged. Typing in the
  Saved picker no longer briefly doubles the memory held by large
  transcripts.

  Under CPU load those whole-text copies outlived garbage-collection cycles
  and pushed the bounded-heap Saved search test past its 176 MB heap with
  `SIGABRT`. The test keeps that bound and its full `n`, `l`, `b`, phrase
  sequence, and now measures a lower peak. New tests compare the windowed
  matcher with the whole-text form across window boundaries, long whitespace
  runs, surrogate pairs, and expanding lowercase characters. Text containing
  a Greek capital sigma (U+03A3) still uses the whole-text form, because its
  lowercase depends on context.

  Test-only: the Claude transcript-gap test now checks that the summary row
  produced Ready before it replaces the transcript. The earlier check also
  counted the question pause as idle, and that let a pre-#878 version fail
  intermittently with `busy` true.
