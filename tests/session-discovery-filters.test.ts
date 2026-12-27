import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  HOST_ARCHES,
  HOST_PLATFORMS,
  hostFiltersSchema,
  matchesHost,
  matchesPeer,
  parseHostFilters,
  parsePeerFilters,
  peerFiltersSchema,
  type FilterableHost,
  type HostFilters,
  type PeerFilters,
} from "../src/session-host/discovery-filters";
import { sessionPeerHostId, type SessionPeer } from "../src/session-host/session-peer";

const OWN_HOST_ID = sessionPeerHostId("own");
const REMOTE_HOST_ID = sessionPeerHostId("remote");

const PEER: SessionPeer = {
  hostId: REMOTE_HOST_ID,
  sessionId: `s_${"a".repeat(43)}`,
  hostName: "Build-Box",
  sessionName: "Fix Login",
  harness: "claude",
  model: null,
  workspace: "/srv/Projects/web",
  activity: "idle",
  activeTasks: 0,
  activeShells: 0,
  available: true,
};

const HOST: FilterableHost = {
  label: "Build-Box",
  id: "dest-1",
  hostId: REMOTE_HOST_ID,
  kinds: ["pi", "codex"],
  platform: "linux",
  arch: "x64",
};

const PEER_NAMES = ["hostName", "hostId", "own", "harness", "workspace", "sessionName", "available", "activity"];
const HOST_NAMES = ["hostName", "hostId", "own", "harness", "id", "platform", "arch"];

/** Parses first, so every matching case also proves its filter is accepted. */
function peerMatches(filters: PeerFilters, peer: Partial<SessionPeer> = {}, ownHostId: string | undefined = OWN_HOST_ID): boolean {
  return matchesPeer(parsePeerFilters(filters), { ...PEER, ...peer }, ownHostId);
}

function hostMatches(filters: HostFilters, host: Partial<FilterableHost> = {}, own = false): boolean {
  return matchesHost(parseHostFilters(filters), { ...HOST, ...host }, own);
}

function properties(schema: Record<string, unknown>): Record<string, Record<string, unknown>> {
  return schema.properties as Record<string, Record<string, unknown>>;
}

describe("discovery filter schemas", () => {
  it("lists every filter as optional and refuses others", () => {
    for (const [schema, names] of [[peerFiltersSchema(), PEER_NAMES], [hostFiltersSchema(), HOST_NAMES]] as const) {
      assert.equal(schema.type, "object");
      assert.equal(schema.additionalProperties, false);
      assert.equal("required" in schema, false);
      assert.deepEqual(Object.keys(properties(schema)).sort(), [...names].sort());
      for (const property of Object.values(properties(schema))) assert.equal(typeof property.description, "string");
    }
  });

  it("states the closed value sets", () => {
    assert.deepEqual(properties(peerFiltersSchema()).harness!.enum, ["pi", "claude", "codex"]);
    assert.deepEqual(properties(peerFiltersSchema()).activity!.enum, ["idle", "busy", "background", "unknown"]);
    assert.deepEqual(properties(hostFiltersSchema()).platform!.enum, [...HOST_PLATFORMS]);
    assert.deepEqual(properties(hostFiltersSchema()).arch!.enum, [...HOST_ARCHES]);
    assert.ok(HOST_PLATFORMS.includes(process.platform));
    assert.ok(HOST_ARCHES.includes(process.arch));
  });

  it("returns a fresh schema each time", () => {
    for (const build of [peerFiltersSchema, hostFiltersSchema]) {
      const expected = structuredClone(build());
      const changed = build();
      (properties(changed).harness!.enum as string[]).push("other");
      properties(changed).hostName!.maxLength = 1;
      delete properties(changed).own;
      assert.deepEqual(build(), expected);
    }
  });
});

