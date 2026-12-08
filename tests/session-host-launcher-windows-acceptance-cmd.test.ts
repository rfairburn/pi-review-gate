import { registerWindowsSourceLauncherLeg } from "./helpers/session-host-launcher-windows-acceptance-leg";

// The real Windows source-launcher cmd leg (cmd.exe wrapper), alone in
// this test file so it runs in its own Node process. The case, its deadline,
// skip, and teardown live unchanged in the shared helper; the portable
// source-launcher contracts stay in
// session-host-launcher-windows-acceptance.test.ts.
registerWindowsSourceLauncherLeg("cmd");
