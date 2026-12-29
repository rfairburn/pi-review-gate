- Require the shipped completion skill during release archive verification.

  A synthetic archive missing only `skills/pi-review-gate-completion/SKILL.md`
  previously passed `verifyTarball`, even though package smoke and launcher
  provisioning already require it. The release check now rejects that archive;
  package contents and publication gates are otherwise unchanged.
