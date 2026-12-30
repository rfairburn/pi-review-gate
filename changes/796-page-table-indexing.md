- Move web page table indexing out of the main HTML extraction function and into
  its own helper, next to the table parser it uses. Table numbering, block order
  and offsets, size limits, and truncation notes are unchanged.
