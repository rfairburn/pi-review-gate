import assert from "node:assert/strict";
import childProcess = require("node:child_process");
import os = require("node:os");
import windowsPermissions = require("../src/session-host/network/peer-state-windows-permissions");
import test, { type TestContext } from "node:test";
import { readHostResources } from "../src/session-host/host-resources";
import { createHostObservationSource } from "../src/session-host/host-observation-source";
import * as platformProbe from "../src/session-host/host-platform";

type ExecError = Error & {
  readonly code?: number | string;
  readonly killed?: boolean;
  readonly signal?: NodeJS.Signals | null;
};

type ExecResponse = {
  readonly output?: string;
  readonly error?: ExecError;
};

type ExecCall = {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: childProcess.ExecFileOptions;
};

const TRUSTED_POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

function mockPowerShellResolver(t: TestContext, result: string | null): void {
  t.mock.method(windowsPermissions, "resolveTrustedSystemPowerShell", () => result);
}

function usePlatform(t: TestContext, platform: NodeJS.Platform): void {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  if (descriptor === undefined) throw new Error("process.platform descriptor is missing");
  Object.defineProperty(process, "platform", { ...descriptor, value: platform });
  t.after(() => {
    Object.defineProperty(process, "platform", descriptor);
  });
}

function mockMemory(t: TestContext, implementation: () => number): void {
  t.mock.method(os, "freemem", implementation);
}

function cpu(user: number, sys: number, idle: number, nice = 0, irq = 0): os.CpuInfo {
  return { model: "fixture", speed: 1, times: { user, nice, sys, idle, irq } };
}

function cpuPair(): [os.CpuInfo[], os.CpuInfo[]] {
  return [
    [cpu(100, 0, 900), cpu(200, 0, 1800)],
    [cpu(150, 50, 950), cpu(300, 100, 2100)],
  ];
}

function mockCpu(t: TestContext, snapshots: readonly (readonly os.CpuInfo[])[]): void {
  let index = 0;
  t.mock.method(os, "cpus", () => snapshots[index++] ?? []);
}

function mockExec(
  t: TestContext,
  respond: (call: ExecCall) => ExecResponse,
): ExecCall[] {
  const calls: ExecCall[] = [];
  const fake = (
    file: string,
    args: readonly string[],
    options: childProcess.ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    const call: ExecCall = { file, args: [...args], options };
    calls.push(call);
    const response = respond(call);
    queueMicrotask(() => callback(response.error ?? null, response.output ?? "", ""));
    // readHostResources only uses the callback; no real child is created.
    return undefined;
  };
  t.mock.method(childProcess, "execFile", fake as unknown as typeof childProcess.execFile);
  return calls;
}

function assertProbeBounds(call: ExecCall): void {
  assert.equal(call.options.shell, false);
  assert.equal(call.options.windowsHide, true);
  assert.equal(call.options.encoding, "utf8");
  assert.equal(typeof call.options.timeout, "number");
  assert.ok((call.options.timeout as number) > 0);
  assert.equal(typeof call.options.maxBuffer, "number");
  assert.ok((call.options.maxBuffer as number) > 0);
}

const EXPECTED_CPU_USAGE = (300 / 650) * 100;

const LINUX_DF = `Filesystem Type 1024-blocks Used Available Capacity Mounted on
/dev/sda1 ext4 1000 400 600 40% /
/dev/sdb1 xfs 2000 500 1500 25% /mnt/Data
server:/export nfs 1000 0 1000 0% /mnt/nfs
tmpfs tmpfs 1000 0 1000 0% /dev/shm
/dev/sdc1 ext4 1000 0 1000 0% /mnt/My\\040Volume
`;

const MACOS_DF = `Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on
/dev/disk1s1s1 1000 400 600 40% 100 900 10% /
/dev/disk2s1 2000 500 1500 25% 200 1800 10% /Volumes/External
map auto_home 1000 0 1000 0% 0 1000 0% /System/Volumes/Data/home
devfs 1000 0 1000 0% 0 1000 0% /dev
server:/export 1000 0 1000 0% 0 1000 0% /mnt/nfs
`;

const PARTIAL_DF = `Filesystem Type 1024-blocks Used Available Capacity Mounted on
/dev/sda1 ext4 1000 400 600 40% /
`;

const FUSE_DF = `Filesystem Type 1024-blocks Used Available Capacity Mounted on
s3fs fuse.s3fs 1000 0 999 0% /mnt/s3
bucket fuse.gcsfuse 1000 0 999 0% /mnt/gcs
ceph-fuse fuse.ceph-fuse 1000 0 999 0% /mnt/ceph
/dev/sdd1 fuseblk 1000 0 700 0% /mnt/ntfs
`;

