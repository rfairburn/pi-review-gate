import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import os from "node:os";
import test, { type TestContext } from "node:test";

import { readHostPlatform } from "../src/session-host/host-platform";

interface CommandCall {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: childProcess.ExecFileOptions;
}

function mockEnvironment(t: TestContext, values: Record<string, string>): void {
  const descriptor = Object.getOwnPropertyDescriptor(process, "env");
  assert.ok(descriptor, "process.env descriptor");
  Object.defineProperty(process, "env", { ...descriptor, value: { ...values } });
  t.after(() => Object.defineProperty(process, "env", descriptor));
}

function mockOs(t: TestContext, platform: NodeJS.Platform, machine: string | (() => string)): void {
  t.mock.method(os, "platform", () => platform);
  t.mock.method(os, "machine", typeof machine === "function" ? machine : () => machine);
}

function forbidCommands(t: TestContext): void {
  const unexpected = (() => {
    throw new Error("a native command was not expected");
  }) as unknown as typeof childProcess.execFile;
  t.mock.method(childProcess, "execFile", unexpected);
}

/** Mock execFile's callback seam and return an inert owned child handle. */
function mockCommands(
  t: TestContext,
  answer: (file: string, args: readonly string[]) => string | Error,
): CommandCall[] {
  const calls: CommandCall[] = [];
  const mocked = ((file: string, args: readonly string[], options: childProcess.ExecFileOptions,
    callback: (error: Error | null, stdout: string) => void) => {
    calls.push({ file, args: [...args], options });
    let result: string | Error;
    try {
      result = answer(file, args);
    } catch (error) {
      result = error instanceof Error ? error : new Error("mock failure");
    }
    queueMicrotask(() => {
      if (result instanceof Error) callback(result, "");
      else callback(null, result);
    });
    return {
      once: () => undefined,
      kill: () => true,
    } as unknown as ChildProcess;
  }) as unknown as typeof childProcess.execFile;
  t.mock.method(childProcess, "execFile", mocked);
  return calls;
}

function mockDarwin(
  t: TestContext,
  machine: string,
  arm64Capability: string | Error,
  translated: string | Error,
): CommandCall[] {
  mockOs(t, "darwin", machine);
  mockEnvironment(t, {});
  return mockCommands(t, (file, args) => {
    if (file !== "/usr/sbin/sysctl") return new Error(`unexpected file: ${file}`);
    if (args.includes("hw.optional.arm64")) return arm64Capability;
    if (args.includes("sysctl.proc_translated")) return translated;
    return new Error(`unexpected arguments: ${args.join(" ")}`);
  });
}

test("Linux normalizes native os.machine aliases to Node-style architectures", async (t) => {
  const cases = [
    ["x86_64", "x64"],
    ["amd64", "x64"],
    ["aarch64", "arm64"],
    ["arm64", "arm64"],
    ["i686", "ia32"],
    ["ppc64le", "ppc64"],
    ["loongarch64", "loong64"],
  ] as const;
  for (const [machine, arch] of cases) {
    await t.test(machine, async (t) => {
      mockOs(t, "linux", machine);
      mockEnvironment(t, {});
      forbidCommands(t);
      assert.deepEqual(await readHostPlatform(), { platform: "linux", arch });
    });
  }
});

test("Linux omits an unrecognized machine instead of guessing from Node", async (t) => {
  mockOs(t, "linux", "not-a-known-machine");
  mockEnvironment(t, {});
  forbidCommands(t);
  assert.deepEqual(await readHostPlatform(), { platform: "linux" });
});

test("Linux omits architecture when the OS machine query fails", async (t) => {
  mockOs(t, "linux", () => { throw new Error("machine unavailable"); });
  mockEnvironment(t, {});
  forbidCommands(t);
  assert.deepEqual(await readHostPlatform(), { platform: "linux" });
});

test("Darwin native arm64 needs no emulation probe", async (t) => {
  mockOs(t, "darwin", "arm64");
  mockEnvironment(t, {});
  forbidCommands(t);
  assert.deepEqual(await readHostPlatform(), { platform: "darwin", arch: "arm64" });
});

test("Darwin Intel x64 uses successful empty Apple Silicon oid answers", async (t) => {
  const calls = mockDarwin(t, "x86_64", "", "");
  assert.deepEqual(await readHostPlatform(), { platform: "darwin", arch: "x64" });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.args[0], "-in");
    assert.equal(call.options.timeout, 1_000);
    assert.equal(call.options.killSignal, "SIGKILL");
    assert.equal(call.options.maxBuffer, 4_096);
    assert.equal(call.options.shell, false);
  }
});

