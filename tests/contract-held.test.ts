/**
 * Owner tests for the held native input lane (#500, #796).
 *
 * Everything is in-memory and synchronous: a scripted owner stands in for the
 * content binding and a scripted seam for the redraw observation, so each test can
 * run arbitrary code at the exact callback where the real owner could. No socket,
 * process, timer, or filesystem path is involved.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
	HeldInputLane,
	type HeldInputOwner,
	type HeldInputReadinessSource,
} from "../src/session-host/network/held-input-lane";

interface Packet {
	readonly name: string;
	readonly byteLength: number;
}

interface Facts {
	readonly subscription: string;
	readonly revision: number;
}

type Redraw = "settled" | "drawing" | "broken";
type SeamInstall = "watch" | "nothing" | "throws";

/** One lane with the binding-side facts and the redraw seam under test control. */
class Fixture implements HeldInputOwner<Packet, Facts> {
	readonly lane: HeldInputLane<Packet, Facts>;
	/** Every observable step, in order. */
	readonly log: string[] = [];
	subscription: string | null = "one";
	revision = 1;
	live = true;
	redraw: Redraw = "settled";
	seamInstall: SeamInstall = "watch";
	readonly wakes: Array<() => void> = [];
	/** One-shot code run inside the named owner callback. */
	readonly during = new Map<string, () => void>();
	readonly refusedByOwner = new Set<string>();

	constructor(maxRetainedBytes = 1_000) {
		this.lane = new HeldInputLane<Packet, Facts>(this, maxRetainedBytes);
	}

	admissionFacts(): Facts | null {
		return this.subscription === null ? null : { subscription: this.subscription, revision: this.revision };
	}

	factsHold(facts: Facts): boolean {
		return facts.subscription === this.subscription && facts.revision === this.revision;
	}

	isLive(): boolean {
		return this.live;
	}

	prepare(packet: Packet): (() => void) | null {
		this.log.push(`prepare ${packet.name}`);
		this.#run(`prepare ${packet.name}`);
		if (this.refusedByOwner.has(packet.name)) return null;
		return () => {
			this.log.push(`write ${packet.name}`);
			this.#run(`write ${packet.name}`);
		};
	}

	refused(): void {
		this.log.push("refused");
		this.#run("refused");
	}

	readonly seam: HeldInputReadinessSource = {
		watchInputReadiness: (_sessionId, listener) => {
			const id = this.wakes.length + 1;
			this.wakes.push(() => listener(true));
			this.#run("install");
			if (this.seamInstall === "throws") throw new Error("synthetic install failure");
			if (this.seamInstall === "nothing") return undefined;
			return {
				isReady: () => {
					this.reads += 1;
					this.#run(`read ${this.reads}`);
					if (this.redraw === "broken") throw new Error("synthetic read failure");
					return this.redraw === "settled";
				},
				unsubscribe: () => {
					this.log.push(`unsubscribe ${id}`);
					this.#run("unsubscribe");
				},
			};
		},
	};

	reads = 0;

	observe(): void {
		this.lane.observeReadiness(this.seam, "row");
	}

	admit(name: string, byteLength = 1): void {
		this.lane.admit({ name, byteLength });
	}

	/** Deliver the newest (or one exact) seam's wake-up. */
	wake(index = this.wakes.length - 1): void {
		const wake = this.wakes[index];
		assert.ok(wake !== undefined, "the seam was installed");
		wake();
	}

	settleRedraw(): void {
		this.redraw = "settled";
		this.wake();
	}

	/** What the binding does when its subscription ends and another is installed. */
	replaceSubscription(next: string): void {
		this.lane.retire();
		this.subscription = next;
		this.observe();
	}

	writes(): string[] {
		return this.log.filter((entry) => entry.startsWith("write ")).map((entry) => entry.slice("write ".length));
	}

	refusals(): number {
		return this.log.filter((entry) => entry === "refused").length;
	}

	#run(point: string): void {
		const hook = this.during.get(point);
		this.during.delete(point);
		hook?.();
	}
}

test("a source that never offered the readiness seam is written synchronously on admission", () => {
	const fixture = new Fixture();
	fixture.redraw = "drawing";
	fixture.lane.observeReadiness({}, "row");
	fixture.admit("a");
	assert.deepEqual(fixture.log, ["prepare a", "write a"]);
	assert.equal(fixture.reads, 0, "an absent seam is never invented");
});

test("held input waits untouched and one wake drains it in arrival order", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.redraw = "drawing";
	for (const name of ["a", "b", "c"]) fixture.admit(name);
	fixture.wake();
	assert.deepEqual(fixture.log, [], "a wake carries no authority: the redraw is still read as open");
	fixture.settleRedraw();
	assert.deepEqual(fixture.log, ["prepare a", "write a", "prepare b", "write b", "prepare c", "write c"]);
	fixture.wake();
	fixture.admit("d");
	assert.deepEqual(fixture.writes(), ["a", "b", "c", "d"], "nothing is replayed and later input goes straight through");
	assert.equal(fixture.refusals(), 0);
});

