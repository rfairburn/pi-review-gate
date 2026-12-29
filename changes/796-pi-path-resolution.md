- Leave the Windows `Path` spelling lookup for Pi child launches to the packaged
  launcher helper, which already finds `PATH` in any letter case. The extension
  no longer copies the environment to do the same thing first. Which Pi is
  found, the error when it is missing, and custom commands are unchanged.
