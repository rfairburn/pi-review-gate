- Release body, asset naming, provenance checks, and release-branch notes
  rendering now live in one shared release-records script, separate from the
  code that creates tags, drafts, and uploads.

  Release planning and published-release verification use it directly instead
  of loading the publisher. Release contents, size limits, verification of
  earlier releases, and release gates are unchanged.
