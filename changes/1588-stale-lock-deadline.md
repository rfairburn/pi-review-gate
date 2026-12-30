- Stop retrying without pause when an abandoned application lock cannot be
  removed. If the system refuses the removal, as Windows can while another
  program has the file open, the launcher now waits between attempts and gives up
  at its normal time limit. An abandoned lock that can be removed is still taken
  over immediately.
