- Make the Windows tests much faster by sending their file permission checks to
  one PowerShell process per test file instead of starting a new one for every
  check. The checks still run the product's own scripts against real files, and
  a new test compares both ways. The permission helper's own tests, and at least
  one case or file for each protected area, still start a process per check as
  the product does. Product code is unchanged.

  Most sidebar roster cases, and native launch cases about arguments or injected
  failures, now use the light Windows policy that checks object types. Two
  shell and wave cases get a longer limit for a slow first start.