test("a redraw can settle without a wake and an explicit drain finds it", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.redraw = "drawing";
	fixture.admit("a");
	fixture.redraw = "settled";
	fixture.lane.drain();
	assert.deepEqual(fixture.writes(), ["a"]);
});

test("a seam that is offered but cannot be installed refuses input instead of writing it", () => {
	for (const seamInstall of ["nothing", "throws"] as const) {
		const fixture = new Fixture();
		fixture.seamInstall = seamInstall;
		fixture.observe();
		fixture.admit("a");
		fixture.admit("b");
		assert.deepEqual(fixture.log, ["refused", "refused"], `${seamInstall}: never read as an absent seam`);
	}
});

test("an unreadable seam cancels the whole backlog with one refusal and does not poison later input", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.redraw = "drawing";
	for (const name of ["a", "b", "c"]) fixture.admit(name);
	fixture.redraw = "broken";
	fixture.wake();
	assert.deepEqual(fixture.log, ["refused"]);
	fixture.settleRedraw();
	assert.deepEqual(fixture.log, ["refused"], "cancelled work never comes back");
	fixture.redraw = "drawing";
	fixture.admit("d");
	fixture.settleRedraw();
	assert.deepEqual(fixture.writes(), ["d"], "the same watch still wakes this subscription's later input");
});

test("the entry limit admits 128 held operations, refuses the next, and frees with the drain", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.redraw = "drawing";
	const names = Array.from({ length: 128 }, (_unused, index) => `p${index}`);
	for (const name of names) fixture.admit(name);
	assert.equal(fixture.refusals(), 0);
	fixture.admit("over");
	assert.deepEqual(fixture.log, ["refused"], "the refused operation reached no owner code");
	fixture.settleRedraw();
	assert.deepEqual(fixture.writes(), names, "the refusal changed nothing already held");
	fixture.redraw = "drawing";
	for (const name of names) fixture.admit(name);
	assert.equal(fixture.refusals(), 1, "every slot was released");
});

test("the byte limit bounds waiting work exactly and every release path returns its bytes", () => {
	const fixture = new Fixture(10);
	fixture.observe();
	fixture.redraw = "drawing";
	const fill = (label: string): void => {
		const before = fixture.refusals();
		fixture.admit(`${label}-6`, 6);
		fixture.admit(`${label}-4`, 4);
		assert.equal(fixture.refusals(), before, `${label}: exactly the budget is admitted`);
		fixture.admit(`${label}-over`, 1);
		assert.equal(fixture.refusals(), before + 1, `${label}: one byte more is refused`);
	};
	fill("fresh");
	fixture.settleRedraw();
	assert.deepEqual(fixture.writes(), ["fresh-6", "fresh-4"]);

	fixture.redraw = "drawing";
	fill("after writes");
	fixture.revision += 1;
	fixture.settleRedraw();

	fixture.redraw = "drawing";
	fill("after stale discards");
	fixture.redraw = "broken";
	fixture.wake();

	fixture.redraw = "drawing";
	fill("after cancellation");
	fixture.replaceSubscription("two");
	fill("after retirement");
	assert.deepEqual(fixture.writes(), ["fresh-6", "fresh-4"]);
});

test("an operation arriving to an empty backlog is not refused for pressure", () => {
	const fixture = new Fixture(10);
	fixture.observe();
	fixture.admit("large", 11);
	assert.deepEqual(fixture.writes(), ["large"]);
	fixture.redraw = "drawing";
	fixture.admit("held large", 11);
	fixture.admit("small", 1);
	assert.equal(fixture.refusals(), 1, "but it counts in full against what arrives behind it");
});

test("work with no subscription or no valid size is refused before any owner code", () => {
	const fixture = new Fixture();
	fixture.observe();
	for (const byteLength of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) fixture.admit("invalid", byteLength);
	assert.deepEqual(fixture.log, Array.from({ length: 5 }, () => "refused"));
	fixture.subscription = null;
	fixture.admit("orphan");
	assert.equal(fixture.refusals(), 6);
	assert.equal(fixture.reads, 0);
});

test("input admitted from inside any owner callback stays behind the operation being handed off", () => {
	// Read 1 is the pass's own read; read 2 is the last one before the write.
	for (const point of ["read 1", "prepare first", "read 2", "write first"]) {
		const fixture = new Fixture();
		fixture.observe();
		fixture.during.set(point, () => fixture.admit("second"));
		fixture.admit("first");
		assert.deepEqual(
			fixture.log,
			["prepare first", "write first", "prepare second", "write second"],
			`${point}: the first operation reserved its place before the callback ran`,
		);
	}
});

