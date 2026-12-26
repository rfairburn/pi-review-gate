/**
 * Local host OS and native CPU evidence for SessionHosts (#1344).
 *
 * `os.arch()` and `process.arch` describe the Node binary, not necessarily the
 * host. `os.machine()` instead asks the OS for its machine type. Known machine
 * spellings are translated to the Node-style architecture names used by the
 * host protocol; unknown spellings are not guessed.
 *
 * Two platforms need additional evidence:
 * - Darwin can report x86_64 through uname when an x64 process is running under
 *   Rosetta. hw.optional.arm64 describes the native hardware, while
 *   sysctl.proc_translated describes Rosetta translation.
 * - On Windows, PROCESSOR_ARCHITEW6432 is the native architecture visible to a
 *   WOW64 process. The machine-wide registry PROCESSOR_ARCHITECTURE value
 *   records the native OS architecture and is not rewritten for emulated
 *   processes, so it is queried directly instead of using process evidence.
 *
 * No architecture is inferred from a display label or from the Node binary.
 * A missing, malformed, or conflicting answer simply omits `arch`.
 */
import childProcess, { type ChildProcess } from "node:child_process";
import os from "node:os";
import { win32 } from "node:path";

const PROBE_TIMEOUT_MS = 1_000;
const PROBE_SETTLE_GRACE_MS = 100;
const PROBE_MAX_OUTPUT_BYTES = 4_096;
const SYSCTL = "/usr/sbin/sysctl";

/** OS machine spellings which have an unambiguous Node-style equivalent. */
const ARCHITECTURES = new Map<string, string>([
  ["x86_64", "x64"],
  ["amd64", "x64"],
  ["x64", "x64"],
  ["i386", "ia32"],
  ["i486", "ia32"],
  ["i586", "ia32"],
  ["i686", "ia32"],
  ["x86", "ia32"],
  ["ia32", "ia32"],
  ["aarch64", "arm64"],
  ["arm64", "arm64"],
  ["arm", "arm"],
  ["armv6l", "arm"],
  ["armv7l", "arm"],
  // armv8l can be a 32-bit compatibility view of an arm64 kernel.
  ["armhf", "arm"],
  ["ppc", "ppc"],
  ["ppc64", "ppc64"],
  ["ppc64le", "ppc64"],
  ["s390", "s390"],
  ["s390x", "s390x"],
  ["riscv64", "riscv64"],
  ["loong64", "loong64"],
  ["loongarch64", "loong64"],
  ["mips", "mips"],
  ["mipsel", "mipsel"],
]);

function normalizeArchitecture(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return ARCHITECTURES.get(value.trim().toLowerCase());
}

function machineArchitecture(): string | undefined {
  try {
    if (typeof os.machine !== "function") return undefined;
    return normalizeArchitecture(os.machine());
  } catch {
    return undefined;
  }
}

function hostResult(platform: string, arch?: string): { platform: string; arch?: string } {
  return arch === undefined ? { platform } : { platform, arch };
}

/**
 * Run one fixed native query without a shell. Both the child timeout and an
 * outer settlement timer are used: the latter also bounds a mocked or broken
 * child which never invokes its callback. Late callbacks are harmless.
 */
function readNativeCommand(file: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let child: ChildProcess | undefined;
    let timer: NodeJS.Timeout | undefined;

    const finish = (value: string | undefined): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(value);
    };

    timer = setTimeout(() => {
      try { child?.kill("SIGKILL"); } catch { /* the bounded result is already unknown */ }
      finish(undefined);
    }, PROBE_TIMEOUT_MS + PROBE_SETTLE_GRACE_MS);
    timer.unref();

    try {
      child = childProcess.execFile(file, [...args], {
        encoding: "utf8",
        timeout: PROBE_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: PROBE_MAX_OUTPUT_BYTES,
        shell: false,
        windowsHide: true,
      }, (error, stdout) => {
        if (error) {
          finish(undefined);
          return;
        }
        try {
          const text = String(stdout ?? "");
          const trimmed = text.trim();
          finish(trimmed.length <= PROBE_MAX_OUTPUT_BYTES ? trimmed : undefined);
        } catch {
          finish(undefined);
        }
      });
      child.once("error", () => finish(undefined));
    } catch {
      finish(undefined);
    }
  });
}

