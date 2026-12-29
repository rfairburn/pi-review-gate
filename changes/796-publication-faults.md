- Share the file-handle fault wrappers used by the durable-write publication and
  settings config publication tests. Both suites now use one test helper to
  inject write, sync and close failures, stand in for directory handles on
  Windows, and close any real handle the writer left open. Each suite keeps its
  own filesystem patching, chmod recording and assertions, and test names and
  coverage are unchanged.
