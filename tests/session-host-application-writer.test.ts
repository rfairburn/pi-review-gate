import assert from "node:assert/strict";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
	APPLICATION_LOG_FILENAME,
	APPLICATION_LOG_MAX_FILE_BYTES,
	APPLICATION_LOG_RETAINED_FILES,
	APPLICATION_LOG_SCHEMA,
	ApplicationLogWriter,
	TERMINAL_DIAGNOSTICS_FILENAME,
} from "../src/session-host/terminal-diagnostics-log";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

const SCRATCH = join(process.cwd(), "node_modules", ".cache", "session-host-application-writer-tests");
const SMALL_FILE_BYTES = 1024;
const SMALL_LINE_BYTES = 512;

function agentDir(): string {
	mkdirSync(SCRATCH, { recursive: true });
	return mkdtempSync(join(SCRATCH, "agent-"));
}

function stateDir(dir: string): string {
	return join(dir, "session-host");
}

function lines(path: string): Record<string, unknown>[] {
	return readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function applicationNames(dir: string): string[] {
	return readdirSync(stateDir(dir))
		.filter((name) => name === APPLICATION_LOG_FILENAME || name.startsWith(`${APPLICATION_LOG_FILENAME}.`))
		.sort();
}

function event(sequence: number): Record<string, unknown> {
	return {
		event: "lifecycle",
		level: "info",
		correlationId: `corr-${sequence}`,
		sequence,
		detail: "x".repeat(48),
	};
}

function writer(dir: string, retainedFiles = 3): ApplicationLogWriter {
	return new ApplicationLogWriter({
		agentDir: dir,
		maxFileBytes: SMALL_FILE_BYTES,
		maxLineBytes: SMALL_LINE_BYTES,
		retainedFiles,
		now: () => 0,
	});
}

function appendMany(log: ApplicationLogWriter, count: number, first = 0): void {
	for (let index = 0; index < count; index += 1) log.appendEvent(event(first + index));
}

async function assertClosed(log: ApplicationLogWriter): Promise<void> {
	assert.deepEqual(await log.close(), { settled: true, flushed: true, status: "ok" });
}

test("application defaults and close result preserve the terminal writer contract", async () => {
	assert.equal(APPLICATION_LOG_FILENAME, "application.jsonl");
	assert.equal(APPLICATION_LOG_SCHEMA, "pi-review-gate.session-host.application.v1");
	assert.equal(APPLICATION_LOG_MAX_FILE_BYTES, 10 * 1024 * 1024);
	assert.equal(APPLICATION_LOG_RETAINED_FILES, 5);
	const dir = agentDir();
	try {
		const quiet = writer(dir);
		assert.deepEqual(await quiet.close(), { settled: true, flushed: true, status: "ok" });
		assert.equal(existsSync(stateDir(dir)), false);

		const log = writer(dir, 1);
		log.appendEvent({ event: "waiting", level: "info", correlationId: "corr-1", state: "waiting" });
		await assertClosed(log);
		const entries = lines(ApplicationLogWriter.pathFor(dir));
		assert.deepEqual(entries.map((entry) => entry.event), ["host-run", "waiting", "host-run-end"]);
		for (const entry of entries) {
			assert.equal(entry.schema, APPLICATION_LOG_SCHEMA);
			assert.equal(entry.run, entries[0]!.run);
			assert.equal(typeof entry.time, "string");
		}
		assert.equal(entries[0]!.level, "info");
		assert.equal(entries[2]!.level, "info");
		assert.equal("identity" in entries[0]!, false, "no duplicate identity document");
		assert.equal("kind" in entries[0]!, false, "application records use event, not a compatibility kind mirror");
		assert.deepEqual(entries[2]!.totals, { records: 1, suppressed: 0, dropped: 0 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("application dropped controls retain event, level, and machine-readable totals", async () => {
	const dir = agentDir();
	try {
		const log = new ApplicationLogWriter({
			agentDir: dir,
			maxFileBytes: APPLICATION_LOG_MAX_FILE_BYTES,
			maxQueuedLines: 1,
			now: () => 0,
		});
		appendMany(log, 50);
		await assertClosed(log);
		const entries = lines(ApplicationLogWriter.pathFor(dir));
		const dropped = entries.filter((entry) => entry.event === "dropped");
		assert.ok(dropped.length > 0);
		for (const entry of dropped) {
			assert.equal(entry.level, "warn");
			assert.equal(typeof entry.count, "number");
		}
		const end = entries.find((entry) => entry.event === "host-run-end")!;
		assert.equal(end.level, "info");
		assert.deepEqual(end.totals, {
			records: 50,
			suppressed: 0,
			dropped: dropped.reduce((sum, entry) => sum + (entry.count as number), 0),
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("oversized application events use truthful omission records", async () => {
	const dir = agentDir();
	try {
		const log = new ApplicationLogWriter({
			agentDir: dir,
			maxFileBytes: APPLICATION_LOG_MAX_FILE_BYTES,
			maxLineBytes: SMALL_LINE_BYTES,
			now: () => 0,
		});
		const payload = "secret-payload-".repeat(256);
		log.appendEvent({ event: "oversized", level: "info", correlationId: "corr-oversized", payload });
		await assertClosed(log);
		const path = ApplicationLogWriter.pathFor(dir);
		const raw = readFileSync(path, "utf8");
		const entries = lines(path);
		const omitted = entries.find((entry) => entry.event === "event-omitted");
		assert.ok(omitted);
		assert.equal(omitted.reason, "record-too-large");
		assert.equal(omitted.level, "warn");
		assert.equal(omitted.omittedEvent, "oversized");
		assert.equal("payload" in omitted, false);
		assert.equal(raw.includes("secret-payload"), false);
		assert.equal(entries.some((entry) => entry.event === "dropped" && entry.reason === "writer-backlog"), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("multiple application segments are ordered oldest first and do not touch terminal logs", async () => {
	const dir = agentDir();
	try {
		const state = stateDir(dir);
		mkdirSync(state, { mode: 0o700 });
		const terminalActive = join(state, TERMINAL_DIAGNOSTICS_FILENAME);
		const terminalSlot = join(state, `${TERMINAL_DIAGNOSTICS_FILENAME}.1`);
		writeFileSync(terminalActive, "terminal active sentinel\n", { mode: 0o600 });
		writeFileSync(terminalSlot, "terminal slot sentinel\n", { mode: 0o600 });

		const log = writer(dir, 3);
		appendMany(log, 100);
		await assertClosed(log);
		assert.deepEqual(applicationNames(dir), [
			APPLICATION_LOG_FILENAME,
			`${APPLICATION_LOG_FILENAME}.1`,
			`${APPLICATION_LOG_FILENAME}.2`,
		]);
		const sequences: number[] = [];
		for (const name of [`${APPLICATION_LOG_FILENAME}.2`, `${APPLICATION_LOG_FILENAME}.1`, APPLICATION_LOG_FILENAME]) {
			const path = join(state, name);
			assert.ok(lstatSync(path).size <= SMALL_FILE_BYTES, `${name} stays within its bound`);
			const entries = lines(path);
			assert.equal(entries[0]!.schema, APPLICATION_LOG_SCHEMA);
			assert.equal(entries[0]!.event, "host-run");
			assert.equal(entries[0]!.level, "info");
			assert.equal(typeof entries[0]!.segment, "number");
			for (const entry of entries) {
				if (entry.event === "lifecycle") sequences.push(entry.sequence as number);
			}
		}
		assert.ok(sequences.length > 0);
		assert.ok(sequences[0]! > 0, "oldest records were rotated away");
		assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b));
		assert.equal(sequences.at(-1), 99);
		assert.equal(readFileSync(terminalActive, "utf8"), "terminal active sentinel\n");
		assert.equal(readFileSync(terminalSlot, "utf8"), "terminal slot sentinel\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("retainedFiles count one is valid and rotates without numbered files", async () => {
	const dir = agentDir();
	try {
		const log = writer(dir, 1);
		appendMany(log, 40);
		await assertClosed(log);
		assert.deepEqual(applicationNames(dir), [APPLICATION_LOG_FILENAME]);
		const entries = lines(ApplicationLogWriter.pathFor(dir));
		assert.equal(entries[0]!.event, "host-run");
		assert.ok((entries[0]!.segment as number) > 1, "the single retained file is a later segment");
		assert.equal(entries.at(-1)!.event, "host-run-end");
		assert.equal(entries.at(-1)!.level, "info");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("reduced retention is reconciled when an existing application log opens", async () => {
	const dir = agentDir();
	try {
		const seed = writer(dir, 5);
		appendMany(seed, 140);
		await assertClosed(seed);
		assert.equal(applicationNames(dir).length, 5);

		const reduced = writer(dir, 2);
		reduced.appendEvent(event(1000));
		await assertClosed(reduced);
		assert.deepEqual(applicationNames(dir), [APPLICATION_LOG_FILENAME, `${APPLICATION_LOG_FILENAME}.1`]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an unknown application slot is refused without touching terminal files", async () => {
	const dir = agentDir();
	try {
		const state = stateDir(dir);
		mkdirSync(state, { mode: 0o700 });
		const terminalActive = join(state, TERMINAL_DIAGNOSTICS_FILENAME);
		writeFileSync(terminalActive, "terminal sentinel\n", { mode: 0o600 });

		const seed = writer(dir, 1);
		seed.appendEvent(event(1));
		await assertClosed(seed);
		const active = ApplicationLogWriter.pathFor(dir);
		const unknown = join(state, `${APPLICATION_LOG_FILENAME}.2`);
		writeFileSync(unknown, "foreign application slot\n", { mode: 0o600 });

		const seen: unknown[][] = [];
		const log = new ApplicationLogWriter({
			agentDir: dir,
			maxFileBytes: SMALL_FILE_BYTES,
			maxLineBytes: SMALL_LINE_BYTES,
			retainedFiles: 3,
			now: () => 0,
			onStatus: (...args) => { seen.push(args); },
		});
		appendMany(log, 40);
		assert.deepEqual(await log.close(), {
			settled: true,
			flushed: false,
			status: "failed",
			failure: "unrecognized-log-file",
		});
		assert.deepEqual(seen, [["failed", "unrecognized-log-file"]]);
		assert.equal(readFileSync(unknown, "utf8"), "foreign application slot\n");
		assert.ok(lines(active).length > 0, "the owned active file is kept, not truncated");
		assert.equal(readFileSync(terminalActive, "utf8"), "terminal sentinel\n");
		assert.equal(existsSync(join(state, `${APPLICATION_LOG_FILENAME}.1`)), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a refused fresh application open leaves no empty active file", async () => {
	const dir = agentDir();
	try {
		const state = stateDir(dir);
		mkdirSync(state, { mode: 0o700 });
		const foreign = join(state, `${APPLICATION_LOG_FILENAME}.2`);
		writeFileSync(foreign, "foreign application slot\n", { mode: 0o600 });

		const log = writer(dir, 3);
		log.appendEvent(event(1));
		assert.deepEqual(await log.close(), {
			settled: true,
			flushed: false,
			status: "failed",
			failure: "unrecognized-log-file",
		});
		assert.equal(existsSync(ApplicationLogWriter.pathFor(dir)), false);
		assert.equal(readFileSync(foreign, "utf8"), "foreign application slot\n");

		rmSync(foreign);
		const recovered = writer(dir, 3);
		recovered.appendEvent(event(2));
		await assertClosed(recovered);
		assert.ok(lines(ApplicationLogWriter.pathFor(dir)).length > 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("unrecognized case-variant rotation destinations are never overwritten", async () => {
	const dir = agentDir();
	try {
		const seed = writer(dir, 1);
		seed.appendEvent(event(1));
		await assertClosed(seed);
		const state = stateDir(dir);
		const canonical = join(state, `${APPLICATION_LOG_FILENAME}.1`);
		const variant = join(state, "Application.JSONL.1");
		const foreign = "foreign case-variant slot\n";
		writeFileSync(variant, foreign, { mode: 0o600 });
		let caseInsensitive = true;
		try {
			lstatSync(canonical);
		} catch {
			caseInsensitive = false;
		}

		const log = writer(dir, 3);
		appendMany(log, 40);
		const closed = await log.close();
		assert.equal(readFileSync(variant, "utf8"), foreign);
		if (caseInsensitive) {
			assert.deepEqual(closed, {
				settled: true,
				flushed: false,
				status: "failed",
				failure: "unrecognized-log-file",
			});
		} else {
			assert.deepEqual(closed, { settled: true, flushed: true, status: "ok" });
			assert.equal(lines(canonical)[0]!.schema, APPLICATION_LOG_SCHEMA);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a very large retention count does not drive a config-sized rotation loop", async () => {
	const dir = agentDir();
	try {
		const log = writer(dir, Number.MAX_SAFE_INTEGER);
		appendMany(log, 30);
		await assertClosed(log);
		assert.ok(applicationNames(dir).length >= 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
