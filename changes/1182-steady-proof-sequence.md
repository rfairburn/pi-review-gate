- Fix a test that could fail by chance in Windows CI after #1287. It compares
  the order of protection checks between two runs of the native Claude
  attach-route store. One run used an instant stand-in check, so two directory
  changes could share a timestamp and the store then correctly skipped a repeat
  check. That run uses the real Windows protection check again (#1182).
