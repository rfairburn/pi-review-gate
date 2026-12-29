- Keep the launcher's record of prepared code correct when launches overlap.

  When source files had only new timestamps, a launch could overwrite the record
  of a newer build that another launch had just published. The newer build was
  then listed under the older source, so a later start could rebuild needlessly
  or run code that did not match the checkout. The newer record is now left
  alone.

  A launch that waited for another one could also report success with no prepared
  code to run if the source changed during that wait. It now stops and asks you
  to try again.
