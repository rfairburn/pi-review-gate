/**
 * Local endpoint and payload namespace ownership (#796): who creates, closes,
 * and removes the broker's address and directories, and what each leaves alone.
 *
 * Every case runs on every platform. Cases that use real servers take the
 * host's own transport; cases that force a platform script the server, so both
 * implementations' decisions are covered everywhere.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import test, { afterEach, type TestContext } from "node:test";

import { createStatusBroker } from "../src/session-host/broker";
import { __test as endpointTest, prepareLocalEndpoint, type LocalEndpoint } from "../src/session-host/local-endpoint";

const ON_WINDOWS = process.platform === "win32";
const PIPE_ADDRESS = /^\\\\\.\\pipe\\prg-st-[0-9a-f]{32}$/;
const INSTANCE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const roots: string[] = [];
const servers = new Set<net.Server>();
const sockets = new Set<net.Socket>();
const realTransport = { timeout: 15_000 };

function trackServer(server: net.Server): net.Server {
  servers.add(server);
  server.on("connection", (socket) => { sockets.add(socket); socket.on("error", () => undefined); });
  return server;
}

function listeningEndpoint(): LocalEndpoint {
  // Track even sockets the endpoint fails to hand over to the consumer.
  endpointTest.setCreateServerForTests(() => trackServer(net.createServer()));
  return prepareRealEndpoint();
}

/** A private root this file created, so its recursive removal touches nothing else. */
function makeRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ep-")));
  roots.push(root);
  return root;
}

afterEach(async () => {
  endpointTest.setSocketPathLimitForTests(undefined);
  endpointTest.setPlatformForTests(undefined);
  endpointTest.setCreateServerForTests(undefined);
  endpointTest.setWindowsPipeTimeoutsForTests(undefined, undefined);
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  try {
    await Promise.all(Array.from(servers, async (server) => {
      if (!server.listening) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("test listener did not close")), 5_000);
        server.close(() => { clearTimeout(timer); resolve(); });
      });
    }));
  } finally {
    servers.clear();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  }
});

/** The host's real transport; the OS still enforces its own socket path limit. */
function prepareRealEndpoint(): LocalEndpoint {
  endpointTest.setSocketPathLimitForTests(4096);
  return prepareLocalEndpoint(makeRoot());
}

/** Connects once; resolves the socket, or undefined when nobody accepts there. */
async function tryConnect(address: string): Promise<net.Socket | undefined> {
  const socket = net.connect(address);
  sockets.add(socket);
  return await new Promise((resolve) => {
    socket.once("connect", () => resolve(socket));
    socket.once("error", () => resolve(undefined));
  });
}

function listenForeign(server: net.Server, address: string): Promise<void> {
  if (!servers.has(server)) trackServer(server);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, () => { server.off("error", reject); resolve(); });
  });
}

function inode(target: string): string {
  const stats = fs.lstatSync(target, { bigint: true });
  return `${stats.dev}:${stats.ino}`;
}

/** Whether a promise has settled by the next event-loop turn. */
async function outcome(promise: Promise<unknown>): Promise<string> {
  const pending = new Promise<string>((resolve) => setImmediate(() => resolve("pending")));
  return await Promise.race([
    promise.then(() => "resolved", (error: Error) => `rejected: ${error.message}`),
    pending,
  ]);
}

interface ScriptedServer {
  readonly server: net.Server;
  address: string | undefined;
  /** Runs the callback given to listen, as Node does on a successful bind. */
  bound: () => void;
  readonly closes: Array<(error?: Error) => void>;
}

/** A server whose bind and close finish only when the test says so. */
function scriptServer(platform: NodeJS.Platform, options: {
  onListen?: (server: net.Server, address: string) => void;
  onClose?: () => void;
} = {}): ScriptedServer {
  const server = new net.Server();
  const script: ScriptedServer = {
    server,
    address: undefined,
    bound: () => assert.fail("listen was not called"),
    closes: [],
  };
  Object.defineProperty(server, "listen", {
    value: (address: string, callback: () => void) => {
      script.address = address;
      script.bound = callback;
      options.onListen?.(server, address);
      return server;
    },
  });
  Object.defineProperty(server, "close", {
    value: (callback: (error?: Error) => void) => {
      script.closes.push(callback);
      options.onClose?.();
      return server;
    },
  });
  endpointTest.setPlatformForTests(platform);
  endpointTest.setCreateServerForTests(() => server);
  return script;
}

function useFakeTimers(t: TestContext): void {
  t.mock.timers.enable({ apis: ["setTimeout"] });
}

