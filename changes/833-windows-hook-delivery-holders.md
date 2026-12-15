- Keep held deliveries occupied in the Windows native hook admission tests
  (`tests/session-host-native-hook.test.ts`). On win32 named pipes full
  ACK reads can drain the held slots during the probes, so the wrong/stale
  case failed after its probes (0 vs 8) while the matching-loss case
  passed. Holders now read one ACK byte and leave the rest pending, so the
  eight deliveries survive every probe. Tests only; Windows CI runs both.
