- Run background-controller executor fixture scripts through the Node
  executable with the script as a direct argument instead of launching
  the .cjs file as a binary, which Windows does not run: six controller
  fixtures previously timed out in their marker file waits. Three
  force-merge cases and the model-less widget identity case also seed
  their fixture repository with line-ending conversion disabled so the
  landed bytes they assert stay exactly LF.