async function listenScripted(script: ScriptedServer, onConnection = (): void => undefined): Promise<LocalEndpoint> {
  const endpoint = prepareLocalEndpoint("relative/unused");
  const listening = endpoint.listen(onConnection);
  script.bound();
  await listening;
  return endpoint;
}

test("an endpoint hands over accepted sockets and leaves nothing behind once closed", realTransport, async () => {
  const endpoint = listeningEndpoint();
  const transportDir = path.dirname(endpoint.address);
  let accept!: (socket: net.Socket) => void;
  const handedOver = new Promise<net.Socket>((resolve) => { accept = resolve; });
  await endpoint.listen(accept);
  if (ON_WINDOWS) {
    assert.match(endpoint.address, PIPE_ADDRESS);
  } else {
    assert.equal(fs.lstatSync(transportDir).mode & 0o777, 0o700);
    assert.equal(fs.lstatSync(endpoint.address).mode & 0o777, 0o600);
  }

  const client = await tryConnect(endpoint.address);
  assert.ok(client, "the bound address accepts a client");
  const accepted = await handedOver;
  const received = new Promise<string>((resolve, reject) => {
    let bytes = "";
    accepted.once("error", reject);
    accepted.once("end", () => reject(new Error("stream ended before the greeting")));
    accepted.on("data", (chunk: Buffer) => {
      bytes += chunk.toString("latin1");
      if (bytes.length >= 5) resolve(bytes);
    });
  });
  client.write("hello");
  assert.equal(await received, "hello");

  const closing = endpoint.close();
  assert.ok(closing, "a bound endpoint has a server to close");
  assert.equal(await outcome(closing), "pending", "accepted sockets stay their owner's to end");
  assert.equal(accepted.destroyed, false);
  if (!ON_WINDOWS) {
    assert.equal(fs.lstatSync(endpoint.address).isDirectory(), true, "a guard holds the path until close finishes");
  }
  accepted.destroy();
  client.destroy();
  await closing;
  assert.equal(await tryConnect(endpoint.address), undefined, "nobody listens on a closed address");
  if (!ON_WINDOWS) assert.equal(fs.existsSync(transportDir), false, "the own socket and directory are gone");
});

test("a server that took the address first keeps it through a refused listen and close", realTransport, async () => {
  const endpoint = listeningEndpoint();
  const foreign = net.createServer();
  await listenForeign(foreign, endpoint.address);
  const before = ON_WINDOWS ? undefined : inode(endpoint.address);

  await assert.rejects(endpoint.listen(() => assert.fail("no socket may arrive")), /could not listen \(code EADDRINUSE\)/);
  await endpoint.close();

  if (!ON_WINDOWS) assert.equal(inode(endpoint.address), before, "the same foreign inode is back at the same path");
  assert.ok(await tryConnect(endpoint.address), "the foreign server still accepts clients");
});

test("closing releases only the endpoint's own hold on an address", realTransport, async () => {
  const endpoint = listeningEndpoint();
  await endpoint.listen(() => undefined);
  const foreign = net.createServer();
  if (ON_WINDOWS) {
    // A live pipe name cannot be replaced, only taken after it is released.
    await assert.rejects(listenForeign(foreign, endpoint.address), { code: "EADDRINUSE" });
    await endpoint.close();
    await listenForeign(foreign, endpoint.address);
  } else {
    fs.unlinkSync(endpoint.address);
    await listenForeign(foreign, endpoint.address);
    const before = inode(endpoint.address);
    await endpoint.close();
    assert.equal(inode(endpoint.address), before, "the replacement keeps its path and inode");
    assert.deepEqual(fs.readdirSync(path.dirname(endpoint.address)), ["s.sock"], "no quarantine or guard remains");
  }
  assert.ok(await tryConnect(endpoint.address), "the foreign server still accepts clients");
});

test("a socket path that is not the endpoint's own socket is refused and put back", async () => {
  const script = scriptServer("linux", {
    onListen: (_server, address) => fs.writeFileSync(address, "foreign file"),
  });
  const endpoint = prepareRealEndpoint();
  const listening = endpoint.listen(() => undefined);
  const before = inode(endpoint.address);
  assert.equal(script.server.listenerCount("connection"), 0, "no client is admitted before the socket is verified");
  script.bound();
  await assert.rejects(listening, /did not create its own stream socket/);
  assert.equal(script.server.listenerCount("connection"), 0);

  const closing = endpoint.close();
  assert.ok(closing);
  assert.equal(fs.lstatSync(endpoint.address).isDirectory(), true, "the guard is installed before close is awaited");
  script.closes[0](new Error("not running"));
  await closing;
  assert.equal(fs.readFileSync(endpoint.address, "utf8"), "foreign file");
  assert.equal(inode(endpoint.address), before);
});

