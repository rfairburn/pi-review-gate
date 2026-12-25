/**
 * Resume and Retry of a paired host's saved session (issue #922), over the real
 * TLS loopback pair, real pairing, and the real coordinators. Only the inventory
 * and the owner's recovery provider are synthetic.
 */

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import type { PeerCoordinatorOptions, PeerCoordinatorTestHooks } from "../src/session-host/network/peer-coordinator";
import { createPeerCoordinatorTestPolicy, useNativePeerProtection } from "./session-host-network-peer-state-fixtures";
import {
	consentsOf,
	createFakeInventory,
	createOwnedAgentDir,
	rowView,
	startCoordinator,
	type StartedCoordinator,
} from "./session-host-network-peer-coordinator-helpers";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

function hooks(): PeerCoordinatorTestHooks {
	return { preferencesPermissions: createPeerCoordinatorTestPolicy(), peerStatePermissions: createPeerCoordinatorTestPolicy() };
}

/** A connected requester that sees the owner's two rows, and that owner's current run. */
async function recoverPair(t: TestContext, options: {
	readonly recoverOwnedSession?: PeerCoordinatorOptions["recoverOwnedSession"];
	/** The production viewer opts into Saved, which fills the whole legacy hello. */
	readonly savedViewer?: true;
}): Promise<{ requester: StartedCoordinator; hostId: string; hostRunId: string }> {
	const { savedViewer, ...provider } = options;
	const owner = await startCoordinator(t, {
		agentDir: createOwnedAgentDir(t).agentDir,
		inventory: createFakeInventory([rowView("row-1"), rowView("row-2")]),
		testHooks: hooks(),
		...provider,
	});
	await owner.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
	const requester = await startCoordinator(t, {
		agentDir: createOwnedAgentDir(t).agentDir,
		inventory: createFakeInventory(),
		testHooks: hooks(),
		...(savedViewer === undefined ? {} : { savedViewer }),
	});
	await requester.coordinator.perform({
		type: "peer-add", label: "Owner host", host: "127.0.0.1", port: String(owner.coordinator.read().listener.port),
	});
	const hostId = requester.coordinator.read().hosts![0]!.id;
	const connecting = requester.coordinator.perform({ type: "peer-connect", hostId });
	for (const [side, kind] of [[requester, "server-key"], [owner, "incoming"]] as const) {
		const asked = await side.log.waitFor((snapshot) => consentsOf(snapshot, kind).length > 0, `the ${kind} consent`);
		assert.equal(side.coordinator.decideConsent(consentsOf(asked, kind)[0]!.id, "approve"), true);
	}
	await connecting;
	const current = await requester.log.waitFor((snapshot) => {
		const roster = snapshot.hosts?.[0]?.roster;
		return roster?.state === "current" && typeof roster.hostRunId === "string";
	}, "the owner's current roster");
	return { requester, hostId, hostRunId: current.hosts![0]!.roster.hostRunId! };
}

for (const savedViewer of [undefined, true] as const) {
	test(`#922 a recovery reaches the exact owner run and row over ${savedViewer ? "a full" : "a short"} hello`, async (t) => {
		// One recovery that reaches its owner runs under the genuine Windows policy.
		if (savedViewer) useNativePeerProtection(t);
		const calls: unknown[] = [];
		const { requester, hostId, hostRunId } = await recoverPair(t, {
			...(savedViewer === undefined ? {} : { savedViewer }),
			recoverOwnedSession: async (request, stillAuthorized) => {
				calls.push([request, stillAuthorized()]);
				return { kind: "reopened", rowId: "row-9" };
			},
		});
		const recover = requester.coordinator.ownerRecover;
		const target = { hostId, hostRunId, rowId: "row-2" };
		assert.deepEqual(await recover.recoverSession(target), { kind: "owner-result", facts: { kind: "reopened", rowId: "row-9" } });
		assert.deepEqual(calls, [[{ hostRunId, rowId: "row-2" }, true]]);
		for (const wrong of [{ hostRunId: "older-run" }, { rowId: "row-7" }, { hostId: "nowhere" }]) {
			assert.deepEqual(await recover.recoverSession({ ...target, ...wrong }), { kind: "not-sent", reason: "target-unavailable" });
		}
		assert.equal(calls.length, 1, "nothing is retargeted or replayed");
	});
}

test("#922 an owner without a recovery provider is never asked", async (t) => {
	const { requester, hostId, hostRunId } = await recoverPair(t, { savedViewer: true });
	assert.deepEqual(await requester.coordinator.ownerRecover.recoverSession({ hostId, hostRunId, rowId: "row-1" }),
		{ kind: "not-sent", reason: "capability-unsupported" });
});
