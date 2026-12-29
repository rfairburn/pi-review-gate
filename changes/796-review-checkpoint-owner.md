- Move creation, ownership checks and removal of the native review checkpoint
  directory out of the session host's instance manager into its own module.
  The manager still decides when to prepare, hand over and remove it, and
  review behavior is unchanged.
