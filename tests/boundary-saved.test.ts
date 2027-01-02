/**
 * The local Saved owner: which catalog may authorize a search, open, or
 * deletion, and how each request's lifetime ends.
 *
 * Catalogs are minted by the real listing over small files in a temporary agent
 * directory, and deletions run the real trash/unlink stages with their process
 * and unlink calls replaced. The picker, host, and frame are fakes that record
 * every call in order, so a case can state exactly what happened and when.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createLocalSavedOperations,
  type LocalSavedCatalogInputs,
  type LocalSavedOperations,
  type LocalSavedPicker,
} from "../src/session-host/local-saved-operations";
import type { StartedSessionOutcome } from "../src/session-host/owning-host-service";
import { deleteSavedSessionFile, type SavedSessionDeletionOptions } from "../src/session-host/saved-deletion";
import {
  admitSavedSession,
  listSavedSessions,
  validateSavedSessionDeletion,
  type SavedSessionCatalog,
  type SavedSessionDeletionRefusalReason,
  type SavedSessionRefusalReason,
  type SavedSessionRow,
} from "../src/session-host/saved-sessions";
import type { SidebarSavedRow } from "../src/session-host/sidebar-saved-types";

import { closeWithSignal, createHarness, ENTER, nextTurn, plain, ready } from "./helpers/session-host-main-harness";

const PICKER = 10;
// Quoted phrases match literally; a bare word could match the temporary path by chance.
const ONLY_ALPHA = "\"alpha\"";
const ONLY_BETA = "\"beta\"";
const START_FAILURE = "fixture: session could not be started";
const GONE = "That saved conversation is no longer available; reopen the list";
const DELETE_GONE = "The saved conversation is no longer available; reopen the picker";
const LIST_CHANGED = "The saved list changed; reopen Saved conversations before deleting";
const ALREADY_OPEN = "That saved conversation is already open in this host";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}

/** Let every already-settled promise reach the owner. */
const settled = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

/** Two saved conversations, "alpha" (newest) and "beta", in a private agent directory. */
class SavedFiles {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "rgs-")));
  readonly agentDir = join(this.root, "agent");
  readonly workspace = join(this.root, "work");
  private readonly project = join(this.agentDir, "sessions", "project");

  constructor() {
    mkdirSync(this.project, { recursive: true });
    mkdirSync(this.workspace);
    for (const id of ["alpha", "beta"]) {
      writeFileSync(this.path(id), `${JSON.stringify({ type: "session", id, cwd: this.workspace })}\n`);
    }
  }

  path(id: string): string {
    return join(this.project, `${id}.jsonl`);
  }

  catalog(): Promise<SavedSessionCatalog> {
    return listSavedSessions({
      agentDir: this.agentDir,
      listAll: async () => ["alpha", "beta"].map((id, age) => ({
        path: this.path(id),
        id,
        cwd: this.workspace,
        name: id,
        created: new Date(0),
        modified: new Date(Date.UTC(2025, 0, 2 - age)),
        messageCount: 0,
        firstMessage: "",
        allMessagesText: "",
      })),
    });
  }
}

/** One open picker: the facts the owner reads and a record of what it was told. */
class FakePicker implements LocalSavedPicker {
  savedPickerRequestId: number | undefined = PICKER;
  savedQuery = "";
  savedQueryRevisionNumber = 0;
  /** The deletion the picker is checking, or has confirmed on its written dialog. */
  checking: number | undefined;
  confirmed: number | undefined;
  acceptsLists = true;
  rows: readonly SidebarSavedRow[] = [];

  constructor(private readonly events: string[], private readonly name = "picker") {}

  private note(event: string): void {
    this.events.push(`${this.name}: ${event}`);
  }

  completeSavedList(requestId: number, rows: readonly SidebarSavedRow[], issueCount: number, pickerId = requestId): boolean {
    this.note(`list ${requestId}/${pickerId} [${rows.map((row) => row.id).join()}] issues ${issueCount}`);
    if (this.acceptsLists) this.rows = rows;
    return this.acceptsLists;
  }

  failSavedList(requestId: number, message: string): void {
    this.note(`list-failed ${requestId} ${message}`);
  }

  completeSavedSearch(pickerId: number, revision: number, rows: readonly SidebarSavedRow[]): boolean {
    this.note(`search ${pickerId}@${revision} [${rows.map((row) => row.id).join()}]`);
    return true;
  }