test("Darwin Rosetta x64 reports native arm64 even when Node arch is different", async (t) => {
  mockOs(t, "darwin", "x86_64");
  t.mock.method(os, "arch", () => "ia32");
  mockEnvironment(t, {});
  // The translation oid is sufficient here; hw.optional.arm64 may be absent on
  // an older macOS and must not turn the probe into a Node-binary guess.
  const calls = mockCommands(t, (file, args) => {
    if (file !== "/usr/sbin/sysctl") return new Error(`unexpected file: ${file}`);
    if (args.includes("hw.optional.arm64")) return new Error("oid unavailable");
    if (args.includes("sysctl.proc_translated")) return "1\r\n";
    return new Error(`unexpected arguments: ${args.join(" ")}`);
  });
  assert.deepEqual(await readHostPlatform(), { platform: "darwin", arch: "arm64" });
  assert.equal(calls.length, 2);
});

test("Darwin direct hardware evidence identifies Apple Silicon", async (t) => {
  mockDarwin(t, "x86_64", "1\n", "0\n");
  assert.deepEqual(await readHostPlatform(), { platform: "darwin", arch: "arm64" });
});

test("Darwin omits architecture when native evidence is unavailable", async (t) => {
  mockDarwin(t, "x86_64", new Error("sysctl unavailable"), new Error("sysctl unavailable"));
  assert.deepEqual(await readHostPlatform(), { platform: "darwin" });
});

test("Windows WOW64 uses PROCESSOR_ARCHITEW6432 for the native architecture", async (t) => {
  const cases = [
    ["ARM64", "arm64"],
    ["AMD64", "x64"],
  ] as const;
  for (const [native, arch] of cases) {
    await t.test(native, async (t) => {
      mockOs(t, "win32", "i686");
      mockEnvironment(t, {
        PROCESSOR_ARCHITECTURE: "x86",
        PROCESSOR_ARCHITEW6432: native,
      });
      forbidCommands(t);
      assert.deepEqual(await readHostPlatform(), { platform: "win32", arch });
    });
  }
});

test("Windows registry query reports x64", async (t) => {
  mockOs(t, "win32", "x86_64");
  mockEnvironment(t, {
    PROCESSOR_ARCHITECTURE: "AMD64",
    SystemRoot: "C:\\Windows",
  });
  mockCommands(t, () => "    PROCESSOR_ARCHITECTURE    REG_SZ    AMD64\r\n");
  assert.deepEqual(await readHostPlatform(), { platform: "win32", arch: "x64" });
});

test("Windows x64 emulation on ARM64 reports native arm64", async (t) => {
  mockOs(t, "win32", "x86_64");
  mockEnvironment(t, {
    // The process value can remain AMD64; the machine-wide registry value is ARM64.
    PROCESSOR_ARCHITECTURE: "AMD64",
    SystemRoot: "C:\\Windows",
  });
  mockCommands(t, () => "    PROCESSOR_ARCHITECTURE    REG_SZ    ARM64\r\n");
  assert.deepEqual(await readHostPlatform(), { platform: "win32", arch: "arm64" });
});

test("Windows uses a bounded registry query", async (t) => {
  mockOs(t, "win32", "unknown");
  mockEnvironment(t, {
    PROCESSOR_ARCHITECTURE: "x86",
    SystemRoot: "C:\\Windows",
  });
  const calls = mockCommands(t, (file, args) => {
    if (!file.endsWith("\\System32\\reg.exe")) {
      return new Error(`unexpected file: ${file}`);
    }
    assert.deepEqual(args, [
      "query",
      "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
      "/v",
      "PROCESSOR_ARCHITECTURE",
    ]);
    return "    PROCESSOR_ARCHITECTURE    REG_SZ    ARM64\r\n";
  });
  assert.deepEqual(await readHostPlatform(), { platform: "win32", arch: "arm64" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.options.timeout, 1_000);
  assert.equal(calls[0]!.options.killSignal, "SIGKILL");
  assert.equal(calls[0]!.options.maxBuffer, 4_096);
  assert.equal(calls[0]!.options.shell, false);
  assert.equal(calls[0]!.options.windowsHide, true);
});

test("Windows omits architecture when the native fallback cannot answer", async (t) => {
  mockOs(t, "win32", "unknown");
  mockEnvironment(t, {
    PROCESSOR_ARCHITECTURE: "x86",
    SystemRoot: "C:\\Windows",
  });
  mockCommands(t, () => new Error("reg.exe unavailable"));
  assert.deepEqual(await readHostPlatform(), { platform: "win32" });
});
