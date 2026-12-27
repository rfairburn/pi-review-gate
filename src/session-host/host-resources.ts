import childProcess = require("node:child_process");
import os = require("node:os");
import { resolveTrustedSystemPowerShell } from "./network/peer-state-windows-permissions";

export interface HostResources {
  readonly freeMemoryBytes?: number;
  readonly cpuUsagePercent?: number;
  readonly volumes?: readonly {
    readonly mount: string;
    readonly freeBytes: number;
  }[];
}

type Volume = {
  readonly mount: string;
  readonly freeBytes: number;
};

type CpuCoreSample = {
  readonly total: number;
  readonly idle: number;
};

type CpuSample = {
  readonly cores: readonly CpuCoreSample[];
};

const CPU_SAMPLE_INTERVAL_MS = 100;
const POSIX_PROBE_TIMEOUT_MS = 2_000;
// Leave room for the CPU sample and transport under the 3 s roster read deadline.
const WINDOWS_PROBE_TIMEOUT_MS = 2_300;
const MAX_PROBE_OUTPUT_BYTES = 8 * 1024 * 1024;

// df -l removes network file systems, while these additional types are local
// pseudo/virtual file systems rather than mounted storage volumes.
const NON_LOCAL_POSIX_TYPES = new Set([
  "autofs",
  "binfmt_misc",
  "bpf",
  "cgroup",
  "cgroup2",
  "configfs",
  "debugfs",
  "devfs",
  "devtmpfs",
  "efivarfs",
  "fusectl",
  "hugetlbfs",
  "mqueue",
  "nsfs",
  "perf_event",
  "pipefs",
  "proc",
  "pstore",
  "ramfs",
  "resctrl",
  "rootfs",
  "rpc_pipefs",
  "securityfs",
  "selinuxfs",
  "sockfs",
  "squashfs",
  "swap",
  "sysfs",
  "tmpfs",
  "tracefs",
  "overlay",
  "nfs",
  "nfs4",
  "cifs",
  "smbfs",
  "smb3",
  "sshfs",
  "fuse.sshfs",
  "curlftpfs",
  "davfs",
  "webdav",
  "afs",
  "blobfuse",
  "blobfuse2",
  "ceph",
  "ceph-fuse",
  "gcsfuse",
  "glusterfs",
  "goofys",
  "gvfsd-fuse",
  "9p",
  "ncpfs",
  "rclone",
  "s3fs",
]);

const NON_LOCAL_POSIX_SOURCES = new Set([
  "autofs",
  "cgroup",
  "cgroup2",
  "devfs",
  "devtmpfs",
  "efivarfs",
  "none",
  "proc",
  "ramfs",
  "rootfs",
  "sysfs",
  "tmpfs",
  "overlay",
]);

const NON_LOCAL_WINDOWS_FILE_SYSTEMS = new Set([
  "afs",
  "cifs",
  "davfs",
  "nfs",
  "nfs4",
  "ram",
  "ramfs",
  "smb",
  "smb3",
  "smbfs",
  "tmpfs",
  "webdav",
]);

function isByteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isCounter(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function readFreeMemory(): number | undefined {
  try {
    const freeMemoryBytes = os.freemem();
    return isByteCount(freeMemoryBytes) ? freeMemoryBytes : undefined;
  } catch {
    return undefined;
  }
}

function readCpuSample(): CpuSample | undefined {
  try {
    const cpus = os.cpus();
    if (!Array.isArray(cpus) || cpus.length === 0) return undefined;

    const cores: CpuCoreSample[] = [];
    for (const cpu of cpus) {
      if (cpu === null || typeof cpu !== "object" || cpu.times === null || typeof cpu.times !== "object") {
        return undefined;
      }
      const times = cpu.times;
      const values = [times.user, times.nice, times.sys, times.idle, times.irq];
      for (const value of values) {
        if (!isCounter(value)) return undefined;
      }
      const total = values.reduce((sum, value) => sum + value, 0);
      if (!Number.isFinite(total) || total > Number.MAX_SAFE_INTEGER) return undefined;
      cores.push({ total, idle: times.idle });
    }
    return { cores };
  } catch {
    return undefined;
  }
}

async function readCpuUsage(): Promise<number | undefined> {
  const before = readCpuSample();
  if (before === undefined) return undefined;

  try {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, CPU_SAMPLE_INTERVAL_MS);
    });
  } catch {
    return undefined;
  }

  const after = readCpuSample();
  if (after === undefined || after.cores.length !== before.cores.length) return undefined;

  let totalDelta = 0;
  let idleDelta = 0;
  for (let index = 0; index < before.cores.length; index += 1) {
    const first = before.cores[index]!;
    const second = after.cores[index]!;
    const coreTotalDelta = second.total - first.total;
    const coreIdleDelta = second.idle - first.idle;
    if (coreTotalDelta < 0 || coreIdleDelta < 0 || coreIdleDelta > coreTotalDelta) return undefined;
    totalDelta += coreTotalDelta;
    idleDelta += coreIdleDelta;
  }

  if (!Number.isFinite(totalDelta) || totalDelta <= 0 || !Number.isFinite(idleDelta)) return undefined;
  const usage = ((totalDelta - idleDelta) / totalDelta) * 100;
  return Number.isFinite(usage) && usage >= 0 && usage <= 100 ? usage : undefined;
}

type ProbeError = Error & {
  readonly code?: number | string;
  readonly killed?: boolean;
  readonly signal?: NodeJS.Signals | null;
};

type ProbeResult = {
  readonly stdout: string;
  readonly partial: boolean;
};

/**
 * execFile supplies the asynchronous, non-blocking probe and its timeout and
 * output bounds. No shell is involved, so a probe cannot invoke a shell
 * fallback or inherit a command line from user input. A plain POSIX exit 1
 * can still carry useful stdout; its partial flag lets the parser decide
 * whether any usable rows remain.
 */
function runProbe(
  file: string,
  args: readonly string[],
  timeoutMs: number,
  posix: boolean,
): Promise<ProbeResult | undefined> {
  return new Promise((resolve) => {
    // execFile's own timeout signals the child but its callback can still wait
    // for a stuck disk. Do not withhold other metrics while that settles.
    const deadline = setTimeout(() => resolve(undefined), timeoutMs + 100);
    try {
      childProcess.execFile(file, [...args], {
        shell: false,
        windowsHide: true,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: MAX_PROBE_OUTPUT_BYTES,
        ...(posix ? { env: { ...process.env, LC_ALL: "C" } } : {}),
      }, (error, stdout) => {
        clearTimeout(deadline);
        const probeError = error as ProbeError | null | undefined;
        const partial = posix && probeError != null && probeError.code === 1
          && !probeError.killed && !probeError.signal;
        if (error && !partial) {
          resolve(undefined);
          return;
        }
        if (typeof stdout !== "string") {
          resolve(undefined);
          return;
        }
        resolve({ stdout, partial });
      });
    } catch {
      clearTimeout(deadline);
      resolve(undefined);
    }
  });
}

function decodeDfField(value: string): string {
  const escapes: Readonly<Record<string, string>> = {
    "040": " ",
    "011": "\t",
    "012": "\n",
    "134": "\\",
  };
  return value.replace(/\\(040|011|012|134)/gu, (match: string, octal: string) => escapes[octal] ?? match);
}

