- Extract the staged web settings block into a module-private helper without
  changing behavior.

  This scoped settings-persistence refactor preserves the existing guard,
  cloning, and raw-record handling while leaving Save, Escape, validation,
  canonicalization, and writes unchanged.