describe("discovery filter parsing", () => {
  it("accepts omitted and empty input as no filters", () => {
    for (const parse of [parsePeerFilters, parseHostFilters]) {
      assert.deepEqual(parse(undefined), {});
      assert.deepEqual(parse({}), {});
      assert.deepEqual(parse({ hostName: undefined }), {});
    }
    assert.equal(peerMatches({}), true);
    assert.equal(hostMatches({}), true);
    assert.equal(matchesHost({}, { kinds: [] }, true), true);
  });

  it("returns a copy of every valid filter", () => {
    const peer: PeerFilters = {
      hostName: "box", hostId: REMOTE_HOST_ID, own: false, harness: "claude",
      workspace: "web", sessionName: "login", available: true, activity: "idle",
    };
    const host: HostFilters = {
      hostName: "box", hostId: REMOTE_HOST_ID, own: false, harness: "codex",
      id: " padded id ", platform: "win32", arch: "arm64",
    };
    assert.deepEqual(parsePeerFilters(peer), peer);
    assert.notEqual(parsePeerFilters(peer), peer);
    assert.deepEqual(parseHostFilters(host), host);
    assert.notEqual(parseHostFilters(host), host);
  });

  it("refuses input that is not an object, naming the tool", () => {
    for (const value of [null, [], "pi", 1, true]) {
      assert.throws(() => parsePeerFilters(value), /^Error: SessionPeers input is invalid: expected an object/);
      assert.throws(() => parseHostFilters(value), /^Error: SessionHosts input is invalid: expected an object/);
    }
  });

  it("refuses unknown filter names and lists the accepted ones", () => {
    const foreignToPeers = ["id", "platform", "arch", "hostname", "constructor", "toString"];
    const foreignToHosts = ["workspace", "sessionName", "available", "activity", "label", "constructor", "toString"];
    for (const name of foreignToPeers) {
      assert.throws(() => parsePeerFilters({ [name]: "x" }), {
        message: `SessionPeers input is invalid: unknown filter "${name}". Accepted filters: ${PEER_NAMES.join(", ")}.`,
      });
    }
    for (const name of foreignToHosts) {
      assert.throws(() => parseHostFilters({ [name]: "x" }), {
        message: `SessionHosts input is invalid: unknown filter "${name}". Accepted filters: ${HOST_NAMES.join(", ")}.`,
      });
    }
    assert.throws(() => parsePeerFilters(JSON.parse('{"__proto__":{}}')), /unknown filter "__proto__"/);
  });

  it("refuses invalid values, naming the tool and the filter", () => {
    const common: Record<string, unknown[]> = {
      hostName: ["", "x".repeat(257), 1, null],
      hostId: ["", "h_short", `${REMOTE_HOST_ID} `, PEER.sessionId, null],
      own: ["true", 1, null],
      harness: ["Pi", "gemini", "", ["pi"], null],
    };
    const peers: Record<string, unknown[]> = {
      ...common,
      workspace: ["", "x".repeat(1025), {}, null],
      sessionName: ["", "x".repeat(257), 1, null],
      available: ["false", 0, null],
      activity: ["Idle", "running", "", null],
    };
    const hosts: Record<string, unknown[]> = {
      ...common,
      id: ["", "x".repeat(129), "a\nb", 1, null],
      platform: ["Linux", "windows", "macos", "", null],
      arch: ["X64", "x86_64", "amd64", "", null],
    };
    assert.deepEqual(Object.keys(peers).sort(), [...PEER_NAMES].sort());
    assert.deepEqual(Object.keys(hosts).sort(), [...HOST_NAMES].sort());
    for (const [tool, parse, cases] of [["SessionPeers", parsePeerFilters, peers], ["SessionHosts", parseHostFilters, hosts]] as const) {
      for (const [name, values] of Object.entries(cases)) {
        for (const value of values) {
          assert.throws(() => parse({ [name]: value }), (error: Error) => error.message.startsWith(`${tool} input is invalid: ${name} must be `), `${tool} ${name} ${JSON.stringify(value)}`);
        }
      }
    }
  });
});