function posixBlockBytes(column: string): number | undefined {
  const match = /^(\d+)([kmgt]?|b)-blocks$/iu.exec(column);
  if (match === null) return undefined;
  const amount = Number(match[1]);
  const suffix = (match[2] ?? "").toLowerCase();
  const multiplier = suffix === "b" ? 1
    : suffix === "k" ? 1024
      : suffix === "m" ? 1024 ** 2
        : suffix === "g" ? 1024 ** 3
          : suffix === "t" ? 1024 ** 4
            : 1;
  const bytes = amount * multiplier;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

function isVirtualPosixMount(mount: string): boolean {
  const normalized = mount.length > 1 ? mount.replace(/\/+$/u, "") : mount;
  return normalized === "/dev" || normalized.startsWith("/dev/")
    || normalized === "/proc" || normalized.startsWith("/proc/")
    || normalized === "/sys" || normalized.startsWith("/sys/")
    || normalized === "/run" || normalized.startsWith("/run/");
}

function isExcludedPosixFilesystem(type: string | undefined, source: string, mount: string): boolean {
  const normalizedType = type?.toLowerCase();
  const unprefixedType = normalizedType?.startsWith("fuse.")
    ? normalizedType.slice("fuse.".length)
    : normalizedType;
  if (normalizedType !== undefined && NON_LOCAL_POSIX_TYPES.has(normalizedType)) return true;
  if (unprefixedType !== undefined && NON_LOCAL_POSIX_TYPES.has(unprefixedType)) return true;

  const normalizedSource = source.toLowerCase();
  if (NON_LOCAL_POSIX_SOURCES.has(normalizedSource)) return true;
  if (normalizedSource.startsWith("map ") || normalizedSource.startsWith("autofs")) return true;
  if (normalizedSource.includes("://") || normalizedSource.startsWith("//") || /^[^/\s]+:\//u.test(normalizedSource)) {
    return true;
  }

  // macOS df does not always print a filesystem-type column. -l supplies the
  // local-filesystem selection; these mounts are the remaining common virtual
  // mounts when no type is available to inspect.
  return normalizedType === undefined && isVirtualPosixMount(mount);
}

/** Parse POSIX df output, including the optional inode columns on macOS. */
function parsePosixVolumes(output: string, partial: boolean): Volume[] | undefined {
  const lines = output.split(/\r?\n/u);
  let headerIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*Filesystem\s+/u.test(lines[index]!)) {
      headerIndex = index;
      break;
    }
  }
  if (headerIndex < 0) return undefined;

  const header = lines[headerIndex]!.trim().split(/\s+/u);
  if (header.length < 7 || header.at(-2)?.toLowerCase() !== "mounted" || header.at(-1)?.toLowerCase() !== "on") {
    return undefined;
  }
  const columns = header.slice(0, -2);
  const columnCount = columns.length;
  if (columnCount < 5) return undefined;

  const availableIndex = columns.findIndex((column) => /^(?:available|avail)$/iu.test(column));
  const typeIndex = columns.findIndex((column) => /^(?:type|fstype)$/iu.test(column));
  let blockBytes: number | undefined;
  for (const column of columns) {
    const candidate = posixBlockBytes(column);
    if (candidate !== undefined) {
      blockBytes = candidate;
      break;
    }
  }
  if (availableIndex < 0 || blockBytes === undefined) return undefined;

  const fieldPattern = columns.map((column, index) => {
    if (index === 0) return "(.*?)"; // filesystem sources such as "map auto_home" may contain spaces
    if (index === typeIndex) return "(\\S+)";
    if (/^(?:capacity|use%)$/iu.test(column) || column.startsWith("%")) return "(\\d+%)";
    if (/^(?:\\d+(?:[kmgt]?|b)-blocks|used|available|avail|iused|ifree)$/iu.test(column)) return "(\\d+)";
    return "(\\S+)";
  }).join("\\s+");
  const rowPattern = new RegExp(`^\\s*${fieldPattern}\\s+(.*)$`, "u");
  const volumes: Volume[] = [];
  let sawInvalidRow = false;

  for (let index = headerIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trim() === "") continue;
    const match = rowPattern.exec(line);
    if (match === null) {
      sawInvalidRow = true;
      continue;
    }

    const source = decodeDfField(match[1] ?? "");
    const mount = decodeDfField(match[columnCount + 1] ?? "");
    if (mount === "" || mount.includes("\0")) {
      sawInvalidRow = true;
      continue;
    }
    const type = typeIndex >= 0 ? decodeDfField(match[typeIndex + 1] ?? "") : undefined;
    if (isExcludedPosixFilesystem(type, source, mount)) continue;

    const rawAvailable = match[availableIndex + 1];
    if (rawAvailable === undefined || !/^\d+$/u.test(rawAvailable)) {
      sawInvalidRow = true;
      continue;
    }
    const freeBytes = Number(rawAvailable) * blockBytes;
    if (!isByteCount(freeBytes)) {
      sawInvalidRow = true;
      continue;
    }
    volumes.push({ mount, freeBytes });
  }

  // A clean header-only df result is a known empty set. A partial or
  // uninterpretable result with no usable local rows is unknown rather than
  // an invented empty/zero result.
  if ((partial || sawInvalidRow) && volumes.length === 0) return undefined;
  return volumes;
}

