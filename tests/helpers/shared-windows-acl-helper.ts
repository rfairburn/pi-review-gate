import childProcess, { type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { after } from "node:test";
import type { TestContext } from "node:test";
import { resolveTrustedSystemPowerShell } from "../../src/session-host/network/peer-state-windows-permissions";

/**
 * One reusable PowerShell process for a test file's Windows permission checks.
 *
 * Production starts a new `powershell.exe` for every check, which costs about
 * half a second, nearly all of it start-up. `shareWindowsAclHelper()` sends the
 * same fixed script and the same request to one process that stays open for the
 * file. Each request still runs in a new runspace of the same PowerShell, as the
 * same user, against the real files, and answers with the script's own exit
 * code and output. Only process start-up is shared.
 *
 * It redirects launches whose program and arguments are exactly those of the
 * permission policy or of the private state folder creator
 * (scripts/session-host-state-directory.cjs); every other launch, and every process a test starts, is untouched.
 * `useOneShotAclHelper(t)` puts one case back on the production route. The
 * permission helper's own tests never use this, and
 * `shared-windows-acl-helper.test.ts` compares the two routes' answers.
 */

const HELPER_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"];

/**
 * The permission scripts pin the console input encoding first. In a process
 * that serves many requests that assignment would discard the request already
 * placed on the console input, so exactly that one statement is removed. The
 * request is ASCII, so the encoding does not affect how it is read.
 */
const INPUT_ENCODING_LINE = /try \{ \[Console\]::InputEncoding ?= ?[^\n}]*\} catch \{ \}/;

const SERVER_SCRIPT = `
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System; using System.Globalization; using System.Management.Automation.Host;
public class PrgAclHost : PSHost {
  public int Code; public bool Exited; Guid id=Guid.NewGuid();
  public override void SetShouldExit(int c){Code=c;Exited=true;}
  public override string Name{get{return "PrgAclHost";}}
  public override Version Version{get{return new Version(1,0);}}
  public override Guid InstanceId{get{return id;}}
  public override PSHostUserInterface UI{get{return null;}}
  public override CultureInfo CurrentCulture{get{return CultureInfo.InvariantCulture;}}
  public override CultureInfo CurrentUICulture{get{return CultureInfo.InvariantCulture;}}
  public override void EnterNestedPrompt(){} public override void ExitNestedPrompt(){}
  public override void NotifyBeginApplication(){} public override void NotifyEndApplication(){}
}
'@
$pipe=[IO.Pipes.NamedPipeServerStream]::new('__PIPE__',[IO.Pipes.PipeDirection]::InOut,1,[IO.Pipes.PipeTransmissionMode]::Byte,[IO.Pipes.PipeOptions]::Asynchronous)
$connecting=$pipe.BeginWaitForConnection($null,$null)
if(-not $connecting.AsyncWaitHandle.WaitOne(30000)){exit 1}
$pipe.EndWaitForConnection($connecting)
$reader=[IO.BinaryReader]::new($pipe); $writer=[IO.BinaryWriter]::new($pipe); $utf8=[Text.UTF8Encoding]::new($false)
$state=[Management.Automation.Runspaces.InitialSessionState]::CreateDefault(); $state.ExecutionPolicy='Bypass'
$scripts=@{}
try{ while($true){
  $timeout=$reader.ReadInt32()
  $key=$reader.ReadInt32(); $length=$reader.ReadInt32()
  if($length -gt 0){$scripts[$key]=$utf8.GetString($reader.ReadBytes($length))}
  $request=$utf8.GetString($reader.ReadBytes($reader.ReadInt32()))
  $h=[PrgAclHost]::new(); $space=[Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace($h,$state); $space.Open()
  $output=[IO.StringWriter]::new(); [Console]::SetIn([IO.StringReader]::new($request)); [Console]::SetOut($output)
  $shell=[PowerShell]::Create(); $shell.Runspace=$space; [void]$shell.AddScript($scripts[$key]); $code=0
  $running=$shell.BeginInvoke()
  # A check that outlives its bound ends this process, which the test sees as a killed helper.
  if(-not $running.AsyncWaitHandle.WaitOne($timeout)){[Environment]::Exit(1)}
  try{[void]$shell.EndInvoke($running); if($h.Exited){$code=$h.Code}elseif($shell.HadErrors){$code=1}}catch{$code=1}
  $shell.Dispose(); $space.Dispose()
  $bytes=$utf8.GetBytes($output.ToString()); $writer.Write([int]$code); $writer.Write([int]$bytes.Length); $writer.Write($bytes); $writer.Flush()
}}catch [IO.EndOfStreamException]{}catch [IO.IOException]{}finally{$pipe.Dispose()}
`;

