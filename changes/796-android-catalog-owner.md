- Detect Android native catalog changes from the published roster projection.

  The roster endpoint kept a second copy of the last published catalog only to
  decide when its scope advances. It now compares against the projection itself.
  Withdrawing and re-advertising a catalog still starts a new scope each time,
  so an older queued create stays refused; an unchanged catalog on a later
  revision keeps its scope.
