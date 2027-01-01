- Capture the launcher and session host coordination lock’s identity before
  publishing it, so a failed identity lookup cannot strand a live lock and
  leave other launchers waiting. The host also leaves a replacement lock
  alone if the file identity changes during launcher handoff.
