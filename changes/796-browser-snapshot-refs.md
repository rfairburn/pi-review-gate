- Move the BrowserSnapshot ref conversion out of the browser session manager and
  into the semantic inspection module, next to the parser it uses. Snapshot
  text, ref handles, size limits, and which refs stay usable are unchanged.