  completeSavedOpen(requestId: number, id: string): void {
    this.note(`opened ${requestId} ${id}`);
  }

  failSavedOpen(requestId: number, message: string): void {
    this.note(`open-failed ${requestId} ${message}`);
  }

  isSavedDeletePreparationCurrent(requestId: number): boolean {
    return this.checking === requestId;
  }

  completeSavedDeleteCheck(requestId: number, allowed: boolean, message?: string): boolean {
    this.note(`delete-check ${requestId} ${allowed ? "allowed" : message}`);
    return true;
  }

  isSavedDeleteConfirmationCurrent(requestId: number): boolean {
    return this.confirmed === requestId;
  }

  completeSavedDelete(requestId: number, message: string, refresh: boolean): boolean {
    this.note(`deleted ${requestId} ${message}${refresh ? " +refresh" : ""}`);
    return true;
  }
}

interface Listing {
  readonly inputs: LocalSavedCatalogInputs & { readonly signal: AbortSignal };
  readonly result: Deferred<SavedSessionCatalog>;
}

/** The owner over fake ports. Each public field is a live fact a case may change. */
class Fixture {
  readonly files = new SavedFiles();
  readonly events: string[] = [];
  readonly listings: Listing[] = [];
  readonly starts: { readonly file: string | undefined; readonly workspace: string | undefined; readonly result: Deferred<StartedSessionOutcome> }[] = [];
  picker: FakePicker | undefined = new FakePicker(this.events);
  manager: object | undefined = { name: "manager" };
  inputs: LocalSavedCatalogInputs | undefined = {
    agentDir: this.files.agentDir, piExecutable: "pi", expectedPiVersion: "1.0.0",
  };
  shutdown = false;
  negotiated = true;
  dialogWritten = true;
  listThrows = false;
  openRefusal: SavedSessionRefusalReason | undefined;
  deleteRefusal: SavedSessionDeletionRefusalReason | undefined;
  trash: () => number = () => 1;
  deletions = 0;
  readonly saved: LocalSavedOperations;

  constructor() {
    const fixture = this;
    const note = (event: string) => (): void => { this.events.push(event); };
    this.saved = createLocalSavedOperations({
      picker: () => this.picker,
      host: {
        owner: () => this.manager,
        catalogInputs: () => this.inputs,
        listCatalog: (inputs) => {
          this.events.push("host: list");
          if (this.listThrows) throw new Error("no SDK");
          const result = deferred<SavedSessionCatalog>();
          this.listings.push({ inputs, result });
          return result.promise;
        },
        sessions: {
          admitSavedConversation(catalog, row) {
            fixture.events.push(`host: admit ${row.id}`);
            return fixture.openRefusal === undefined
              ? admitSavedSession(catalog, row)
              : { status: "refused", reason: fixture.openRefusal };
          },
          startSession(options) {
            fixture.events.push(`host: start ${options.savedSession?.sessionId}`);
            const result = deferred<StartedSessionOutcome>();
            fixture.starts.push({ file: options.savedSession?.file, workspace: options.workspace, result });
            return result.promise;
          },
          validateSavedConversationDeletion(catalog, row) {
            fixture.events.push(`host: validate ${row.id}`);
            return fixture.deleteRefusal ?? validateSavedSessionDeletion(catalog, row);
          },
        },
        deleteFile: (file, options) => this.deleteFile(file, options),
      },
      frame: {
        provesDelete: () => this.dialogWritten,
        revokeDelete: note("revoke-delete"),
        invalidatePointer: note("pointer"),
        redraw: note("redraw"),
        relayout: note("relayout"),
        syncRoster: note("roster"),
      },
      lifecycle: { shutdownRequested: () => this.shutdown, negotiated: () => this.negotiated },
      startFailureNotice: START_FAILURE,
    });
  }

  /** The real two-stage deletion; only its `trash` process and unlink are replaced. */
  private deleteFile(file: string, options: SavedSessionDeletionOptions): ReturnType<typeof deleteSavedSessionFile> {
    this.deletions += 1;
    const trash = (): unknown => {
      this.events.push("trash");
      return { status: this.trash(), stderr: "" };
    };
    return deleteSavedSessionFile(file, {
      ...options,
      spawnSync: trash as unknown as SavedSessionDeletionOptions["spawnSync"],
      unlink: (path) => {
        this.events.push("unlink");
        rmSync(path);
      },
    });
  }

