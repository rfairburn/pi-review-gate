- Share one guarded console warning in scheduled dispatch (#796). The three
  reports that already tolerated a failing console reporter now use the same
  private helper, so a throwing reporter still cannot change a dispatch's
  outcome. Messages, timing, and all other notices are unchanged.