test("a refused socket root leaves no directory, and a pipe never consults one", () => {
  const root = makeRoot();
  const file = path.join(root, "file");
  fs.writeFileSync(file, "");
  endpointTest.setPlatformForTests("linux");
  assert.throws(() => prepareLocalEndpoint("relative"), /must be an absolute path: relative/);
  assert.throws(() => prepareLocalEndpoint(path.join(root, "missing")), /must already exist as a directory/);
  assert.throws(() => prepareLocalEndpoint(file), /must be a directory/);
  endpointTest.setSocketPathLimitForTests(1);
  assert.throws(() => prepareLocalEndpoint(root), /exceeds the 103-byte OS Unix-socket limit/);
  assert.deepEqual(fs.readdirSync(root), ["file"]);

  endpointTest.setPlatformForTests("win32");
  const first = prepareLocalEndpoint("relative");
  assert.match(first.address, PIPE_ADDRESS);
  assert.notEqual(prepareLocalEndpoint("relative").address, first.address);
  assert.equal(first.close(), undefined, "an endpoint that never listened has nothing to close");
});

test("a payload namespace removes only its own unchanged empty directory", async () => {
  const endpoint = prepareRealEndpoint();
  const kept = endpoint.createPayloadNamespace();
  const replaced = endpoint.createPayloadNamespace();
  const parent = ON_WINDOWS ? fs.realpathSync(os.tmpdir()) : path.dirname(endpoint.address);
  const moved = path.join(makeRoot(), "moved");
  try {
    assert.notEqual(kept.path, replaced.path);
    assert.equal(path.dirname(kept.path), parent);
    assert.equal(`${kept.identity.dev}:${kept.identity.ino}`, inode(kept.path));
    if (!ON_WINDOWS) assert.equal(fs.lstatSync(kept.path).mode & 0o777, 0o700);

    const staged = path.join(kept.path, "staged");
    fs.writeFileSync(staged, "still staged");
    kept.remove();
    assert.equal(fs.readFileSync(staged, "utf8"), "still staged", "a staged file keeps its namespace");

    // Moving the original away keeps its inode allocated, so it cannot be reused.
    fs.renameSync(replaced.path, moved);
    fs.mkdirSync(replaced.path);
    replaced.remove();
    assert.equal(fs.existsSync(replaced.path), true, "a directory that took the path is not ours");
    fs.rmdirSync(replaced.path);
    fs.renameSync(moved, replaced.path);
    replaced.remove();
    assert.equal(fs.existsSync(replaced.path), false, "the original is removed once it is back");

    await endpoint.close();
    assert.equal(fs.existsSync(staged), true, "closing the endpoint never clears a live namespace");
    fs.unlinkSync(staged);
    kept.remove();
    assert.equal(fs.existsSync(kept.path), false, "a retry succeeds once the namespace is empty");
    kept.remove();
  } finally {
    for (const namespace of [kept, replaced]) fs.rmSync(namespace.path, { recursive: true, force: true });
  }
});

test("a pipe that binds after its listen deadline is closed once and never owned", async (t) => {
  useFakeTimers(t);
  let admitted = 0;
  const script = scriptServer("win32", {
    onListen: (server) => assert.equal(server.listenerCount("connection"), 1, "clients have an owner before the bind"),
  });
  const endpoint = prepareLocalEndpoint();
  const listening = endpoint.listen(() => { admitted += 1; });
  assert.equal(script.address, endpoint.address);
  t.mock.timers.tick(4999);
  assert.equal(await outcome(listening), "pending");
  t.mock.timers.tick(1);
  await assert.rejects(listening, /listen timed out after 5000ms/);
  assert.equal(script.closes.length, 0, "a pipe that never bound is not closed");
  assert.equal(endpoint.close(), undefined);

  script.server.emit("connection", new net.Socket());
  assert.equal(admitted, 1, "a client of the late bind still reaches its owner");
  script.bound();
  script.bound();
  assert.equal(script.closes.length, 1, "the late bind is closed exactly once");
  script.closes[0]();
  assert.equal(endpoint.close(), undefined, "a timed-out listen never becomes a bound endpoint");
});

test("a pipe already bound when its listen deadline fires is closed by the deadline alone", async (t) => {
  useFakeTimers(t);
  const script = scriptServer("win32");
  endpointTest.setWindowsPipeTimeoutsForTests(20, 30);
  const listening = prepareLocalEndpoint().listen(() => undefined);
  Object.defineProperty(script.server, "listening", { value: true });
  t.mock.timers.tick(20);
  await assert.rejects(listening, /listen timed out after 20ms/);
  assert.equal(script.closes.length, 1);
  script.bound();
  assert.equal(script.closes.length, 1, "the late listen callback does not close a second time");
});

