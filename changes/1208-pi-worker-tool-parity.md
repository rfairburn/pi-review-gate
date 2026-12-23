- Give Pi workers the same MCP, extension and codemode tools whether Pi, hosted
  Claude Code or hosted Codex launched them.

  A Pi worker launched from hosted Claude Code or Codex previously lost every
  tool that only a running Pi can list, such as a Blender MCP server's tools.
  The worker now checks its own Pi tools at launch against the rules captured
  when the task was admitted.

  - Tools denied under **Executor tools** stay excluded for every parent, and
    research workers still receive no MCP, codemode or other extension tools.
  - A tool must be available in the worker's own Pi, under Pi's configuration
    and project trust. Finding a tool never grants access to it.
  - For these workers, a permitted tool that Pi registers after the task starts
    is also available, including when the task is continued. Denying that tool
    affects only new tasks. Workers launched from Pi stay limited to the tools their
    parent had at task start.
  - Starting the session host with `--no-mcp`, `--no-extensions` or
    `--no-approve` withholds the matching tools from these workers too.
