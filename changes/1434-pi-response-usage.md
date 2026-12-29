- Count every model response in a Pi reviewer's token summary. A reviewer that
  read files before answering was shown with only its last response's tokens
  and cost, although the notice says "this pass".

  Each response now counts once, however many streaming updates or replayed final
  events repeat its usage, and a response cut off mid-stream counts at its last
  reported usage. A new turn or assistant response still counts separately, even
  when its text and usage are identical. Delegated Pi workers record their turn
  usage the same way.