test("a pipe listen failure is reported once and leaves the address alone", async (t) => {
  useFakeTimers(t);
  const script = scriptServer("win32");
  const endpoint = prepareLocalEndpoint();
  const listening = endpoint.listen(() => undefined);
  script.server.emit("error", Object.assign(new Error("taken"), { code: "EADDRINUSE" }));
  await assert.rejects(listening, /named-pipe broker could not listen \(code EADDRINUSE\)/);
  t.mock.timers.tick(5000);
  assert.equal(endpoint.close(), undefined);
  assert.equal(script.closes.length, 0, "a foreign pipe is never closed");
  assert.doesNotThrow(() => script.server.emit("error", new Error("later")), "later server errors stay contained");
});

test("a pipe close reports failure and timeout, and trusts an observed close", async (t) => {
  useFakeTimers(t);
  endpointTest.setWindowsPipeTimeoutsForTests(undefined, 20);

  const failing = scriptServer("win32");
  const failed = (await listenScripted(failing)).close();
  assert.ok(failed);
  failing.closes[0](Object.assign(new Error("io"), { code: "EIO" }));
  await assert.rejects(failed, /could not be closed \(code EIO\)/);

  const throwing = scriptServer("win32", { onClose: () => { throw new Error("no code"); } });
  const threw = (await listenScripted(throwing)).close();
  assert.ok(threw);
  await assert.rejects(threw, /could not be closed \(code unknown\)/);

  const observed = scriptServer("win32");
  const observedEndpoint = await listenScripted(observed);
  const closed = observedEndpoint.close();
  assert.ok(closed);
  observed.server.emit("close");
  observed.closes[0](new Error("already closed"));
  await closed;
  assert.equal(observedEndpoint.close(), undefined, "a closed handle has nothing left to close");

  const slow = scriptServer("win32");
  const timedOut = (await listenScripted(slow)).close();
  assert.ok(timedOut);
  t.mock.timers.tick(19);
  assert.equal(await outcome(timedOut), "pending");
  t.mock.timers.tick(1);
  await assert.rejects(timedOut, /close timed out after 20ms/);
  slow.closes[0]();
  await assert.rejects(timedOut, /close timed out after 20ms/, "a late callback cannot rewrite the result");
});

test("the broker ends its sockets and namespaces before the endpoint closes", realTransport, async (t) => {
  const seen: Array<{ namespaceExists: boolean; socketDestroyed: boolean }> = [];
  let payloadDir = "";
  let reentrant: Promise<void> | undefined;
  const socket = new net.Socket();
  const script = scriptServer("win32", {
    onListen: () => setImmediate(() => script.bound()),
    onClose: () => {
      seen.push({ namespaceExists: fs.existsSync(payloadDir), socketDestroyed: socket.destroyed });
      reentrant = broker.dispose();
    },
  });
  const broker = await createStatusBroker();
  t.after(async () => {
    const closing = broker.dispose();
    socket.destroy();
    script.closes.shift()?.();
    await closing;
  });
  assert.equal(broker.socketPath, script.address);
  const { bootstrap } = broker.register(INSTANCE, { onStatus: () => undefined, onDisconnect: () => undefined });
  payloadDir = bootstrap.payloadDir ?? "";
  assert.equal(fs.existsSync(payloadDir), true);
  script.server.emit("connection", socket);
  assert.equal(socket.destroyed, false, "the broker adopted the accepted socket");

  const disposing = broker.dispose();
  assert.deepEqual(seen, [{ namespaceExists: false, socketDestroyed: true }]);
  assert.equal(reentrant, disposing, "a dispose from inside the close joins the same teardown");
  assert.equal(script.closes.length, 1);
  script.closes.shift()!();
  await disposing;
  assert.equal(script.closes.length, 0);
});

test("a broker whose socket endpoint cannot listen leaves its root empty", async () => {
  const root = makeRoot();
  const script = scriptServer("linux", {
    onListen: (server) => setImmediate(() => server.emit("error", Object.assign(new Error("no"), { code: "EACCES" }))),
    onClose: () => setImmediate(() => script.closes[0](new Error("not running"))),
  });
  endpointTest.setSocketPathLimitForTests(4096);
  await assert.rejects(createStatusBroker({ socketRoot: root }), /status broker could not listen \(code EACCES\)/);
  assert.equal(script.closes.length, 1, "the failed listen's own server is still closed");
  assert.deepEqual(fs.readdirSync(root), []);
});