function readNonNegativeInteger(value: unknown): number | undefined {
  if (typeof value === "number") return isByteCount(value) ? value : undefined;
  if (typeof value !== "string" || !/^\d+$/u.test(value)) return undefined;
  const parsed = Number(value);
  return isByteCount(parsed) ? parsed : undefined;
}

function parseWindowsVolumes(output: string): Volume[] | undefined {
  const text = output.replace(/^\uFEFF/u, "").trim();
  if (text === "") return [];

  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    return undefined;
  }
  const rows = decoded === null ? [] : Array.isArray(decoded) ? decoded : [decoded];
  const volumes: Volume[] = [];
  let sawInvalidRow = false;

  for (const value of rows) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      sawInvalidRow = true;
      continue;
    }
    const row = value as Record<string, unknown>;
    const driveType = readNonNegativeInteger(row.DriveType);
    if (driveType === undefined) {
      sawInvalidRow = true;
      continue;
    }
    // Removable, fixed, and optical disks are local. Network (4), RAM disk
    // (6), unknown, and other non-storage drive types are not included.
    if (driveType !== 2 && driveType !== 3 && driveType !== 5) continue;

    const fileSystem = typeof row.FileSystem === "string" ? row.FileSystem.toLowerCase() : undefined;
    if (fileSystem !== undefined && NON_LOCAL_WINDOWS_FILE_SYSTEMS.has(fileSystem)) continue;

    // A mounted volume can have an NTFS folder path instead of a drive letter.
    const mount = typeof row.Name === "string" ? row.Name : "";
    if (!/^[A-Za-z]:\\/u.test(mount)) {
      sawInvalidRow = true;
      continue;
    }
    const freeBytes = readNonNegativeInteger(row.FreeSpace);
    if (freeBytes === undefined) {
      sawInvalidRow = true;
      continue;
    }
    volumes.push({ mount, freeBytes });
  }

  if (sawInvalidRow && volumes.length === 0) return undefined;
  return volumes;
}

async function readVolumes(platform: NodeJS.Platform): Promise<Volume[] | undefined> {
  if (platform === "linux") {
    const probe = await runProbe("/bin/df", ["-P", "-T", "-k", "-l"], POSIX_PROBE_TIMEOUT_MS, true);
    return probe === undefined ? undefined : parsePosixVolumes(probe.stdout, probe.partial);
  }
  if (platform === "darwin") {
    const probe = await runProbe("/bin/df", ["-P", "-k", "-l"], POSIX_PROBE_TIMEOUT_MS, true);
    return probe === undefined ? undefined : parsePosixVolumes(probe.stdout, probe.partial);
  }
  if (platform === "win32") {
    const powershell = resolveTrustedSystemPowerShell();
    if (powershell === null) return undefined;
    const command = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); try { "
      + "Get-CimInstance Win32_Volume -ErrorAction Stop | "
      + "Select-Object Name,DriveType,FreeSpace,FileSystem | ConvertTo-Json -Compress "
      + "} catch { exit 1 }";
    const probe = await runProbe(powershell, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      command,
    ], WINDOWS_PROBE_TIMEOUT_MS, false);
    return probe === undefined ? undefined : parseWindowsVolumes(probe.stdout);
  }
  return undefined;
}

/** Sample host memory, CPU busy time, and local mounted volume free space. */
export async function readHostResources(): Promise<HostResources> {
  const platform = process.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") return {};

  const freeMemoryBytes = readFreeMemory();
  // Do not count the volume probe's own PowerShell startup as system load.
  const cpuUsagePercent = await readCpuUsage().catch(() => undefined);
  const volumes = await readVolumes(platform).catch(() => undefined);

  return {
    ...(freeMemoryBytes === undefined ? {} : { freeMemoryBytes }),
    ...(cpuUsagePercent === undefined ? {} : { cpuUsagePercent }),
    ...(volumes === undefined ? {} : { volumes }),
  };
}