test("concurrent observations share work, retain facts on a hung disk probe and retry missing architecture", async (t) => {
  usePlatform(t, "linux");
  mockMemory(t, () => 4096);
  mockCpu(t, cpuPair());
  let probes = 0;
  t.mock.method(platformProbe, "readHostPlatform", async () =>
    ++probes === 1 ? { platform: "linux" } : { platform: "linux", arch: "x64" });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(childProcess, "execFile", () => ({}));
  const read = createHostObservationSource();
  const first = read();
  assert.equal(read(), first);
  const observed = await first;
  assert.equal(observed.platform, "linux");
  assert.equal(observed.arch, undefined);
  assert.equal(observed.resources?.freeMemoryBytes, 4096);
  assert.ok(observed.resources?.cpuUsagePercent !== undefined);
  assert.equal(observed.resources?.volumes, undefined);
  now = 2000;
  mockExec(t, () => ({ output: LINUX_DF }));
  assert.equal((await read()).arch, "x64");
  assert.equal(probes, 2);
});

test("forced observations bypass the short roster cache", async (t) => {
  usePlatform(t, "linux");
  let freeMemory = 1000;
  mockMemory(t, () => {
    freeMemory += 1000;
    return freeMemory;
  });
  const pair = cpuPair();
  mockCpu(t, [pair[0], pair[1], pair[0], pair[1]]);
  t.mock.method(platformProbe, "readHostPlatform", async () => ({ platform: "linux", arch: "x64" }));
  mockExec(t, () => ({ output: LINUX_DF }));
  let now = 0;
  t.mock.method(performance, "now", () => now);

  const read = createHostObservationSource();
  const first = read();
  assert.equal(read(), first, "ordinary callers share the cache window");
  const initial = await first;
  assert.equal(initial.resources?.freeMemoryBytes, 2000);

  const forced = read(true);
  assert.notEqual(forced, first, "a forced open/Refresh starts a new sample immediately");
  const refreshed = await forced;
  assert.equal(refreshed.resources?.freeMemoryBytes, 3000);
  assert.equal(read(), forced, "the forced sample becomes the new shared observation");
});

test("host discovery samples the running OS and returns only measured resource values", async () => {
  const observed = await createHostObservationSource()();
  assert.equal(observed.platform, process.platform);
  assert.ok(observed.resources);
  if (["linux", "darwin", "win32"].includes(process.platform)) {
    assert.ok(Number.isSafeInteger(observed.resources.freeMemoryBytes));
  }
  for (const { mount, freeBytes } of observed.resources.volumes ?? []) {
    assert.ok(mount.length > 0);
    assert.ok(Number.isSafeInteger(freeBytes) && freeBytes >= 0);
  }
});