  get ui(): FakePicker {
    assert.ok(this.picker, "the fixture has an open picker");
    return this.picker;
  }

  /** The events since the last call. */
  take(): string[] {
    return this.events.splice(0);
  }

  /** List once and have the picker accept the result. */
  async listed(requestId = PICKER): Promise<SavedSessionCatalog> {
    this.saved.handle({ type: "saved-list", requestId });
    const catalog = await this.files.catalog();
    this.listings[this.listings.length - 1].result.resolve(catalog);
    await settled();
    this.take();
    return catalog;
  }

  row(catalog: SavedSessionCatalog, id: string): SavedSessionRow {
    const row = catalog.rows.find((candidate) => candidate.id === id);
    assert.ok(row, `the catalog lists ${id}`);
    return row;
  }

  open(requestId: number, row: SavedSessionRow): void {
    this.saved.handle({ type: "saved-open", requestId, file: row.file, sessionId: row.id });
  }

  prepare(requestId: number, row: SavedSessionRow): void {
    this.ui.checking = requestId;
    this.saved.handle({ type: "saved-delete-prepare", pickerId: PICKER, requestId, id: row.id, file: row.file, revision: 0 });
  }

  confirm(requestId: number, row: SavedSessionRow): void {
    this.ui.confirmed = requestId;
    this.saved.handle({ type: "saved-delete", pickerId: PICKER, requestId, id: row.id, file: row.file, revision: 0 });
  }
}

function savedTest(name: string, run: (fixture: Fixture) => Promise<void>): void {
  test(name, async () => {
    const fixture = new Fixture();
    try {
      await run(fixture);
    } finally {
      rmSync(fixture.files.root, { recursive: true, force: true });
    }
  });
}

// --- Listing. ---

test("Main reports an unavailable Saved list if reading the captured Pi executable fails", async () => {
  let unavailable = false;
  let reads = 0;
  let calls = 0;
  const harness = createHarness({}, {
    resolvePi: () => ({
      get file() {
        if (unavailable) {
          reads++;
          throw new Error("Pi executable unavailable");
        }
        return "/synthetic/pi";
      },
      version: "1.0.4",
    }),
    listSavedCatalog: async () => { calls++; throw new Error("unexpected listing"); },
  });
  await ready(harness);
  try {
    unavailable = true;
    harness.terminal.emitInput("\x1b[A");
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    await nextTurn();
    assert.equal(reads, 1);
    assert.equal(calls, 0);
    assert.match(plain(harness.writer.frames.at(-1)?.frame), /unavailable/);
  } finally {
    unavailable = false;
    await closeWithSignal(harness);
  }
});

savedTest("a listing revokes old authority before it starts and binds its catalog only once accepted", async (f) => {
  f.saved.handle({ type: "saved-list", requestId: PICKER });
  assert.deepEqual(f.take(), ["revoke-delete", "pointer", "host: list", "relayout", "redraw"]);
  const { signal, ...inputs } = f.listings[0].inputs;
  assert.deepEqual(inputs, f.inputs);
  assert.equal(signal.aborted, false);

  const catalog = await f.files.catalog();
  f.listings[0].result.resolve(catalog);
  await settled();
  assert.deepEqual(f.take(), ["picker: list 10/10 [alpha,beta] issues 0", "pointer", "redraw"]);
  assert.deepEqual(f.ui.rows[0], {
    id: "alpha", file: f.row(catalog, "alpha").file, caption: "alpha", cwd: f.files.workspace,
  }, "the picker receives display fields only");
});

savedTest("a listing request for a picker that is not open does nothing", async (f) => {
  f.saved.handle({ type: "saved-list", requestId: 99 });
  f.saved.handle({ type: "saved-refresh", requestId: 11, pickerId: 99 });
  f.picker = undefined;
  f.saved.handle({ type: "saved-list", requestId: PICKER });
  assert.deepEqual(f.take(), []);
});

savedTest("a result the picker refuses never becomes its catalog", async (f) => {
  f.ui.acceptsLists = false;
  const catalog = await f.listed();
  f.open(11, f.row(catalog, "alpha"));
  assert.deepEqual(f.take(), [`picker: open-failed 11 ${GONE}`, "redraw", "redraw"]);
});

