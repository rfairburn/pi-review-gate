- Extract viewer input ownership from the instance manager into a dedicated owner.

  Viewer records, target and geometry decisions, input scopes, and clipboard
  recipient selection now live in `viewer-input-owner.ts`; manager and owning-host
  interfaces, PTY ownership, and freshness fences remain unchanged.
