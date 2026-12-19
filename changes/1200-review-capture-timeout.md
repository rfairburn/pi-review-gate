- Bound review checkpoint acquisition to five seconds by default so a slow
  workspace does not hold up prompts indefinitely. Set `reviewCaptureTimeoutMs`
  to adjust the budget. Timeouts warn and follow the existing snapshot-failure
  policy without using incomplete evidence.
