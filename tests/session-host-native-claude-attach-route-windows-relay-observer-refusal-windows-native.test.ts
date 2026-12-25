/**
 * Native Windows proof that the marked Claude observer relay CLI refuses every
 * missing, invalid, conflicted, or stale-only route without sending or falling
 * back (#911/#912). Fixture contract, ownership, and the acceptance command
 * live in ./session-host-native-claude-attach-route-windows-relay-native-support.
 */
// First: it must see the launch functions before the store's imports do.
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import test from "node:test";

import { nativeClaudeAttachRoutePath } from "../src/session-host/native-claude-attach-routing-store";
import { CLAUDE_ATTACH_ROUTE_ARG, CLAUDE_ATTACH_ROUTE_ENV, CLAUDE_HOOK_PROVIDER_TIMEOUT_MS } from "../src/session-host/native-hook-relay";
import { NATIVE_HOOK_BOOTSTRAP_ENV } from "../src/session-host/native-hook-protocol";
import {
  ACK, NativeRelayCase, OBSOLETE_GENERATION, SECRET_CANARY, SESSION_START, STATUS_INSTANCE,
  assertQuiet, compiled, credentials, ms, native, pipeName, relayEnvironment, seedFile, token,
} from "./session-host-native-claude-attach-route-windows-relay-native-support";

shareWindowsAclHelper();

test("real Windows observer CLI: missing, invalid, conflicted, or stale-only routes send nothing and never fall back", native, async (t) => {
  const relayCase = new NativeRelayCase(t);
  const stateRoot = await relayCase.stateRoot();
  const owner = await relayCase.createdSeed(stateRoot);
  const routeless = await relayCase.createdSeed(stateRoot);
  const c = credentials();
  await relayCase.publish(stateRoot, owner, c, 1);
  const current = await relayCase.broker(c.pipe, ACK);
  const obsoletePipe = pipeName();
  const obsolete = await relayCase.broker(obsoletePipe, ACK);
  const obsoleteToken = token();
  const inline = JSON.stringify({
    version: 1, socketPath: obsoletePipe, generation: OBSOLETE_GENERATION, instanceId: STATUS_INSTANCE, backend: "claude", token: obsoleteToken,
  });
  const env = relayEnvironment({ [NATIVE_HOOK_BOOTSTRAP_ENV]: inline });
  const exact = seedFile(stateRoot, owner);
  const relay = compiled("native-hook-relay");
  const cases: Array<[string, readonly string[], NodeJS.ProcessEnv]> = [
    ["seed without a route", [relay, CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, routeless)], env],
    ["route sibling instead of the seed", [relay, CLAUDE_ATTACH_ROUTE_ARG, nativeClaudeAttachRoutePath(stateRoot, owner.launchId)!], env],
    ["case variant", [relay, CLAUDE_ATTACH_ROUTE_ARG, exact.toUpperCase()], env],
    ["forward slashes", [relay, CLAUDE_ATTACH_ROUTE_ARG, exact.replace(/\\/gu, "/")], env],
    ["extra token", [relay, CLAUDE_ATTACH_ROUTE_ARG, exact, "--extra"], env],
    ["inline pair form", [relay, `${CLAUDE_ATTACH_ROUTE_ARG}=${exact}`], env],
    ["argv and environment marker together", [relay, CLAUDE_ATTACH_ROUTE_ARG, exact], { ...env, [CLAUDE_ATTACH_ROUTE_ENV]: exact }],
  ];
  for (const [label, args, caseEnv] of cases) {
    const run = await relayCase.runChild(args, caseEnv, SESSION_START);
    assertQuiet(run, [c.statusToken, obsoleteToken, SECRET_CANARY, owner.secret], label);
    assert.ok(run.wallMs < CLAUDE_HOOK_PROVIDER_TIMEOUT_MS, `${label}: ${ms(run.wallMs)}`);
    t.diagnostic(`${label}: refused in ${ms(run.wallMs)}`);
  }
  // An exact path alone does not authorize an invalid route document.
  writeFileSync(nativeClaudeAttachRoutePath(stateRoot, owner.launchId)!, "{}\n");
  const corrupt = await relayCase.runChild([relay, CLAUDE_ATTACH_ROUTE_ARG, exact], env, SESSION_START);
  assertQuiet(corrupt, [c.statusToken, obsoleteToken, SECRET_CANARY], "corrupt route");
  assert.equal(current.connections, 0, "no refused attempt reached the current broker");
  assert.equal(obsolete.connections, 0, "no refused attempt fell back to the obsolete inline credential");
});