describe("peer filter matching", () => {
  it("matches text filters as case-insensitive substrings", () => {
    assert.equal(peerMatches({ hostName: "BUILD" }), true);
    assert.equal(peerMatches({ hostName: "laptop" }), false);
    assert.equal(peerMatches({ workspace: "projects/WEB" }), true);
    assert.equal(peerMatches({ workspace: "projects/api" }), false);
    assert.equal(peerMatches({ workspace: "c:\\code" }, { workspace: "C:\\Code\\web" }), true);
    assert.equal(peerMatches({ sessionName: "login" }), true);
    assert.equal(peerMatches({ sessionName: "logout" }), false);
    // Text is literal, not a pattern.
    assert.equal(peerMatches({ hostName: "build.box" }), false);
  });

  it("matches exact facts exactly", () => {
    assert.equal(peerMatches({ hostId: REMOTE_HOST_ID }), true);
    assert.equal(peerMatches({ hostId: OWN_HOST_ID }), false);
    assert.equal(peerMatches({ harness: "claude" }), true);
    assert.equal(peerMatches({ harness: "pi" }), false);
    for (const available of [true, false]) {
      assert.equal(peerMatches({ available }, { available }), true);
      assert.equal(peerMatches({ available }, { available: !available }), false);
    }
    for (const activity of ["idle", "busy", "background", "unknown"] as const) {
      assert.equal(peerMatches({ activity }, { activity }), true);
      assert.equal(peerMatches({ activity }, { activity: activity === "idle" ? "busy" : "idle" }), false);
    }
  });

  it("separates own and remote peers only when the own host is known", () => {
    assert.equal(peerMatches({ own: true }, { hostId: OWN_HOST_ID }), true);
    assert.equal(peerMatches({ own: false }, { hostId: OWN_HOST_ID }), false);
    assert.equal(peerMatches({ own: true }), false);
    assert.equal(peerMatches({ own: false }), true);
    assert.equal(matchesPeer({ own: true }, PEER), false);
    assert.equal(matchesPeer({ own: false }, PEER), false);
    assert.equal(matchesPeer({}, PEER), true);
  });

  it("never matches a text filter against an empty label", () => {
    assert.equal(peerMatches({ hostName: "a" }, { hostName: "" }), false);
    assert.equal(peerMatches({ workspace: "a" }, { workspace: "" }), false);
    assert.equal(peerMatches({ sessionName: "a" }, { sessionName: "" }), false);
  });

  it("requires every given filter to match", () => {
    const all: PeerFilters = {
      hostName: "box", hostId: REMOTE_HOST_ID, own: false, harness: "claude",
      workspace: "web", sessionName: "login", available: true, activity: "idle",
    };
    assert.equal(peerMatches(all), true);
    const misses: Required<PeerFilters> = {
      hostName: "laptop", hostId: OWN_HOST_ID, own: true, harness: "pi",
      workspace: "api", sessionName: "logout", available: false, activity: "busy",
    };
    for (const [name, value] of Object.entries(misses)) {
      assert.equal(peerMatches({ ...all, [name]: value }), false, name);
    }
  });
});

describe("host filter matching", () => {
  it("matches the display name as a case-insensitive substring", () => {
    assert.equal(hostMatches({ hostName: "bOX" }), true);
    assert.equal(hostMatches({ hostName: "laptop" }), false);
  });

  it("matches exact facts exactly", () => {
    assert.equal(hostMatches({ hostId: REMOTE_HOST_ID }), true);
    assert.equal(hostMatches({ hostId: OWN_HOST_ID }), false);
    assert.equal(hostMatches({ platform: "linux" }), true);
    assert.equal(hostMatches({ platform: "win32" }), false);
    assert.equal(hostMatches({ arch: "x64" }), true);
    assert.equal(hostMatches({ arch: "arm64" }), false);
  });

  it("matches a harness the host offers", () => {
    assert.equal(hostMatches({ harness: "pi" }), true);
    assert.equal(hostMatches({ harness: "codex" }), true);
    assert.equal(hostMatches({ harness: "claude" }), false);
    assert.equal(hostMatches({ harness: "pi" }, { kinds: [] }), false);
  });

  it("separates the own host from remote hosts", () => {
    assert.equal(hostMatches({ own: true }, {}, true), true);
    assert.equal(hostMatches({ own: false }, {}, true), false);
    assert.equal(hostMatches({ own: true }), false);
    assert.equal(hostMatches({ own: false }), true);
  });

  it("matches a spawn id exactly and only for remote hosts", () => {
    assert.equal(hostMatches({ id: "dest-1" }), true);
    assert.equal(hostMatches({ id: "DEST-1" }), false);
    assert.equal(hostMatches({ id: "dest" }), false);
    assert.equal(hostMatches({ id: "dest-1" }, {}, true), false);
  });

  it("never matches a fact the host does not report", () => {
    const filters: HostFilters[] = [
      { hostName: "box" }, { hostId: REMOTE_HOST_ID }, { id: "dest-1" },
      { platform: "linux" }, { arch: "x64" }, { harness: "pi" },
    ];
    for (const own of [true, false]) {
      for (const filter of filters) assert.equal(matchesHost(filter, { kinds: [] }, own), false, JSON.stringify({ filter, own }));
    }
  });

  it("requires every given filter to match", () => {
    const all: HostFilters = {
      hostName: "box", hostId: REMOTE_HOST_ID, own: false, harness: "codex",
      id: "dest-1", platform: "linux", arch: "x64",
    };
    assert.equal(hostMatches(all), true);
    const misses: Required<HostFilters> = {
      hostName: "laptop", hostId: OWN_HOST_ID, own: true, harness: "claude",
      id: "dest-2", platform: "darwin", arch: "arm64",
    };
    for (const [name, value] of Object.entries(misses)) {
      assert.equal(hostMatches({ ...all, [name]: value }), false, name);
    }
  });
});
