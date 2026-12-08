import { registerWindowsSourceLauncherLeg } from "./helpers/session-host-launcher-windows-acceptance-leg";

// The real Windows source-launcher direct-ps leg (direct PowerShell wrapper), alone in
// this test file so it runs in its own Node process. The case, its deadline,
// skip, and teardown live unchanged in the shared helper; the portable
// source-launcher contracts stay in
// session-host-launcher-windows-acceptance.test.ts.
registerWindowsSourceLauncherLeg("direct-ps");
