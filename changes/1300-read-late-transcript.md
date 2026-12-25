- Fix ways a finished Claude background shell or task could stay shown as running.
  If Claude wrote a new session's transcript while Review Gate was finding it
  missing, or an agent start with no usable id arrived first, Review Gate watched
  the new file but didn't read what it already held. After a switch to a new
  conversation, such as `/clear`, the check of that conversation could move the
  reader past a completion it hadn't applied.
- Keep a session idle when the rest of a `/clear` command's own records arrive
  while Review Gate is checking the new conversation.
- Fix four Claude transcript tests that failed on a busy machine. Three didn't wait
  for reads already under way, and one replaced a file that Windows still had open.
