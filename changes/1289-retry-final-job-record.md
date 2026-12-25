- Fix finished background commands that could stay "running" on Windows when
  another program was reading the job's record as the job ended. The helper
  that tracks the job now keeps trying to write the final record for about ten
  seconds before it exits. This mainly affected PowerShell 7 from the Microsoft
  Store, where such a job could hold up a review and keep one of the eight job
  slots.
