- Keep the Android content endpoint's in-flight copy header in one record.

  The copy id, source, policy generation, and withheld state were four parallel
  nullable fields that had to be set and cleared together. They now start and
  end as one value. Copy delivery, withholding, deadlines, and replay refusal
  are unchanged.