async function darwinArchitecture(machine: string | undefined): Promise<string | undefined> {
  // A native arm64 uname answer is already direct OS evidence. Avoid spawning
  // anything in the common native Apple Silicon case.
  if (machine === "arm64") return "arm64";

  const [arm64Capability, translated] = await Promise.all([
    readNativeCommand(SYSCTL, ["-in", "hw.optional.arm64"]),
    readNativeCommand(SYSCTL, ["-in", "sysctl.proc_translated"]),
  ]);
  const hasArm64 = arm64Capability === "1" ? true : arm64Capability === "0" ? false : undefined;
  const isTranslated = translated === "1" ? true : translated === "0" ? false : undefined;

  if (hasArm64 === true) return "arm64";
  // A positive hardware answer and a translation answer must not be used to
  // override one another when they conflict.
  if (hasArm64 === false && isTranslated === true) return undefined;
  if (isTranslated === true) {
    // Rosetta translates x64 processes. The x64 machine answer establishes
    // which side of that translation is being observed; arm64 is the native
    // hardware answer. Unknown machine evidence is not enough to guess.
    return machine === "x64" || machine === "arm64" ? "arm64" : undefined;
  }
  if (isTranslated === false) {
    return machine === "x64" || machine === "arm64" ? machine : undefined;
  }
  // On a known non-ARM machine, a negative hardware answer is sufficient even
  // if the translation-specific oid is unavailable on an older macOS.
  if (hasArm64 === false && machine === "x64") return "x64";
  // Both queries succeeded with empty output: neither Apple Silicon oid exists,
  // which is the normal Intel Mac case. A failed query remains undefined.
  if (arm64Capability === "" && translated === "" && machine === "x64") return "x64";
  return undefined;
}

/** Read a Windows environment name case-insensitively without merging conflicts. */
function windowsEnvironmentValue(name: string): string | undefined {
  const environment = process.env;
  const upperName = name.toUpperCase();
  let value: string | undefined;
  for (const key of Object.keys(environment)) {
    if (key.toUpperCase() !== upperName) continue;
    const candidate = environment[key];
    if (typeof candidate !== "string") continue;
    if (value !== undefined && value !== candidate) return undefined;
    value = candidate;
  }
  return value;
}

async function windowsRegistryArchitecture(): Promise<string | undefined> {
  const systemRoot = windowsEnvironmentValue("SystemRoot") ?? windowsEnvironmentValue("windir");
  if (typeof systemRoot !== "string" || systemRoot.trim().length === 0 || systemRoot.includes("\0")) return undefined;
  const executable = win32.join(systemRoot, "System32", "reg.exe");
  const answer = await readNativeCommand(executable, [
    "query",
    "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
    "/v",
    "PROCESSOR_ARCHITECTURE",
  ]);
  const match = answer?.match(/^\s*PROCESSOR_ARCHITECTURE\s+REG_SZ\s+(\S+)\s*$/imu);
  return normalizeArchitecture(match?.[1]);
}

async function windowsArchitecture(): Promise<string | undefined> {
  const nativeValue = windowsEnvironmentValue("PROCESSOR_ARCHITEW6432");
  if (nativeValue !== undefined) {
    const native = normalizeArchitecture(nativeValue);
    if (native !== undefined) return native;
  }
  // The machine-wide registry value describes the native OS architecture and
  // is not rewritten for emulated processes, including x64 on ARM64.
  return windowsRegistryArchitecture();
}

/**
 * Read the local host's Node-style OS name and, when native evidence is
 * available, its native OS architecture. Never rejects because a native
 * architecture query fails; an unknown architecture is omitted.
 */
export async function readHostPlatform(): Promise<{ platform: string; arch?: string }> {
  const platform = os.platform();
  const machine = machineArchitecture();
  try {
    if (platform === "darwin") return hostResult(platform, await darwinArchitecture(machine));
    if (platform === "win32") return hostResult(platform, await windowsArchitecture());
    return hostResult(platform, machine);
  } catch {
    return hostResult(platform);
  }
}