savedTest("a refresh aborts the older listing, whose late result is ignored", async (f) => {
  f.saved.handle({ type: "saved-list", requestId: PICKER });
  f.saved.handle({ type: "saved-refresh", requestId: 11, pickerId: PICKER });
  assert.deepEqual(f.listings.map(({ inputs }) => inputs.signal.aborted), [true, false]);
  f.take();

  const older = await f.files.catalog();
  const newer = await f.files.catalog();
  f.listings[1].result.resolve(newer);
  await settled();
  assert.deepEqual(f.take(), ["picker: list 11/10 [alpha,beta] issues 0", "pointer", "redraw"]);
  f.listings[0].result.resolve(older);
  await settled();
  assert.deepEqual(f.take(), []);

  f.open(12, f.row(newer, "beta"));
  assert.deepEqual(f.take(), ["host: admit beta", "host: start beta", "redraw"], "the newer catalog stays bound");
});

savedTest("a started refresh leaves no catalog to search, open, or delete from", async (f) => {
  const catalog = await f.listed();
  const alpha = f.row(catalog, "alpha");
  f.saved.handle({ type: "saved-refresh", requestId: 11, pickerId: PICKER });
  f.take();
  f.saved.handle({ type: "saved-search", pickerId: PICKER, revision: 0, query: "" });
  assert.deepEqual(f.take(), []);
  f.open(12, alpha);
  assert.deepEqual(f.take(), [`picker: open-failed 12 ${GONE}`, "redraw", "redraw"]);
  f.prepare(13, alpha);
  assert.deepEqual(f.take(), ["revoke-delete", "pointer", `picker: delete-check 13 ${DELETE_GONE}`, "redraw"]);
  f.confirm(13, alpha);
  assert.deepEqual(f.take(), ["picker: deleted 13 The saved list changed; no file was deleted", "redraw"]);
  assert.equal(f.deletions, 0);
});

const SUPERSEDED: readonly (readonly [string, (f: Fixture) => void])[] = [
  ["shutdown", (f) => { f.shutdown = true; }],
  ["another manager", (f) => { f.manager = {}; }],
  ["another sidebar", (f) => { f.picker = new FakePicker(f.events, "other"); }],
  ["another picker", (f) => { f.ui.savedPickerRequestId = 20; }],
  ["its own cancellation", (f) => { f.saved.handle({ type: "saved-cancel", requestId: PICKER }); }],
];
for (const [cause, supersede] of SUPERSEDED) {
  savedTest(`a listing superseded by ${cause} reports neither success nor failure`, async (f) => {
    for (const settle of [
      async (listing: Listing) => { listing.result.resolve(await f.files.catalog()); },
      async (listing: Listing) => { listing.result.reject(new Error("unreadable")); },
    ]) {
      f.shutdown = false;
      f.picker = new FakePicker(f.events);
      f.saved.handle({ type: "saved-list", requestId: PICKER });
      supersede(f);
      f.take();
      await settle(f.listings[f.listings.length - 1]);
      await settled();
      assert.deepEqual(f.take(), []);
    }
  });
}

savedTest("a rejected and a throwing listing both end as unavailable", async (f) => {
  const failure = ["picker: list-failed 10 Saved conversations are unavailable in this host", "pointer", "redraw"];
  f.saved.handle({ type: "saved-list", requestId: PICKER });
  f.take();
  f.listings[0].result.reject(new Error("unreadable"));
  await settled();
  assert.deepEqual(f.take(), failure);

  f.listThrows = true;
  f.saved.handle({ type: "saved-list", requestId: PICKER });
  assert.deepEqual(f.take(), ["revoke-delete", "pointer", "host: list", "relayout", "redraw"]);
  await settled();
  assert.deepEqual(f.take(), failure);
});

savedTest("a refresh that cannot start keeps the accepted catalog", async (f) => {
  const catalog = await f.listed();
  f.inputs = undefined;
  f.saved.handle({ type: "saved-refresh", requestId: 11, pickerId: PICKER });
  assert.deepEqual(f.take(), [
    "revoke-delete", "picker: list-failed 11 Saved conversations are unavailable in this host", "redraw", "redraw",
  ]);
  f.open(12, f.row(catalog, "alpha"));
  assert.deepEqual(f.take(), ["host: admit alpha", "host: start alpha", "redraw"]);
});

// --- Search. ---