interface HelperOptions { input: string; timeout: number; maxBuffer: number }
interface HelperResult { status: number | null; stdout: string }

const realSpawn = childProcess.spawn;
const realSpawnSync = childProcess.spawnSync;
const pause = new Int32Array(new SharedArrayBuffer(4));

/** The script text a launch would run, with a compressed one unpacked first. */
function scriptFrom(encoded: string): string {
  const command = Buffer.from(encoded, "base64").toString("utf16le");
  const packed = /FromBase64String\('([^']+)'\)/.exec(command);
  const script = packed && command.includes("DeflateStream")
    ? (require("node:zlib") as typeof import("node:zlib")).inflateRawSync(Buffer.from(packed[1]!, "base64")).toString("utf8")
    : command;
  if (!INPUT_ENCODING_LINE.test(script)) throw new Error("the permission script no longer sets the console input encoding as expected");
  return script.replace(INPUT_ENCODING_LINE, "");
}

class SharedHelper {
  private pipe: number | undefined;
  private server: ChildProcess | undefined;
  private readonly scripts = new Map<string, number>();

  constructor(readonly executable: string) {}

  private start(): number {
    const name = `prg-acl-${process.pid}-${randomBytes(8).toString("hex")}`;
    const command = Buffer.from(SERVER_SCRIPT.replace("__PIPE__", name), "utf16le").toString("base64");
    this.scripts.clear();
    this.server = realSpawn(this.executable, [...HELPER_ARGS, command], {
      cwd: join(this.executable, ".."), windowsHide: true, stdio: "ignore",
    });
    this.server.unref();
    // The caller is synchronous, so wait for the pipe without the event loop.
    for (const deadline = Date.now() + 30_000; ; Atomics.wait(pause, 0, 0, 15)) {
      try {
        return openSync(`\\\\.\\pipe\\${name}`, "r+");
      } catch (error) {
        if (Date.now() > deadline) throw new Error("the shared permission helper did not start", { cause: error });
      }
    }
  }

  private read(pipe: number, length: number): Buffer {
    const bytes = Buffer.alloc(length);
    for (let offset = 0; offset < length;) {
      const count = readSync(pipe, bytes, offset, length - offset, null);
      if (count === 0) throw new Error("the shared permission helper ended");
      offset += count;
    }
    return bytes;
  }

  ask(encoded: string, options: HelperOptions): HelperResult {
    const pipe = this.pipe ??= this.start();
    let key = this.scripts.get(encoded);
    const script = key === undefined ? Buffer.from(scriptFrom(encoded)) : Buffer.alloc(0);
    if (key === undefined) this.scripts.set(encoded, key = this.scripts.size);
    const input = Buffer.from(options.input);
    const head = Buffer.alloc(12);
    head.writeInt32LE(options.timeout, 0);
    head.writeInt32LE(key, 4);
    head.writeInt32LE(script.length, 8);
    const size = Buffer.alloc(4);
    size.writeInt32LE(input.length);
    try {
      const message = Buffer.concat([head, script, size, input]);
      for (let offset = 0; offset < message.length;) offset += writeSync(pipe, message, offset);
      const answer = this.read(pipe, 8);
      const stdout = this.read(pipe, answer.readInt32LE(4));
      // The production bounds: too much output is a killed helper with its prefix.
      if (stdout.length > options.maxBuffer) return { status: null, stdout: stdout.subarray(0, options.maxBuffer).toString() };
      return { status: answer.readInt32LE(0), stdout: stdout.toString() };
    } catch {
      this.close();
      return { status: null, stdout: "" };
    }
  }

  /** Closing the pipe ends the server; wait for that exit when a loop is available. */
  close(): Promise<void> {
    const { pipe, server } = this;
    this.pipe = undefined;
    this.server = undefined;
    if (pipe !== undefined) closeSync(pipe);
    if (!server || server.exitCode !== null || server.signalCode !== null) return Promise.resolve();
    server.ref();
    return new Promise((resolve) => {
      // Our own server, which ends when its pipe closes; the kill is only a hang guard.
      const guard = setTimeout(() => { server.kill(); }, 10_000);
      server.once("exit", () => { clearTimeout(guard); resolve(); });
    });
  }
}

