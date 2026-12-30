- End a shortened candidate review patch at its last complete character. A
  size limit that kept three bytes of a four-byte character could leave a
  stray `�` in the review text. Literal `�` characters are preserved.