savedTest("a search answers only the picker's current query, without listing again", async (f) => {
  await f.listed();
  f.ui.savedQuery = ONLY_BETA;
  f.ui.savedQueryRevisionNumber = 2;
  f.saved.handle({ type: "saved-search", pickerId: PICKER, revision: 1, query: ONLY_BETA });
  f.saved.handle({ type: "saved-search", pickerId: PICKER, revision: 2, query: "\"bet\"" });
  f.saved.handle({ type: "saved-search", pickerId: 20, revision: 2, query: ONLY_BETA });
  assert.deepEqual(f.take(), []);
  f.saved.handle({ type: "saved-search", pickerId: PICKER, revision: 2, query: ONLY_BETA });
  assert.deepEqual(f.take(), ["revoke-delete", "pointer", "picker: search 10@2 [beta]", "redraw"]);
});

savedTest("a listing that settles after the query changed is filtered by the new query", async (f) => {
  f.saved.handle({ type: "saved-list", requestId: PICKER });
  f.ui.savedQuery = ONLY_BETA;
  f.take();
  f.listings[0].result.resolve(await f.files.catalog());
  await settled();
  assert.deepEqual(f.take(), ["picker: list 10/10 [beta] issues 0", "pointer", "redraw"]);
});

// --- Dismissal. ---

savedTest("dismissal drops the catalog and listing but lets an admitted open finish", async (f) => {
  const catalog = await f.listed();
  const alpha = f.row(catalog, "alpha");
  f.open(11, alpha);
  f.saved.handle({ type: "saved-dismiss", pickerId: 99 });
  assert.equal(f.saved.pendingOpens().length, 1);
  f.take();

  f.saved.handle({ type: "saved-dismiss", pickerId: PICKER });
  assert.deepEqual(f.take(), ["revoke-delete", "pointer"]);
  f.open(12, alpha);
  assert.deepEqual(f.take(), [`picker: open-failed 12 ${GONE}`, "redraw", "redraw"]);

  // The child reports to whichever sidebar is live when it comes up.
  f.picker = new FakePicker(f.events, "later");
  f.starts[0].result.resolve({ status: "started", id: "42" });
  await settled();
  assert.deepEqual(f.take(), ["later: opened 11 42", "roster", "relayout"]);
  assert.deepEqual(f.saved.pendingOpens(), []);
});

savedTest("only the open picker's dismissal aborts its listing", async (f) => {
  f.saved.handle({ type: "saved-list", requestId: PICKER });
  f.saved.handle({ type: "saved-dismiss", pickerId: 99 });
  f.saved.handle({ type: "saved-cancel", requestId: 99 });
  assert.equal(f.listings[0].inputs.signal.aborted, false);
  f.saved.handle({ type: "saved-dismiss", pickerId: PICKER });
  assert.equal(f.listings[0].inputs.signal.aborted, true);
});

// --- Open. ---

savedTest("an open starts the admitted file in its own workspace", async (f) => {
  const alpha = f.row(await f.listed(), "alpha");
  f.open(11, alpha);
  assert.deepEqual(f.take(), ["host: admit alpha", "host: start alpha", "redraw"]);
  assert.equal(f.starts[0].file, alpha.file);
  assert.equal(f.starts[0].workspace, f.files.workspace);
});

savedTest("an open refuses a row outside the query and one the host will not admit", async (f) => {
  const alpha = f.row(await f.listed(), "alpha");
  f.ui.savedQuery = ONLY_BETA;
  f.open(11, alpha);
  assert.deepEqual(f.take(), [`picker: open-failed 11 ${GONE}`, "redraw", "redraw"]);
  f.ui.savedQuery = "";
  f.openRefusal = "replaced-file";
  f.open(12, alpha);
  assert.deepEqual(f.take(), [
    "host: admit alpha",
    "picker: open-failed 12 That saved conversation changed since it was listed; reopen the list",
    "redraw", "redraw",
  ]);
  assert.deepEqual(f.starts, []);
});

