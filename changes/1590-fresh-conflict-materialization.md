- Report fresh landing conflicts with the same materialization outcome in the
  settled result and durable manifest.

  When the conflict callback confirms that markers and clean paths were written,
  `result.landing.conflictMaterialized` is now `true`; when nothing was written,
  the flag stays absent. Conflict detection, writes, and resolution are unchanged.
