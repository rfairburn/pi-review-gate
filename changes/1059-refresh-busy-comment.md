- Correct a code comment about refreshing a remote host's available agents.

  It said a refresh is refused as busy while another refresh is running. The
  second request shares the first one's result instead. Only the comment
  changed; behavior is the same.