savedTest("each start outcome has its own notice and effects", async (f) => {
  const alpha = f.row(await f.listed(), "alpha");
  const cases: readonly (readonly [(result: Deferred<StartedSessionOutcome>) => void, readonly string[]])[] = [
    [(r) => r.resolve({ status: "started", id: "42" }), ["picker: opened 11 42", "roster", "relayout"]],
    [(r) => r.resolve({ status: "not-ready" }), [`picker: open-failed 11 ${START_FAILURE}`, "roster", "relayout"]],
    [(r) => r.resolve({ status: "failed" }), [`picker: open-failed 11 ${START_FAILURE}`, "redraw"]],
    [(r) => r.resolve({ status: "duplicate" }), [`picker: open-failed 11 ${ALREADY_OPEN}`, "redraw"]],
    [(r) => r.resolve({ status: "unavailable" }), []],
    [(r) => r.reject(new Error("spawn failed")), [`picker: open-failed 11 ${START_FAILURE}`, "redraw"]],
    [(r) => r.reject(new Error("already open in this host")), [`picker: open-failed 11 ${ALREADY_OPEN}`, "redraw"]],
  ];
  for (const [settle, expected] of cases) {
    f.open(11, alpha);
    f.take();
    settle(f.starts[f.starts.length - 1].result);
    await settled();
    assert.deepEqual(f.take(), expected);
    assert.deepEqual(f.saved.pendingOpens(), []);
  }
});

savedTest("opens wait for startup, then launch once in request order against the live picker", async (f) => {
  const catalog = await f.listed();
  f.negotiated = false;
  f.open(12, f.row(catalog, "beta"));
  f.open(11, f.row(catalog, "alpha"));
  assert.deepEqual(f.take(), ["redraw", "redraw"]);
  f.negotiated = true;
  f.ui.savedQuery = ONLY_ALPHA;
  f.saved.launchDeferredOpens();
  assert.deepEqual(f.take(), [`picker: open-failed 12 ${GONE}`, "redraw", "host: admit alpha", "host: start alpha"]);
  f.saved.launchDeferredOpens();
  assert.deepEqual(f.take(), []);
});

savedTest("an open needs a live manager", async (f) => {
  const alpha = f.row(await f.listed(), "alpha");
  f.manager = undefined;
  f.open(11, alpha);
  assert.deepEqual(f.take(), []);
});

// --- Shutdown. ---

savedTest("shutdown forgets deferred opens, aborts listings, and still exposes started ones", async (f) => {
  const catalog = await f.listed();
  f.open(11, f.row(catalog, "alpha"));
  f.negotiated = false;
  f.open(12, f.row(catalog, "beta"));
  f.saved.handle({ type: "saved-refresh", requestId: 13, pickerId: PICKER });
  f.shutdown = true;
  f.saved.revokeCatalog();
  f.saved.dispose();
  assert.equal(f.listings[1].inputs.signal.aborted, true);
  const pending = f.saved.pendingOpens();
  assert.equal(pending.length, 1);
  f.take();

  f.shutdown = false; // Prove the deferred open is gone, not merely fenced.
  f.saved.launchDeferredOpens();
  assert.deepEqual(f.take(), []);

  f.shutdown = true;
  f.starts[0].result.resolve({ status: "started", id: "42" });
  await Promise.allSettled(pending);
  assert.deepEqual(f.take(), [], "a child that came up during shutdown touches no UI");
  assert.deepEqual(f.saved.pendingOpens(), []);
});

savedTest("revoking the catalog ends search and deletion authority at once", async (f) => {
  const alpha = f.row(await f.listed(), "alpha");
  f.saved.revokeCatalog();
  f.saved.handle({ type: "saved-search", pickerId: PICKER, revision: 0, query: "" });
  f.confirm(11, alpha);
  assert.deepEqual(f.take(), ["picker: deleted 11 The saved list changed; no file was deleted", "redraw"]);
  assert.equal(f.deletions, 0);
});

// --- Delete. ---

savedTest("one request id is checked, confirmed, and validated before trash and again before unlink", async (f) => {
  const alpha = f.row(await f.listed(), "alpha");
  f.prepare(12, alpha);
  assert.deepEqual(f.take(), [
    "revoke-delete", "pointer", "host: validate alpha", "picker: delete-check 12 allowed", "redraw",
  ]);
  assert.equal(f.deletions, 0, "a check mutates nothing");
  f.confirm(12, alpha);
  assert.deepEqual(f.take(), [
    "host: validate alpha", "trash", "host: validate alpha", "unlink",
    "picker: deleted 12 Saved conversation permanently deleted +refresh", "redraw",
  ]);
  assert.equal(existsSync(alpha.file), false);
});

