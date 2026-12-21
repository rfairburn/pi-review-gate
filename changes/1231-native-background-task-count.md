- Remove finished Claude Code background agents from the sidebar's `bg tasks`
  count as soon as they end.

  Recent Claude Code versions report the result of an agent's last tool call
  after reporting that the agent stopped. The sidebar took that late result for
  new work, so completed agents stayed in the count.

  - Agents that are stopped or that fail also leave the count. Claude Code
    reports no turn end for them, so they used to stay counted.
  - Stopping an agent or a background shell no longer turns the task and shell
    counts `unknown`.
  - Starting a session's first managed subtask no longer shows `unknown` while
    its owner is set up. The last count stays until the new one is read, and
    `unknown` appears only if it cannot be read or an earlier run has not handed
    its work back.