test("an operation inside its handoff still occupies the byte budget", () => {
	for (const point of ["read 1", "prepare first", "read 2", "write first"]) {
		const fixture = new Fixture(10);
		fixture.observe();
		fixture.during.set(point, () => fixture.admit("second", 5));
		fixture.admit("first", 6);
		assert.deepEqual(fixture.writes(), ["first"], point);
		assert.equal(fixture.refusals(), 1, `${point}: the in-flight bytes are still retained`);
	}
});

test("an operation inside its handoff still occupies an entry slot", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.during.set("prepare first", () => {
		for (let index = 0; index < 128; index += 1) fixture.admit(`n${index}`);
	});
	fixture.admit("first");
	assert.equal(fixture.refusals(), 1, "127 fit beside the one in flight and the 128th does not");
	assert.equal(fixture.writes().length, 128);
	assert.equal(fixture.writes().includes("n127"), false);
});

test("a wake from inside a handoff starts no second pass", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.during.set("prepare a", () => fixture.wake());
	fixture.during.set("write a", () => fixture.wake());
	fixture.admit("a");
	assert.deepEqual(fixture.log, ["prepare a", "write a"]);
});

test("the final claim re-proves ownership before and after the last readiness read", () => {
	const losses: ReadonlyArray<readonly [string, (fixture: Fixture) => void]> = [
		["facts moved", (fixture) => { fixture.revision += 1; }],
		["subscription fenced", (fixture) => { fixture.live = false; }],
		["subscription identity changed", (fixture) => { fixture.subscription = "other"; }],
		["lane retired", (fixture) => fixture.lane.retire()],
	];
	for (const [name, lose] of losses) {
		for (const point of ["prepare a", "read 2"]) {
			const fixture = new Fixture();
			fixture.observe();
			fixture.during.set(point, () => lose(fixture));
			fixture.admit("a");
			assert.deepEqual(fixture.writes(), [], `${name} at ${point}: the write is not invoked`);
			assert.equal(fixture.refusals(), 1, `${name} at ${point}: the discard is reported once`);
			assert.equal(
				fixture.reads,
				point === "read 2" ? 2 : 1,
				`${name} at ${point}: readiness is read only for work that is still owned`,
			);
		}
	}
});

test("a redraw that starts during preparation keeps the operation at the front", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.during.set("prepare a", () => {
		fixture.redraw = "drawing";
		fixture.admit("b");
	});
	fixture.admit("a");
	assert.deepEqual(fixture.log, ["prepare a"], "kept: neither written nor refused");
	fixture.settleRedraw();
	assert.deepEqual(fixture.log, ["prepare a", "prepare a", "write a", "prepare b", "write b"],
		"the prepared write is thrown away and the operation is proven again from the start");
});

test("a seam that breaks at the final claim cancels the operation and everything behind it", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.during.set("prepare a", () => {
		fixture.admit("b");
		fixture.redraw = "broken";
	});
	fixture.admit("a");
	assert.deepEqual(fixture.log, ["prepare a", "refused"]);
	fixture.settleRedraw();
	assert.deepEqual(fixture.writes(), []);
});

test("an operation its owner refuses is settled without a second report and the next one proceeds", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.redraw = "drawing";
	fixture.refusedByOwner.add("a");
	fixture.admit("a");
	fixture.admit("b");
	fixture.settleRedraw();
	assert.deepEqual(fixture.log, ["prepare a", "prepare b", "write b"]);
});

test("stale operations are refused one by one while current ones behind them are written", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.redraw = "drawing";
	fixture.admit("old 1");
	fixture.admit("old 2");
	fixture.revision += 1;
	fixture.admit("current");
	fixture.settleRedraw();
	assert.deepEqual(fixture.log, ["refused", "refused", "prepare current", "write current"]);
});

test("a fenced subscription releases its backlog without reading readiness or reporting refusals", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.redraw = "drawing";
	fixture.admit("a");
	const reads = fixture.reads;
	fixture.live = false;
	fixture.settleRedraw();
	assert.equal(fixture.reads, reads);
	fixture.live = true;
	fixture.wake();
	assert.deepEqual(fixture.log, [], "the released work never returns");
});