savedTest("a trashed file is not validated or unlinked again", async (f) => {
  const alpha = f.row(await f.listed(), "alpha");
  f.trash = () => 0;
  f.confirm(12, alpha);
  assert.deepEqual(f.take(), [
    "host: validate alpha", "trash", "picker: deleted 12 Saved conversation moved to trash +refresh", "redraw",
  ]);
});

savedTest("a check refuses an owned, an unlisted, and a superseded request", async (f) => {
  const alpha = f.row(await f.listed(), "alpha");
  f.deleteRefusal = "known-owned-duplicate";
  f.prepare(12, alpha);
  assert.deepEqual(f.take(), [
    "revoke-delete", "pointer", "host: validate alpha",
    "picker: delete-check 12 Close the Pi session using this conversation before deleting its saved file", "redraw",
  ]);
  f.ui.savedQuery = ONLY_BETA;
  f.prepare(13, alpha);
  assert.deepEqual(f.take(), ["revoke-delete", "pointer", `picker: delete-check 13 ${DELETE_GONE}`, "redraw"]);
  f.ui.checking = undefined;
  f.saved.handle({ type: "saved-delete-prepare", pickerId: PICKER, requestId: 14, id: alpha.id, file: alpha.file, revision: 0 });
  assert.deepEqual(f.take(), ["revoke-delete", "pointer", "redraw"], "a stale check is not answered");
});

savedTest("a deletion needs the picker's confirmation, the written dialog, and a listed row", async (f) => {
  const alpha = f.row(await f.listed(), "alpha");
  f.saved.handle({ type: "saved-delete", pickerId: PICKER, requestId: 12, id: alpha.id, file: alpha.file, revision: 0 });
  f.dialogWritten = false;
  f.confirm(12, alpha);
  assert.deepEqual(f.take(), []);
  f.dialogWritten = true;
  f.ui.savedQuery = ONLY_BETA;
  f.confirm(12, alpha);
  assert.deepEqual(f.take(), [
    "picker: deleted 12 The selected saved conversation is no longer in this query; no file was deleted", "redraw",
  ]);
  assert.equal(f.deletions, 0);
});

const LOST_DURING_TRASH: readonly (readonly [string, (f: Fixture) => void])[] = [
  ["shutdown", (f) => { f.shutdown = true; }],
  ["another manager", (f) => { f.manager = {}; }],
  ["another picker", (f) => { f.ui.savedPickerRequestId = 20; }],
  ["a withdrawn confirmation", (f) => { f.ui.confirmed = undefined; }],
  ["a dialog no longer on screen", (f) => { f.dialogWritten = false; }],
  ["a changed query", (f) => { f.ui.savedQuery = ONLY_BETA; }],
  ["a refresh", (f) => { f.saved.handle({ type: "saved-refresh", requestId: 13, pickerId: PICKER }); }],
  ["a revoked catalog", (f) => { f.saved.revokeCatalog(); }],
];
for (const [cause, lose] of LOST_DURING_TRASH) {
  savedTest(`authority lost to ${cause} after trash failed never reaches unlink`, async (f) => {
    const alpha = f.row(await f.listed(), "alpha");
    f.trash = () => { lose(f); return 1; };
    f.confirm(12, alpha);
    const events = f.take();
    assert.equal(events.filter((event) => event === "trash").length, 1);
    assert.equal(events.includes("unlink"), false);
    assert.deepEqual(events.slice(-2), [`picker: deleted 12 ${LIST_CHANGED}`, "redraw"]);
    assert.equal(existsSync(alpha.file), true);
  });
}

savedTest("a sidebar replaced during trash refuses the unlink and hears nothing of it", async (f) => {
  const alpha = f.row(await f.listed(), "alpha");
  f.trash = () => { f.picker = new FakePicker(f.events, "other"); return 1; };
  f.confirm(12, alpha);
  assert.deepEqual(f.take(), ["host: validate alpha", "trash", `picker: deleted 12 ${LIST_CHANGED}`, "redraw"]);
  assert.equal(existsSync(alpha.file), true);
});

savedTest("a session that starts using the file before trash stops the deletion", async (f) => {
  const alpha = f.row(await f.listed(), "alpha");
  f.prepare(12, alpha);
  f.take();
  f.deleteRefusal = "unknown-live-binding";
  f.confirm(12, alpha);
  assert.deepEqual(f.take(), [
    "host: validate alpha",
    "picker: deleted 12 Close the Pi session using this conversation before deleting its saved file", "redraw",
  ]);
});
