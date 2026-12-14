- Keep native launch and review checkpoint evidence when preservation is
  requested. The POSIX source-launcher and row-lifecycle tests now account for
  partial writes and wait for the outer PTY if driver setup fails. The managed
  generation and session-host entrypoint tests restore permissions and report
  cleanup refusals even when run directly.
