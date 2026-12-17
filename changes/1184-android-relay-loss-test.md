- Have the Android route directory test "losing the relay withdraws every
  route it carried" in `HostRouteDirectoryTest` await each expected loss
  instead of checking the remaining losses as soon as the first one arrives.
  The directory delivers losses one at a time from its event queue, so the
  old checks for the second relayed route and for the relay itself raced
  that delivery and failed the b397 release build under load.

  The test now waits for both relayed routes and the relay to be reported
  lost with their exact identities and generations, newly checks the second
  route's generation, and confirms each loss is reported once. Each failed
  wait names the missing loss and the events seen. Test-only; no product
  behavior changed.