test("host resources portable OS fixtures", async (t) => {
  await t.test("linux uses typed byte-scaled df rows and aggregate CPU deltas", async (t) => {
    usePlatform(t, "linux");
    mockMemory(t, () => 4096);
    mockCpu(t, cpuPair());
    const calls = mockExec(t, () => ({ output: LINUX_DF }));

    const result = await readHostResources();
    assert.equal(result.freeMemoryBytes, 4096);
    assert.ok(Math.abs((result.cpuUsagePercent ?? -1) - EXPECTED_CPU_USAGE) < 1e-9);
    assert.deepEqual(result.volumes, [
      { mount: "/", freeBytes: 600 * 1024 },
      { mount: "/mnt/Data", freeBytes: 1500 * 1024 },
      { mount: "/mnt/My Volume", freeBytes: 1000 * 1024 },
    ]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.file, "/bin/df");
    assert.deepEqual(calls[0]!.args, ["-P", "-T", "-k", "-l"]);
    assertProbeBounds(calls[0]!);
  });

  await t.test("plain df exit 1 keeps usable rows and rejects empty partial output", async (t) => {
    usePlatform(t, "linux");
    mockMemory(t, () => 4096);
    mockCpu(t, [[]]);
    const exitOne = Object.assign(new Error("df exit 1"), {
      code: 1,
      killed: false,
      signal: null,
    });
    let invocation = 0;
    const calls = mockExec(t, () => invocation++ === 0
      ? { error: exitOne, output: PARTIAL_DF }
      : { error: exitOne, output: "not a df report\n" });

    const partial = await readHostResources();
    assert.deepEqual(partial.volumes, [{ mount: "/", freeBytes: 600 * 1024 }]);
    const empty = await readHostResources();
    assert.deepEqual(empty, { freeMemoryBytes: 4096 });
    assert.equal("volumes" in empty, false);
    assert.equal(calls.length, 2);
  });

  await t.test("macOS handles inode columns and excludes virtual and network mounts", async (t) => {
    usePlatform(t, "darwin");
    mockMemory(t, () => 8192);
    mockCpu(t, cpuPair());
    const calls = mockExec(t, () => ({ output: MACOS_DF }));

    const result = await readHostResources();
    assert.equal(result.freeMemoryBytes, 8192);
    assert.ok(Math.abs((result.cpuUsagePercent ?? -1) - EXPECTED_CPU_USAGE) < 1e-9);
    assert.deepEqual(result.volumes, [
      { mount: "/", freeBytes: 600 * 1024 },
      { mount: "/Volumes/External", freeBytes: 1500 * 1024 },
    ]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.file, "/bin/df");
    assert.deepEqual(calls[0]!.args, ["-P", "-k", "-l"]);
    assertProbeBounds(calls[0]!);
  });

  await t.test("network FUSE mounts are excluded while fuseblk remains local", async (t) => {
    usePlatform(t, "linux");
    mockMemory(t, () => 4096);
    mockCpu(t, [[]]);
    mockExec(t, () => ({ output: FUSE_DF }));

    const result = await readHostResources();
    assert.deepEqual(result.volumes, [{ mount: "/mnt/ntfs", freeBytes: 700 * 1024 }]);
  });

  await t.test("windows reads local logical disks and omits network and RAM disks", async (t) => {
    usePlatform(t, "win32");
    mockPowerShellResolver(t, TRUSTED_POWERSHELL);
    mockMemory(t, () => 16_384);
    mockCpu(t, cpuPair());
    const output = JSON.stringify([
      { Name: "C:\\", DriveType: 3, FreeSpace: 123_456, FileSystem: "NTFS" },
      { Name: "D:\\", DriveType: 2, FreeSpace: "654321", FileSystem: "exFAT" },
      { Name: "E:\\", DriveType: 4, FreeSpace: 999, FileSystem: "NTFS" },
      { Name: "F:\\", DriveType: 6, FreeSpace: 999, FileSystem: "NTFS" },
      { Name: "G:\\", DriveType: 3, FreeSpace: null, FileSystem: "NTFS" },
      { Name: "C:\\Data\\", DriveType: 3, FreeSpace: 42, FileSystem: "NTFS" },
    ]);
    const calls = mockExec(t, () => ({ output }));

    const result = await readHostResources();
    assert.equal(result.freeMemoryBytes, 16_384);
    assert.ok(Math.abs((result.cpuUsagePercent ?? -1) - EXPECTED_CPU_USAGE) < 1e-9);
    assert.deepEqual(result.volumes, [
      { mount: "C:\\", freeBytes: 123_456 },
      { mount: "D:\\", freeBytes: 654_321 },
      { mount: "C:\\Data\\", freeBytes: 42 },
    ]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.file, TRUSTED_POWERSHELL);
    assert.deepEqual(calls[0]!.args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
    assert.match(calls[0]!.args[3]!, /Get-CimInstance Win32_Volume/u);
    assert.match(calls[0]!.args[3]!, /ConvertTo-Json -Compress/u);
    assertProbeBounds(calls[0]!);
  });

  await t.test("windows does not spawn without a trusted PowerShell", async (t) => {
    usePlatform(t, "win32");
    mockMemory(t, () => 32_768);
    mockCpu(t, [[]]);
    mockPowerShellResolver(t, null);
    const calls = mockExec(t, () => ({ output: "[]" }));

    const result = await readHostResources();
    assert.deepEqual(result, { freeMemoryBytes: 32_768 });
    assert.equal(calls.length, 0);
  });

  await t.test("unknown memory, CPU, and volume measurements are omitted", async (t) => {
    usePlatform(t, "linux");
    mockMemory(t, () => { throw new Error("unknown memory"); });
    mockCpu(t, [[]]);
    mockExec(t, () => ({ error: new Error("unknown volumes") }));

    const result = await readHostResources();
    assert.deepEqual(result, {});
    assert.equal("freeMemoryBytes" in result, false);
    assert.equal("cpuUsagePercent" in result, false);
    assert.equal("volumes" in result, false);
  });

  await t.test("zero-delta cores do not erase an advancing aggregate", async (t) => {
    usePlatform(t, "linux");
    mockMemory(t, () => 4096);
    mockCpu(t, [
      [cpu(100, 0, 900), cpu(200, 0, 1800)],
      [cpu(100, 0, 900), cpu(300, 100, 2100)],
    ]);
    mockExec(t, () => ({ output: LINUX_DF }));

    const result = await readHostResources();
    assert.equal(result.cpuUsagePercent, 40);
  });

  await t.test("all unchanged cores omit CPU usage", async (t) => {
    usePlatform(t, "linux");
    mockMemory(t, () => 4096);
    const snapshot = [cpu(100, 0, 900), cpu(200, 0, 1800)];
    mockCpu(t, [snapshot, snapshot]);
    mockExec(t, () => ({ output: LINUX_DF }));

    const result = await readHostResources();
    assert.equal("cpuUsagePercent" in result, false);
  });

  await t.test("counter resets and malformed volume output never become zero", async (t) => {
    usePlatform(t, "linux");
    mockMemory(t, () => 2048);
    const [before, after] = cpuPair();
    after[0]!.times.idle = before[0]!.times.idle - 1;
    mockCpu(t, [before, after]);
    mockExec(t, () => ({ output: "not a df report\n" }));

    const result = await readHostResources();
    assert.deepEqual(result, { freeMemoryBytes: 2048 });
  });
});