test("retirement discards held work before it unsubscribes, once, and fences late wakes", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.redraw = "drawing";
	fixture.admit("a");
	fixture.during.set("unsubscribe", () => {
		// The seam's last chance to run code: nothing may be left for it to release.
		fixture.redraw = "settled";
		fixture.wake();
		fixture.lane.drain();
		fixture.lane.retire();
	});
	fixture.lane.retire();
	fixture.lane.retire();
	assert.deepEqual(fixture.log, ["unsubscribe 1"]);

	fixture.subscription = "two";
	fixture.observe();
	fixture.redraw = "drawing";
	fixture.admit("b");
	fixture.redraw = "settled";
	fixture.wake(0);
	assert.deepEqual(fixture.writes(), [], "the retired seam cannot drain its replacement's work");
	fixture.wake(1);
	assert.deepEqual(fixture.writes(), ["b"]);
});

test("a retired lane that had a seam stays closed rather than falling back to direct writes", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.lane.retire();
	fixture.admit("late");
	assert.deepEqual(fixture.log, ["unsubscribe 1", "refused"]);
});

test("an unsubscribe failure is contained and the lane observes the next subscription", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.during.set("unsubscribe", () => {
		throw new Error("synthetic unsubscribe failure");
	});
	assert.doesNotThrow(() => fixture.replaceSubscription("two"));
	fixture.admit("a");
	assert.deepEqual(fixture.writes(), ["a"]);
});

test("a second observation never replaces the live watch", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.observe();
	assert.equal(fixture.wakes.length, 1);
	fixture.lane.retire();
	assert.deepEqual(fixture.log, ["unsubscribe 1"]);
});

test("retirement during seam installation releases the returned watch and adopts nothing", () => {
	const fixture = new Fixture();
	fixture.during.set("install", () => fixture.lane.retire());
	fixture.observe();
	assert.deepEqual(fixture.log, ["unsubscribe 1"], "the watch the retirement could not see is not leaked");
	fixture.admit("a");
	assert.deepEqual(fixture.log, ["unsubscribe 1", "refused"], "and its answer is not used");
});

test("a pass replaced inside a callback leaves the new subscription's work to one clean turn", async () => {
	for (const point of ["read 1", "prepare old", "read 2", "write old"]) {
		const fixture = new Fixture();
		fixture.observe();
		fixture.during.set(point, () => {
			fixture.replaceSubscription("two");
			fixture.admit("new 1");
			fixture.admit("new 2");
		});
		fixture.admit("old");
		const oldWrites = point === "write old" ? ["old"] : [];
		assert.equal(fixture.reads, point === "read 1" || point === "prepare old" ? 1 : 2,
			`${point}: the old pass does not even read the replacement's seam`);
		assert.deepEqual(fixture.writes(), oldWrites, `${point}: the old pass consumes none of the new work`);
		await Promise.resolve();
		assert.deepEqual(fixture.writes(), [...oldWrites, "new 1", "new 2"], `${point}: it crosses once, in order`);
	}
});

test("a replacement made while a stale discard is reported is not drained by the old pass", async () => {
	// The discarded entry has already left the queue here, so only the retirement
	// itself can tell this pass that what it finds next is not its own.
	const fixture = new Fixture();
	fixture.observe();
	fixture.redraw = "drawing";
	fixture.admit("stale");
	fixture.revision += 1;
	fixture.during.set("refused", () => {
		fixture.replaceSubscription("two");
		fixture.admit("new");
	});
	fixture.redraw = "settled";
	fixture.lane.drain();
	assert.deepEqual(fixture.log, ["refused", "unsubscribe 1"]);
	await Promise.resolve();
	assert.deepEqual(fixture.writes(), ["new"]);
});

test("input admitted while a final-claim cancellation is reported waits for a clean turn", async () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.during.set("prepare a", () => {
		fixture.redraw = "broken";
	});
	fixture.during.set("refused", () => {
		fixture.redraw = "settled";
		fixture.admit("b");
	});
	fixture.admit("a");
	assert.deepEqual(fixture.log, ["prepare a", "refused"], "the cancelled pass owns nothing admitted after it");
	await Promise.resolve();
	assert.deepEqual(fixture.writes(), ["b"]);
});

test("the clean turn after a replacement re-proves everything and writes nothing for a retired lane", async () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.during.set("read 1", () => {
		fixture.replaceSubscription("two");
		fixture.admit("new");
	});
	fixture.admit("old");
	fixture.lane.retire();
	await Promise.resolve();
	assert.deepEqual(fixture.writes(), []);
});

test("a handoff that throws ends its pass and is never replayed", () => {
	const fixture = new Fixture();
	fixture.observe();
	fixture.during.set("write a", () => {
		throw new Error("synthetic handoff failure");
	});
	assert.throws(() => fixture.admit("a"), /synthetic handoff failure/);
	fixture.wake();
	assert.deepEqual(fixture.writes(), ["a"], "an uncertain write is not attempted a second time");
	fixture.replaceSubscription("two");
	fixture.admit("b");
	assert.deepEqual(fixture.writes(), ["a", "b"], "retirement clears it and the lane is usable again");
});
