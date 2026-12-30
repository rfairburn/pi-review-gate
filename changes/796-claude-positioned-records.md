- Decode Claude transcript rows and their byte positions in one shared place for
  the title read and the main transcript scan, instead of two identical loops.
  Titles, membership, malformed-row handling, and read limits are unchanged.