/** The parts of a child process the awaited production executor uses. */
function answeredChild(helper: SharedHelper, encoded: string, options: { timeoutMs?: number }): ChildProcess {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const chunks: Buffer[] = [];
  let done = false;
  const close = (status: number | null): void => {
    if (done) return;
    done = true;
    setImmediate(() => child.emit("close", status, status === null ? "SIGTERM" : null));
  };
  const stdout = new PassThrough();
  child.pid = undefined; // there is no process of its own to signal
  child.stdout = stdout;
  child.stderr = new PassThrough();
  child.kill = () => { close(null); return true; };
  child.stdin = new Writable({
    write(chunk: Buffer, _encoding, next) { chunks.push(Buffer.from(chunk)); next(); },
    final(next) {
      next();
      setImmediate(() => {
        if (done) return;
        const answer = helper.ask(encoded, {
          input: Buffer.concat(chunks).toString(), timeout: options.timeoutMs ?? 30_000, maxBuffer: 1 << 24,
        });
        stdout.once("end", () => close(answer.status));
        stdout.end(answer.stdout);
        stdout.resume();
      });
    },
  });
  return child as unknown as ChildProcess;
}

let shared: SharedHelper | undefined;
let oneShot = 0;
let answered = 0;

/** The shared helper and script for a launch it may answer. */
function sharedLaunch(file: unknown, args: unknown): { helper: SharedHelper; encoded: string } | undefined {
  if (!shared || oneShot > 0 || file !== shared.executable || !Array.isArray(args) || args.length !== HELPER_ARGS.length + 1
    || !HELPER_ARGS.every((value, index) => args[index] === value) || !isPermissionScript(String(args.at(-1)))) return undefined;
  answered++;
  return { helper: shared, encoded: String(args.at(-1)) };
}

// Installed on import: scripts/session-host-state-directory.cjs keeps the launch
// functions it finds when it is loaded. A test file whose other imports load that
// script must import this helper first. Until a file shares the helper, and for
// every other launch, these only pass the call on.
if (process.platform === "win32") {
  childProcess.spawnSync = function (this: unknown, ...call: unknown[]) {
    const launch = sharedLaunch(call[0], call[1]);
    return launch ? launch.helper.ask(launch.encoded, call[2] as HelperOptions) : Reflect.apply(realSpawnSync, this, call);
  } as typeof childProcess.spawnSync;
  childProcess.spawn = function (this: unknown, ...call: unknown[]) {
    const launch = sharedLaunch(call[0], call[1]);
    return launch ? answeredChild(launch.helper, launch.encoded, {}) : Reflect.apply(realSpawn, this, call);
  } as typeof childProcess.spawn;
}

/** Call once at the top of a test file. Does nothing outside Windows. */
export function shareWindowsAclHelper(): void {
  if (process.platform !== "win32" || shared) return;
  const executable = resolveTrustedSystemPowerShell();
  if (!executable) return;
  const helper = shared = new SharedHelper(executable);
  after(async () => {
    shared = undefined;
    await helper.close();
  });
}

/** How many checks the shared helper has answered in this process. */
export function sharedAclHelperAnswers(): number {
  return answered;
}

const known = new Map<string, boolean>();
/** The two permission policy scripts and the private state folder creator, and no other. */
function isPermissionScript(encoded: string): boolean {
  let answer = known.get(encoded);
  if (answer === undefined) {
    const command = Buffer.from(encoded, "base64").toString("utf16le");
    known.set(encoded, answer = command.startsWith("$b=[Convert]::FromBase64String(") || command.includes("function Read-Evidence(") || command.includes('"outcome":"created-protected"'));
  }
  return answer;
}

/** Run one case's body with a new PowerShell process per check, as production does. Its later cleanup hooks may use the shared one. */
export function useOneShotAclHelper(t: TestContext): void {
  oneShot++;
  t.after(() => { oneShot--; });
}

/** Run one synchronous step with a new PowerShell process per check. */
export function withOneShotAclHelper<T>(step: () => T): T {
  oneShot++;
  try {
    return step();
  } finally {
    oneShot--;
  }
}
