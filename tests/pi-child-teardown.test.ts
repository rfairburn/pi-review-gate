import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { runPromptProcess, PROCESS_TREE_CLEANUP_GRACE_MS } from "../src/adapters/process";
import { BackgroundProcessReadiness } from "../src/background-process-readiness";
import { PiExecutorAdapter, PiRpc } from "../src/execution/adapters/pi-model";
import type { ExecutorLiveControl } from "../src/execution/types";
import { retainedFixtureBase } from "./helpers/scratch-fixture-base";
import { hasContent } from "./helpers/written-file";
import { RENAME_INTO_PLACE_SOURCE } from "./helpers/rename-into-place";

// Node's Windows child job ordinarily terminates non-detached children when
// their spawning Node exits. These fixtures deliberately need a surviving pipe
// holder: detach only on Windows, retain inherited stdio, and stop it via its
// test-owned control file. POSIX holders stay in the owned process group.
const inheritedPipeHolderOptions = "{detached:process.platform==='win32',stdio:['ignore','inherit','inherit','ipc']}";

interface OwnedDescendantFixture {
  root: string;
  workerPidPath: string;
  readyPath: string;
  stopPath: string;
  stoppedPath: string;
}

interface InheritedPipeFixture extends OwnedDescendantFixture {
  commandPath: string;
  parentScript: string;
}

async function recordedNativeSession(root: string, id: string): Promise<string> {
  const file = join(root, `${id}.jsonl`);
  await writeFile(file, JSON.stringify({ type: "session", version: 3, id, cwd: root }) + "\n");
  return file;
}

async function createInheritedPipeFixture(): Promise<InheritedPipeFixture> {
  const root = await mkdtemp(join(retainedFixtureBase(), "pi-child-teardown-"));
  const workerPath = join(root, "worker.cjs");
  const parentPath = join(root, "parent.cjs");
  const commandPath = join(root, "fixture-command.sh");
  const workerPidPath = join(root, "worker.pid");
  const readyPath = join(root, "worker.ready");
  const stopPath = join(root, "worker.stop");
  const stoppedPath = join(root, "worker.stopped");
  await writeFile(workerPath, [
    "const fs=require('node:fs');",
    "const [pidPath,readyPath,stopPath,stoppedPath]=process.argv.slice(2);",
    "fs.writeFileSync(pidPath,String(process.pid));",
    "fs.writeFileSync(readyPath,'ready');",
    "process.stdout.write('descendant-ready\\n');",
    "process.on('exit',()=>{try{fs.writeFileSync(stoppedPath,'stopped')}catch{}});",
    "process.on('SIGTERM',()=>{setTimeout(()=>{fs.writeFileSync(stoppedPath,'stopped');process.exit(0)},1500)});",
    "setInterval(()=>{if(fs.existsSync(stopPath)){fs.writeFileSync(stoppedPath,'stopped');process.exit(0)}},20);",
    "if(process.send)process.send('ready');",
  ].join("\n"));
  const parentScript = [
    "const {spawn}=require('node:child_process');",
    `const child=spawn(process.execPath,[${JSON.stringify(workerPath)},${JSON.stringify(workerPidPath)},${JSON.stringify(readyPath)},${JSON.stringify(stopPath)},${JSON.stringify(stoppedPath)}],${inheritedPipeHolderOptions});`,
    "child.on('message',message=>{if(message==='ready')process.exit(0)});",
    "child.once('error',error=>{console.error(error);process.exit(1)});",
  ].join("\n");
  await writeFile(parentPath, parentScript);
  await writeFile(commandPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(parentPath)}\n`);
  if (process.platform !== "win32") await chmod(commandPath, 0o755);
  return { root, workerPidPath, readyPath, stopPath, stoppedPath, commandPath, parentScript };
}

interface BackgroundWaitFixture extends InheritedPipeFixture {
  backgroundPidPath: string;
  backgroundStopPath: string;
  backgroundStoppedPath: string;
  rootStopPath: string;
  rootStoppedPath: string;
  finalTextRequestPath: string;
  abortRequestPath: string;
}

async function createBackgroundWaitFixture(mode: "root-exits" | "interruptible" | "abort-ignored" = "root-exits"): Promise<BackgroundWaitFixture> {
  const fixture = await createInheritedPipeFixture();
  const backgroundPidPath = join(fixture.root, "background.pid");
  const backgroundStopPath = join(fixture.root, "background.stop");
  const backgroundStoppedPath = join(fixture.root, "background.stopped");
  const rootStopPath = join(fixture.root, "root.stop");
  const rootStoppedPath = join(fixture.root, "root.stopped");
  const finalTextRequestPath = join(fixture.root, "final-text.requested");
  const abortRequestPath = join(fixture.root, "abort.requested");
  const backgroundScript = [
    "const fs=require('node:fs');const [stopPath,stoppedPath]=process.argv.slice(1);",
    "setInterval(()=>{if(fs.existsSync(stopPath)){fs.writeFileSync(stoppedPath,'stopped');process.exit(0)}},20);",
  ].join("\n");
  const initialSettlement = mode === "abort-ignored" ? "" : "ack(1);out({type:'agent_end'});out({type:'agent_settled'});";
  const stateHandler = mode === "interruptible"
    ? "else if(command.type==='get_state'){const isStreaming=prompted&&stateRequests++>0&&!abortRequested;out({type:'response',id:command.id,command:'get_state',success:true,data:{sessionId:settlementSession,sessionFile:path.join(process.cwd(),settlementSession+'.jsonl'),isStreaming,pendingMessageCount:0}});}"
    : mode === "root-exits"
      ? "else if(command.type==='get_state'){out({type:'response',id:command.id,command:'get_state',success:true,data:{sessionId:settlementSession,sessionFile:path.join(process.cwd(),settlementSession+'.jsonl'),isStreaming:false,pendingMessageCount:0}});if(prompted)setTimeout(()=>process.exit(0),100);}"
      : "else if(command.type==='get_state'){out({type:'response',id:command.id,command:'get_state',success:true,data:{sessionId:settlementSession,sessionFile:path.join(process.cwd(),settlementSession+'.jsonl'),isStreaming:false,pendingMessageCount:0}});}";
  const abortHandler = mode === "interruptible"
    ? "else if(command.type==='abort'){abortRequested=true;out({type:'response',id:command.id,command:'abort',success:true});out({type:'turn_start'});out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'interrupted background turn'}]}});out({type:'turn_end'});ack(2);out({type:'agent_end'});out({type:'agent_settled'});}"
    : mode === "abort-ignored"
      ? `else if(command.type==='abort'){abortRequested=true;fs.writeFileSync(${JSON.stringify(abortRequestPath)},'received');}`
      : "";
  const parentScript = [
    "const fs=require('node:fs');const path=require('node:path');const crypto=require('node:crypto');const {spawn}=require('node:child_process');",
    "const settlementSession=process.env.PI_REVIEW_GATE_SETTLEMENT_SESSION;const settlementChild=process.env.PI_REVIEW_GATE_SETTLEMENT_CHILD;const settlementSecret=process.env.PI_REVIEW_GATE_SETTLEMENT_SECRET;const settlementPath=process.env.PI_REVIEW_GATE_SETTLEMENT_PATH;",
    "for(const key of ['PI_REVIEW_GATE_SETTLEMENT_SESSION','PI_REVIEW_GATE_SETTLEMENT_CHILD','PI_REVIEW_GATE_SETTLEMENT_SECRET','PI_REVIEW_GATE_SETTLEMENT_PATH'])delete process.env[key];",
    `const rootStopPath=${JSON.stringify(rootStopPath)};const rootStoppedPath=${JSON.stringify(rootStoppedPath)};process.on('exit',()=>{try{fs.writeFileSync(rootStoppedPath,'stopped')}catch{}});setInterval(()=>{if(fs.existsSync(rootStopPath))process.exit(0)},20);`,
    `const holder=spawn(process.execPath,[${JSON.stringify(join(fixture.root, "worker.cjs"))},${JSON.stringify(fixture.workerPidPath)},${JSON.stringify(fixture.readyPath)},${JSON.stringify(fixture.stopPath)},${JSON.stringify(fixture.stoppedPath)}],${inheritedPipeHolderOptions});`,
    `const background=spawn(process.execPath,['-e',${JSON.stringify(backgroundScript)},${JSON.stringify(backgroundStopPath)},${JSON.stringify(backgroundStoppedPath)}],{detached:true,stdio:'ignore'});background.unref();fs.writeFileSync(${JSON.stringify(backgroundPidPath)},String(background.pid));`,
    "const out=(value)=>process.stdout.write(JSON.stringify(value)+'\\n');",
    "let holderReady=false;let input='';process.stdin.setEncoding('utf8');",
    "const ack=(settlement)=>{const pid=process.pid;const version=2;const oneShot=crypto.createHmac('sha256',settlementSecret).update('pi-review-gate-live-browser-settlement-key:v2:'+settlement).digest();const mac=crypto.createHmac('sha256',oneShot).update(JSON.stringify([version,settlementSession,settlementChild,settlement,pid])).digest('base64url');const receipt={version,sessionId:settlementSession,childId:settlementChild,settlement,pid,mac};fs.mkdirSync(path.dirname(settlementPath),{recursive:true,mode:0o700});const temporary=settlementPath+'.tmp.'+crypto.randomUUID();fs.writeFileSync(temporary,JSON.stringify(receipt)+'\\n',{mode:0o600});" + RENAME_INTO_PLACE_SOURCE + "(fs,temporary,settlementPath);};",
    "let stateRequests=0;let abortRequested=false;let prompted=false;",
    `const handle=(command)=>{if(command.type==='prompt'){prompted=true;out({type:'response',id:command.id,command:'prompt',success:true});out({type:'tool_execution_end',toolName:'ShellStart',result:{content:[{type:'text',text:'Started '+String.fromCharCode(34)+'owned background'+String.fromCharCode(34)+' as job1 (pid '+background.pid+').'}]},isError:false});out({type:'turn_start'});out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'authenticated background result'}]}});out({type:'turn_end'});${initialSettlement}}${stateHandler}${abortHandler}else if(command.type==='get_last_assistant_text'){fs.writeFileSync(${JSON.stringify(finalTextRequestPath)},'requested');}};`,
    "const consume=()=>{if(!holderReady)return;for(;;){const newline=input.indexOf('\\n');if(newline<0)break;const raw=input.slice(0,newline);input=input.slice(newline+1);if(raw.trim())handle(JSON.parse(raw));}};",
    // The worker is the sole publisher of its own PID and ready markers: it
    // writes its PID, then the ready marker, then signals over IPC. Rewriting
    // those same files from the parent after the child markers already exist
    // truncates them a second time, so a reader (waitForFixtureReady) can
    // observe an empty PID for a live, correctly published descendant. The
    // parent keeps the IPC 'ready' message as its protocol gate and stays the
    // sole publisher of the detached background group PID it spawns.
    "holder.on('message',message=>{if(message!=='ready')return;holderReady=true;consume();});",
    "process.stdin.on('data',chunk=>{input+=chunk;consume()});",
  ].join("\n");
  await writeFile(join(fixture.root, "rpc-background.cjs"), parentScript);
  await writeFile(fixture.commandPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(fixture.root, "rpc-background.cjs"))}\n`);
  return { ...fixture, backgroundPidPath, backgroundStopPath, backgroundStoppedPath, rootStopPath, rootStoppedPath, finalTextRequestPath, abortRequestPath, parentScript };
}

async function stopBackgroundWaitFixture(fixture: BackgroundWaitFixture, removeRoot = true): Promise<void> {
  await writeFile(fixture.backgroundStopPath, "stop").catch(() => undefined);
  let pid: number | undefined;
  if (existsSync(fixture.backgroundPidPath)) {
    const parsed = Number(await readFile(fixture.backgroundPidPath, "utf8"));
    if (Number.isSafeInteger(parsed) && parsed > 0) pid = parsed;
  }
  if (pid !== undefined) {
    await waitFor(
      () => existsSync(fixture.backgroundStoppedPath) || !pidIsAlive(pid!),
      "the test-owned ShellStart group to stop",
      5_000,
    );
  }
  await stopOwnedFixture(fixture, removeRoot);
}

async function within<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded its ${timeoutMs}ms test bound.`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function failTerminationAttemptsFor(pid: number): { attempts: string[]; restore: () => void } {
  const originalProcessKill = process.kill;
  const originalChildKill = ChildProcess.prototype.kill;
  const attempts: string[] = [];
  process.kill = ((targetPid: number, signal?: NodeJS.Signals | number) => {
    if (targetPid === -pid && (signal === "SIGTERM" || signal === "SIGKILL")) {
      attempts.push(`group:${signal}`);
      throw Object.assign(new Error("deterministic process-group signaling failure"), { code: "EPERM" });
    }
    return originalProcessKill.call(process, targetPid, signal);
  }) as typeof process.kill;
  ChildProcess.prototype.kill = function (signal?: NodeJS.Signals | number): boolean {
    if (this.pid === pid && (signal === "SIGTERM" || signal === "SIGKILL")) {
      attempts.push(`direct:${signal}`);
      return false;
    }
    return originalChildKill.call(this, signal);
  };
  return {
    attempts,
    restore: () => {
      process.kill = originalProcessKill;
      ChildProcess.prototype.kill = originalChildKill;
    },
  };
}

/**
 * Records every Windows `taskkill.exe /PID <pid> /T /F` the executor issues for
 * one root PID without changing any behavior. Unlike failTerminationAttemptsFor,
 * a force-kill here is legitimate product behavior while the owned root is still
 * alive, so the test needs the invocation as evidence rather than as a forced
 * failure: it is what distinguishes a descendant the executor destroyed from one
 * the product left live after its root exited on its own.
 */
function taskkillAttemptsFor(pid: number): { attempts: string[]; restore: () => void } {
  const childProcess = require("node:child_process") as typeof import("node:child_process");
  const originalSpawnSync = childProcess.spawnSync;
  const attempts: string[] = [];
  childProcess.spawnSync = ((...args: Parameters<typeof originalSpawnSync>) => {
    const argv = [String(args[0]), ...(args[1] ?? []).map(String)];
    if (/taskkill(\.exe)?$/i.test(argv[0]) && argv.includes(String(pid))) attempts.push(argv.join(" "));
    return originalSpawnSync.apply(childProcess, args);
  }) as typeof childProcess.spawnSync;
  return {
    attempts,
    restore: () => {
      childProcess.spawnSync = originalSpawnSync;
    },
  };
}

interface NativeWindowsPiFixture extends OwnedDescendantFixture {
  entryPath: string;
  /** The descendant script the entry spawns; a test may re-render it before the run. */
  workerPath: string;
  /**
   * Marker the fixture entry writes in its get_state handler immediately before
   * scheduling its own 50ms exit. Its presence proves the CMD root ended itself;
   * its absence means something else ended the root, so descendant liveness
   * proves nothing about the product. Compaction mode never writes it.
   */
  getstatePath: string;
  restorePath: () => void;
  backgroundPidPath?: string;
  backgroundStopPath?: string;
  backgroundStoppedPath?: string;
  /** #596 part 2 (`rpc-blocked-settlement`): the ownership record path the
   *  ShellStart details name. The fixture never creates it by itself, so the
   *  job's ownership evidence is missing exactly as the blocked case needs. */
  markerPath?: string;
  /** One line per prompt the fake RPC entry actually accepted. */
  promptsPath?: string;
  /** While this file exists, a prompt's turn emits `turn_start` and then
   *  stays open; removing it finishes the turn. While `<this>.state` exists,
   *  `get_state` is never answered. Neither is created by default. */
  turnHoldPath?: string;
  /** Written only if run() reaches its final-text request (completion). */
  finalTextRequestPath?: string;
}

type NativeWindowsPiMode = "rpc" | "rpc-background" | "compaction" | "rpc-blocked-settlement";

interface NativeWindowsPiSources {
  root: string;
  workerPath: string;
  entryPath: string;
  workerPidPath: string;
  readyPath: string;
  stopPath: string;
  stoppedPath: string;
  backgroundPath: string;
  backgroundPidPath: string;
  backgroundStopPath: string;
  backgroundStoppedPath: string;
  getstatePath: string;
  markerPath: string;
  promptsPath: string;
  turnHoldPath: string;
  finalTextRequestPath: string;
  workerScript: string;
  backgroundScript: string;
  entryScript: string;
}

/**
 * Renders the native Windows fixture sources. The spawned worker is the sole
 * publisher of its own PID and ready markers: it writes its PID, then the ready
 * marker, then announces readiness over IPC. A parent handler that rewrites
 * those same files after the child already published them truncates them a
 * second time, so waitForFixtureReady can read an empty PID for a live,
 * correctly published descendant. The parent keeps only the background group
 * PID it spawns, plus the IPC ready signal that bounds the compaction entry's
 * exit. Rendering is platform-independent so publication ownership stays
 * assertable on any host; only the platform-gated tests exercise native Windows
 * process behavior.
 */
function nativeWindowsPiFixtureSources(root: string, mode: NativeWindowsPiMode): NativeWindowsPiSources {
  const workerPath = join(root, "pipe-descendant.cjs");
  const entryPath = join(root, "pi-fixture.cjs");
  const workerPidPath = join(root, "worker.pid");
  const readyPath = join(root, "worker.ready");
  const stopPath = join(root, "worker.stop");
  const stoppedPath = join(root, "worker.stopped");
  const backgroundPath = join(root, "background.cjs");
  const backgroundPidPath = join(root, "background.pid");
  const backgroundStopPath = join(root, "background.stop");
  const backgroundStoppedPath = join(root, "background.stopped");
  const getstatePath = join(root, "entry.getstate");
  // #596 part 2 (`rpc-blocked-settlement`): the ownership record the ShellStart
  // details name, the accepted-prompt ledger, and the completion marker.
  const markerPath = join(root, "job-ownership.job");
  const promptsPath = join(root, "prompts.log");
  const turnHoldPath = join(root, "turn.hold");
  const finalTextRequestPath = join(root, "final-text.requested");
  const workerScript = [
    "const fs=require('node:fs');const [pidPath,readyPath,stopPath,stoppedPath]=process.argv.slice(2);",
    "fs.writeFileSync(pidPath,String(process.pid));fs.writeFileSync(readyPath,'ready');",
    "process.on('exit',()=>{try{fs.writeFileSync(stoppedPath,'stopped')}catch{}});",
    "setInterval(()=>{if(fs.existsSync(stopPath)){fs.writeFileSync(stoppedPath,'stopped');process.exit(0)}},20);",
    "if(process.send)process.send('ready');",
  ].join("\n");
  const backgroundScript = [
    "const fs=require('node:fs');const [stopPath,stoppedPath]=process.argv.slice(2);",
    "setInterval(()=>{if(fs.existsSync(stopPath)){fs.writeFileSync(stoppedPath,'stopped');process.exit(0)}},20);",
  ].join("\n");
  const commonRunner = [
    "const {spawn}=require('node:child_process');",
    `const holder=spawn(process.execPath,[${JSON.stringify(workerPath)},${JSON.stringify(workerPidPath)},${JSON.stringify(readyPath)},${JSON.stringify(stopPath)},${JSON.stringify(stoppedPath)}],${inheritedPipeHolderOptions});`,
  ];
  let entryLines: string[];
  if (mode === "rpc" || mode === "rpc-background") {
    const backgroundRunner = mode === "rpc-background"
      ? `const background=spawn(process.execPath,[${JSON.stringify(backgroundPath)},${JSON.stringify(backgroundStopPath)},${JSON.stringify(backgroundStoppedPath)}],{detached:true,stdio:'ignore'});background.unref();fs.writeFileSync(${JSON.stringify(backgroundPidPath)},String(background.pid));`
      : "";
    const backgroundResult = mode === "rpc-background"
      ? `out({type:'tool_execution_end',toolName:'ShellStart',result:{content:[{type:'text',text:${JSON.stringify('Started "native background" as job1 (pid ')}+background.pid+${JSON.stringify(').')}}]},isError:false});`
      : "";
    entryLines = [
      "const fs=require('node:fs');const crypto=require('node:crypto');const path=require('node:path');const {spawn}=require('node:child_process');",
      "const settlementSession=process.env.PI_REVIEW_GATE_SETTLEMENT_SESSION;const settlementChild=process.env.PI_REVIEW_GATE_SETTLEMENT_CHILD;const settlementSecret=process.env.PI_REVIEW_GATE_SETTLEMENT_SECRET;const settlementPath=process.env.PI_REVIEW_GATE_SETTLEMENT_PATH;",
      "for(const key of ['PI_REVIEW_GATE_SETTLEMENT_SESSION','PI_REVIEW_GATE_SETTLEMENT_CHILD','PI_REVIEW_GATE_SETTLEMENT_SECRET','PI_REVIEW_GATE_SETTLEMENT_PATH'])delete process.env[key];",
      `const holder=spawn(process.execPath,[${JSON.stringify(workerPath)},${JSON.stringify(workerPidPath)},${JSON.stringify(readyPath)},${JSON.stringify(stopPath)},${JSON.stringify(stoppedPath)}],${inheritedPipeHolderOptions});`,
      backgroundRunner,
      "const ack=()=>{const settlement=1;const pid=process.pid;const version=2;const oneShot=crypto.createHmac('sha256',settlementSecret).update('pi-review-gate-live-browser-settlement-key:v2:'+settlement).digest();const mac=crypto.createHmac('sha256',oneShot).update(JSON.stringify([version,settlementSession,settlementChild,settlement,pid])).digest('base64url');const receipt={version,sessionId:settlementSession,childId:settlementChild,settlement,pid,mac};fs.mkdirSync(path.dirname(settlementPath),{recursive:true,mode:0o700});const temporary=settlementPath+'.tmp.'+crypto.randomUUID();fs.writeFileSync(temporary,JSON.stringify(receipt)+'\\n',{mode:0o600});" + RENAME_INTO_PLACE_SOURCE + "(fs,temporary,settlementPath);};",
      "const out=(value)=>process.stdout.write(JSON.stringify(value)+'\\n');let input='';let prompted=false;process.stdin.setEncoding('utf8');",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const newline=input.indexOf('\\n');if(newline<0)break;const raw=input.slice(0,newline);input=input.slice(newline+1);if(!raw.trim())continue;const command=JSON.parse(raw);if(command.type==='prompt'){prompted=true;out({type:'response',id:command.id,command:'prompt',success:true});" + backgroundResult + "out({type:'turn_start'});out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'native Windows teardown fixture'}]}});out({type:'turn_end'});ack();out({type:'agent_end'});out({type:'agent_settled'});}else if(command.type==='get_state'){out({type:'response',id:command.id,command:'get_state',success:true,data:{sessionId:settlementSession,sessionFile:path.join(process.cwd(),settlementSession+'.jsonl'),isStreaming:false,pendingMessageCount:0}});if(prompted){fs.writeFileSync(" + JSON.stringify(getstatePath) + ",'1');setTimeout(()=>process.exit(0),50);}}}});",
    ];
  } else if (mode === "rpc-blocked-settlement") {
    // A settled, idle executor plus one ShellStart job whose shell root is
    // positively gone and whose ownership record does not exist: readiness
    // stays blocked forever (fail closed) even though the executor's own turn
    // settled and it is idle.
    // Every other RPC command is answered, so nothing but the blocked
    // settlement decides what the adapter does next.
    entryLines = [
      "const fs=require('node:fs');const crypto=require('node:crypto');const path=require('node:path');const {spawn}=require('node:child_process');",
      "const settlementSession=process.env.PI_REVIEW_GATE_SETTLEMENT_SESSION;const settlementChild=process.env.PI_REVIEW_GATE_SETTLEMENT_CHILD;const settlementSecret=process.env.PI_REVIEW_GATE_SETTLEMENT_SECRET;const settlementPath=process.env.PI_REVIEW_GATE_SETTLEMENT_PATH;",
      "for(const key of ['PI_REVIEW_GATE_SETTLEMENT_SESSION','PI_REVIEW_GATE_SETTLEMENT_CHILD','PI_REVIEW_GATE_SETTLEMENT_SECRET','PI_REVIEW_GATE_SETTLEMENT_PATH'])delete process.env[key];",
      "const out=(value)=>process.stdout.write(JSON.stringify(value)+'\\n');",
      "const ack=(settlement)=>{const pid=process.pid;const version=2;const oneShot=crypto.createHmac('sha256',settlementSecret).update('pi-review-gate-live-browser-settlement-key:v2:'+settlement).digest();const mac=crypto.createHmac('sha256',oneShot).update(JSON.stringify([version,settlementSession,settlementChild,settlement,pid])).digest('base64url');const receipt={version,sessionId:settlementSession,childId:settlementChild,settlement,pid,mac};fs.mkdirSync(path.dirname(settlementPath),{recursive:true,mode:0o700});const temporary=settlementPath+'.tmp.'+crypto.randomUUID();fs.writeFileSync(temporary,JSON.stringify(receipt)+'\\n',{mode:0o600});" + RENAME_INTO_PLACE_SOURCE + "(fs,temporary,settlementPath);};",
      `const markerPath=${JSON.stringify(markerPath)};const promptsPath=${JSON.stringify(promptsPath)};const turnHoldPath=${JSON.stringify(turnHoldPath)};const finalTextRequestPath=${JSON.stringify(finalTextRequestPath)};`,
      // The job's shell root is a disposable process this entry exits itself:
      // after 'close' its pid is gone the way a real exited shell root is, so
      // the ownership verdict is computed from the record alone.
      "let deadRootPid;const early=[];",
      "const rootStandIn=spawn(process.execPath,['-e','setInterval(()=>{},60000)'],{stdio:'ignore'});const standInPid=rootStandIn.pid;rootStandIn.once('close',()=>{deadRootPid=standInPid;for(const command of early.splice(0))handle(command);});rootStandIn.kill();",
      "let prompts=0;",
      "const handle=(command)=>{if(command.type==='prompt'){prompts+=1;fs.appendFileSync(promptsPath,String(prompts)+' '+(command.message||'')+'\\n');out({type:'response',id:command.id,command:'prompt',success:true});if(prompts===1){out({type:'tool_execution_end',toolName:'ShellStart',result:{content:[{type:'text',text:'Started '+String.fromCharCode(34)+'unverifiable ownership'+String.fromCharCode(34)+' as jobU (pid '+deadRootPid+').'}],details:{kind:'pi-review-bg-shell',event:'started',id:'jobU',label:'unverifiable ownership',pid:deadRootPid,processGroupId:deadRootPid,ownershipMarker:markerPath}},isError:false});}const turn=prompts;const finish=()=>{out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'blocked settlement fixture turn '+turn}]}});out({type:'turn_end'});ack(turn);out({type:'agent_end'});out({type:'agent_settled'});};out({type:'turn_start'});const settle=()=>{if(fs.existsSync(turnHoldPath))setTimeout(settle,20);else finish();};settle();}else if(command.type==='get_state'){out({type:'response',id:command.id,command:'get_state',success:true,data:{sessionId:settlementSession,sessionFile:path.join(process.cwd(),settlementSession+'.jsonl'),isStreaming:false,pendingMessageCount:0}});}else if(command.type==='get_last_assistant_text'){fs.writeFileSync(finalTextRequestPath,'requested');out({type:'response',id:command.id,command:'get_last_assistant_text',success:true,data:{text:'blocked settlement fixture final'}});}};",
      "let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>{input+=chunk;for(;;){const newline=input.indexOf('\\n');if(newline<0)break;const raw=input.slice(0,newline);input=input.slice(newline+1);if(!raw.trim())continue;const command=JSON.parse(raw);if(command.type==='get_state'&&fs.existsSync(turnHoldPath+'.state'))continue;if(command.type==='prompt'&&deadRootPid===undefined){early.push(command);continue;}handle(command);}});",
      // A normally completing run closes stdin at settlement; the entry must
      // leave so the adapter's normal shutdown observes a real exit.
      "process.stdin.on('end',()=>process.exit(0));",
    ];
  } else {
    entryLines = [
      ...commonRunner,
      "holder.once('message',message=>{if(message==='ready')setTimeout(()=>process.exit(0),100)});",
    ];
  }
  return {
    root,
    workerPath,
    entryPath,
    workerPidPath,
    readyPath,
    stopPath,
    stoppedPath,
    backgroundPath,
    backgroundPidPath,
    backgroundStopPath,
    backgroundStoppedPath,
    getstatePath,
    markerPath,
    promptsPath,
    turnHoldPath,
    finalTextRequestPath,
    workerScript,
    backgroundScript,
    entryScript: entryLines.join("\n"),
  };
}

async function createNativeWindowsPiFixture(mode: NativeWindowsPiMode): Promise<NativeWindowsPiFixture> {
  const root = await mkdtemp(join(retainedFixtureBase(), `pi-child-teardown-win-${mode}-`));
  const sources = nativeWindowsPiFixtureSources(root, mode);
  await writeFile(sources.workerPath, sources.workerScript);
  await writeFile(sources.backgroundPath, sources.backgroundScript);
  await writeFile(sources.entryPath, sources.entryScript);
  const {
    entryPath,
    getstatePath,
    workerPath,
    workerPidPath,
    readyPath,
    stopPath,
    stoppedPath,
    backgroundPidPath,
    backgroundStopPath,
    backgroundStoppedPath,
  } = sources;
  const bin = join(root, "pi-bin");
  await mkdir(bin);
  const shim = join(bin, "pi.cmd");
  await writeFile(shim, `@echo off\r\n"${process.execPath}" "${entryPath}" %*\r\n`, "utf8");

  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  assert.ok(systemRoot, "native Windows fixture requires SystemRoot");
  const system32 = join(systemRoot, "System32");
  const priorPath = Object.entries(process.env).filter(([key]) => key.toLowerCase() === "path");
  for (const [key] of priorPath) delete process.env[key];
  process.env.PATH = [bin, system32].join(delimiter);
  let restored = false;
  const restorePath = (): void => {
    if (restored) return;
    restored = true;
    for (const key of Object.keys(process.env)) if (key.toLowerCase() === "path") delete process.env[key];
    for (const [key, value] of priorPath) process.env[key] = value;
  };
  return {
    root,
    workerPidPath,
    readyPath,
    stopPath,
    stoppedPath,
    entryPath,
    getstatePath,
    workerPath,
    restorePath,
    ...(mode === "rpc-background" ? { backgroundPidPath, backgroundStopPath, backgroundStoppedPath } : {}),
    ...(mode === "rpc-blocked-settlement" ? {
      markerPath: sources.markerPath,
      promptsPath: sources.promptsPath,
      turnHoldPath: sources.turnHoldPath,
      finalTextRequestPath: sources.finalTextRequestPath,
    } : {}),
  };
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface PidLiveness {
  /**
   * `true` only when the OS proves the PID exists, `false` only when it proves
   * the PID is gone, and `undefined` when the errno proves neither.
   */
  alive: boolean | undefined;
  reason: string;
}

/**
 * Reason-bearing liveness for descendant assertions. `pidIsAlive`'s boolean
 * cannot distinguish "the OS reports this PID as gone" from "the OS refused to
 * say", and which one happened is exactly the evidence a teardown attribution
 * needs. EPERM still proves existence, ESRCH proves absence, and EACCES or any
 * other errno proves neither: callers must never accept an unverified PID, and
 * an unobservable PID is never reported as dead.
 */
function pidLiveness(pid: number): PidLiveness {
  try {
    process.kill(pid, 0);
    return { alive: true, reason: `signal 0 on PID ${pid} succeeded` };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") {
      return { alive: true, reason: `EPERM on PID ${pid}: signaling was denied, which still proves the process exists` };
    }
    if (code === "ESRCH") return { alive: false, reason: `ESRCH on PID ${pid}: the process does not exist` };
    if (code === "EACCES") {
      return { alive: undefined, reason: `EACCES on PID ${pid}: liveness is unobservable, which is not proof of death` };
    }
    return { alive: undefined, reason: `${code ?? "an uncoded error"} on PID ${pid}: liveness is unobservable (${String(error)})` };
  }
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForFile(path: string, label: string, timeoutMs = 8_000): Promise<void> {
  await waitFor(() => hasContent(path), label, timeoutMs);
}

async function stopOwnedFixture(fixture: OwnedDescendantFixture, removeRoot = true): Promise<void> {
  await writeFile(fixture.stopPath, "stop").catch(() => undefined);
  let pid: number | undefined;
  if (existsSync(fixture.workerPidPath)) {
    const parsed = Number(await readFile(fixture.workerPidPath, "utf8"));
    if (Number.isSafeInteger(parsed) && parsed > 0) pid = parsed;
  }
  // The stopped marker is written before process.exit(), while Windows may
  // still hold the fixture cwd open. Require actual exit for a recorded PID.
  await waitFor(
    () => pid === undefined || !pidIsAlive(pid),
    "the test-owned descendant to exit",
    5_000,
  );
  if (removeRoot) await removeOwnedFixtureRoot(fixture.root);
}

// Windows reports a process dead (its exit code is no longer STILL_ACTIVE)
// before every handle it held, including an inherited fixture-root cwd, is
// necessarily released, and a directory in use maps to EBUSY (with ENOTEMPTY or
// EPERM for the same transient removal race). Only those codes, only on
// Windows, and only for a finite budget are retried; any other error, any POSIX
// error, or an exhausted budget rethrows the unwrapped fs error.
const WINDOWS_TRANSIENT_ROOT_REMOVAL_CODES: ReadonlySet<string> = new Set(["EBUSY", "ENOTEMPTY", "EPERM"]);
const WINDOWS_ROOT_REMOVAL_BUDGET_MS = 5_000;
const WINDOWS_ROOT_REMOVAL_INTERVAL_MS = 50;

interface OwnedRootRemovalOptions {
  platform?: NodeJS.Platform;
  remove?: (root: string) => Promise<void>;
  budgetMs?: number;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Removes a test-owned fixture root after its owned processes have already
 * been confirmed exited. This never waits for or signals processes itself.
 */
async function removeOwnedFixtureRoot(root: string, options: OwnedRootRemovalOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform;
  const remove = options.remove ?? ((path: string) => rm(path, { recursive: true, force: true }));
  const budgetMs = options.budgetMs ?? WINDOWS_ROOT_REMOVAL_BUDGET_MS;
  const intervalMs = options.intervalMs ?? WINDOWS_ROOT_REMOVAL_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + budgetMs;
  for (;;) {
    try {
      await remove(root);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const transient = platform === "win32" && typeof code === "string" && WINDOWS_TRANSIENT_ROOT_REMOVAL_CODES.has(code);
      if (!transient || now() >= deadline) throw error;
      await sleep(intervalMs);
    }
  }
}

async function waitForFixtureReady(fixture: OwnedDescendantFixture, readyTimeoutMs?: number): Promise<number> {
  await waitForFile(fixture.readyPath, "descendant startup", readyTimeoutMs);
  const pid = Number(await readFile(fixture.workerPidPath, "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.equal(pidIsAlive(pid), true, "the inherited-stdio descendant must still be alive");
  return pid;
}

async function waitForRootExit(pid: number): Promise<void> {
  await waitFor(() => !pidIsAlive(pid), `owned process root ${pid} to exit`);
}

/** Node reports a process's exit a little after the system ends it. */
async function waitForReportedExit(proc: { readonly exitCode: number | null }): Promise<void> {
  await waitFor(() => proc.exitCode !== null, "Node to report the owned root's exit");
}

interface TeardownAttributionRunResult {
  failure?: { message?: string };
}

interface TeardownAttributionOptions {
  fixture: OwnedDescendantFixture;
  running: Promise<TeardownAttributionRunResult>;
  processResultPath: string;
  /** Recorded root taskkill attempts, or undefined while no spy is installed. */
  attempts: () => readonly string[] | undefined;
}

interface TeardownAttribution {
  evidence: (observed?: {
    liveness?: PidLiveness;
    selfExitMarker?: boolean;
    workerStopped?: boolean;
  }) => Promise<string>;
  recordSettled: (result: TeardownAttributionRunResult) => void;
  settle: () => Promise<void>;
  requireReadyWorker: (readyTimeoutMs?: number) => Promise<number>;
}

/**
 * Shared descendant-death attribution for the native Windows teardown tests.
 *
 * A descendant that vanished is only explainable by what the OS reports about
 * its PID, whether that worker's exit handler wrote its `worker.stopped`
 * marker, whether the executor force-killed the owned root, and what the
 * executor finally reported. This collects exactly that, read-only, and it
 * changes no outcome: each observation is reported separately as itself, none
 * is used to infer how the worker ended, and no failure reports a placeholder
 * while the executor run is still settling.
 */
function teardownAttribution(options: TeardownAttributionOptions): TeardownAttribution {
  const { fixture, running, processResultPath, attempts } = options;
  let executorFailure = "not yet observed (the executor run had not finished)";
  let executorSettled = false;

  const recordSettled = (result: TeardownAttributionRunResult): void => {
    executorSettled = true;
    executorFailure = result.failure?.message ?? "none reported";
  };

  // A failing assertion must not print a placeholder while the executor is still
  // settling: give the run a bounded chance to finish first, or say why its final
  // text and artifact stayed unavailable. The bound is the same 12s the executor
  // cleanup tests allow, because a root with surviving inherited pipes can take
  // longer than a short diagnostic window to finish its terminal cleanup. This
  // never replaces the caller's own bounded await of the run.
  const settle = async (): Promise<void> => {
    if (executorSettled) return;
    try {
      const outcome = await within(
        running.then(
          (value) => ({ rejected: false as const, value }),
          (reason: unknown) => ({ rejected: true as const, reason }),
        ),
        12_000,
        "the executor run to settle before failure evidence",
      );
      if (outcome.rejected) executorFailure = `the executor run rejected (${String(outcome.reason)})`;
      else recordSettled(outcome.value);
    } catch (error) {
      executorFailure = `unavailable: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  // The marker, the PID liveness and the root taskkill attempts are three
  // separate observations, each reported as itself. None is inferred from
  // another: a present marker says only that the worker's exit handler ran
  // (stop file, normal exit, or an uncaught exception all write it), and an
  // absent marker says only that no exit handler was observed — it never names
  // how the worker ended, even when liveness shows the PID is gone.
  const workerStoppedEvidence = (stopped = existsSync(fixture.stoppedPath)): string =>
    stopped
      ? "worker.stopped present (the worker's exit handler ran)"
      : "worker.stopped absent (no exit handler was observed)";

  // Liveness of the PID the worker published itself, whenever that marker
  // parses. It is reported as an observation only and never substitutes for a
  // verified PID in an assertion.
  const observedWorkerLiveness = async (): Promise<PidLiveness | undefined> => {
    if (!existsSync(fixture.workerPidPath)) return undefined;
    try {
      const parsed = Number(await readFile(fixture.workerPidPath, "utf8"));
      return Number.isSafeInteger(parsed) && parsed > 0 ? pidLiveness(parsed) : undefined;
    } catch {
      return undefined;
    }
  };

  const evidence = async (observed: {
    liveness?: PidLiveness;
    selfExitMarker?: boolean;
    workerStopped?: boolean;
  } = {}): Promise<string> => {
    const parts: string[] = [];
    if (observed.selfExitMarker !== undefined) {
      parts.push(observed.selfExitMarker
        ? "entry.getstate present (the CMD root scheduled its own exit)"
        : "entry.getstate absent (the CMD root never scheduled its own exit)");
    }
    parts.push(`worker liveness: ${observed.liveness === undefined ? "not observed" : observed.liveness.reason}`);
    parts.push(workerStoppedEvidence(observed.workerStopped));
    // Always the live spy log: a kill issued while the executor settled must
    // appear, so no earlier snapshot is ever reported.
    const recorded = attempts();
    parts.push(`root taskkill attempts: ${recorded === undefined ? "not recorded" : JSON.stringify(recorded)}`);
    try {
      const artifact = (await readFile(processResultPath, "utf8")).trim();
      parts.push(`process-result.json${executorSettled ? "" : " (not confirmed final)"}: ${artifact}`);
    } catch (error) {
      parts.push(`process-result.json unavailable (${(error as NodeJS.ErrnoException).code ?? String(error)})`);
    }
    parts.push(`executor failure: ${executorFailure}`);
    return parts.join("; ");
  };

  const requireReadyWorker = async (readyTimeoutMs?: number): Promise<number> => {
    let workerPid: number;
    try {
      workerPid = await waitForFixtureReady(fixture, readyTimeoutMs);
    } catch (error) {
      // A readiness failure is the same attribution question: the executor can
      // force-kill the owned tree before the worker ever publishes its markers.
      // The worker observations are captured before settling, the executor is
      // settled before anything is formatted, and the spy log is read live.
      const liveness = await observedWorkerLiveness();
      const workerStopped = existsSync(fixture.stoppedPath);
      await settle();
      throw new Error(
        `the native Windows fixture never published a live worker (${error instanceof Error ? error.message : String(error)}); `
        + await evidence({ liveness, workerStopped }),
        { cause: error },
      );
    }
    return workerPid;
  };

  return { evidence, recordSettled, settle, requireReadyWorker };
}

function spawnFixtureRoot(fixture: InheritedPipeFixture) {
  return spawn(process.execPath, ["-e", fixture.parentScript], {
    cwd: fixture.root,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

test("owned fixture cleanup waits for actual exit after a pre-exit stopped marker", async () => {
  const fixture = await createInheritedPipeFixture();
  // This test owns the fixture and deliberately keeps its process alive after
  // publishing the marker, making premature cleanup deterministic.
  await writeFile(join(fixture.root, "worker.cjs"), [
    "const fs=require('node:fs');",
    "const [pidPath,readyPath,stopPath,stoppedPath]=process.argv.slice(2);",
    "fs.writeFileSync(pidPath,String(process.pid));fs.writeFileSync(readyPath,'ready');",
    "const poll=setInterval(()=>{if(fs.existsSync(stopPath)){clearInterval(poll);fs.writeFileSync(stoppedPath,'stopped');setTimeout(()=>process.exit(0),250)}},20);",
    "if(process.send)process.send('ready');",
  ].join("\n"));
  const child = spawnFixtureRoot(fixture);
  const closed = new Promise<void>((resolve, reject) => {
    child.once("close", () => resolve());
    child.once("error", reject);
  });
  try {
    const pid = await waitForFixtureReady(fixture);
    await stopOwnedFixture(fixture, false);
    assert.equal(existsSync(fixture.stoppedPath), true);
    assert.equal(pidIsAlive(pid), false, "a stopped marker alone must not allow cleanup while the owned process is live");
  } finally {
    await stopOwnedFixture(fixture, false);
    await within(closed, 5_000, "test-owned fixture stdio to close");
    await removeOwnedFixtureRoot(fixture.root);
  }
});

/** Targets of every `writeFileSync` call whose first argument is a literal path. */
function literalWriteFileTargets(script: string): string[] {
  const targets: string[] = [];
  for (const match of script.matchAll(/writeFileSync\(\s*("(?:[^"\\\n]|\\.)*")/g)) {
    targets.push(JSON.parse(match[1]) as string);
  }
  return targets;
}

// Publication contract for the owned fixtures: the worker process publishes its
// own PID and ready marker (PID first), the parent never writes those two files,
// and the parent still gates the RPC protocol on the worker's IPC 'ready'
// message. A second parent writer of the same paths is a duplicate publication:
// its truncate window can expose an empty PID file to waitForFixtureReady while
// the descendant is alive, which surfaces as an invalid-PID assertion failure
// rather than a real teardown defect.
test("owned fixture workers are the sole publishers of their PID and ready markers", async () => {
  const fixture = await createBackgroundWaitFixture();
  try {
    const workerScript = await readFile(join(fixture.root, "worker.cjs"), "utf8");
    const parentScript = await readFile(join(fixture.root, "rpc-background.cjs"), "utf8");

    const childPidWrite = workerScript.indexOf("fs.writeFileSync(pidPath,String(process.pid))");
    const childReadyWrite = workerScript.indexOf("fs.writeFileSync(readyPath,'ready')");
    assert.ok(childPidWrite >= 0, "the worker publishes its own PID");
    assert.ok(childReadyWrite >= 0, "the worker publishes its own ready marker");
    assert.ok(childPidWrite < childReadyWrite, "the worker publishes its PID before its ready marker");
    assert.ok(
      workerScript.includes("if(process.send)process.send('ready');"),
      "the worker still announces readiness over IPC after publishing both markers",
    );

    const holderHandler = parentScript.split("\n").find((line) => line.includes("holder.on('message'"));
    assert.ok(holderHandler, "the parent waits for the worker's IPC ready message");
    assert.ok(holderHandler.includes("holderReady=true"), "the IPC ready message still opens the protocol gate");
    assert.ok(holderHandler.includes("consume()"), "the IPC ready message still releases buffered requests");
    assert.ok(
      !holderHandler.includes("writeFileSync"),
      "the parent ready handler must not publish the worker's PID or ready marker",
    );

    const parentWrites = literalWriteFileTargets(parentScript);
    assert.ok(
      !parentWrites.includes(fixture.workerPidPath),
      "the parent must never write the worker PID marker owned by the worker",
    );
    assert.ok(
      !parentWrites.includes(fixture.readyPath),
      "the parent must never write the ready marker owned by the worker",
    );
    assert.ok(
      parentWrites.includes(fixture.backgroundPidPath),
      "the parent still publishes the background group PID for the detached child it spawns",
    );
  } finally {
    await removeOwnedFixtureRoot(fixture.root);
  }
});

// The generated native Windows entry scripts follow the same publication
// contract as the POSIX fixtures above. Inspecting rendered sources runs on any
// host, but it is evidence about generated scripts only: it does not demonstrate
// native Windows process timing, which the platform-gated native tests cover on
// Windows CI.
test("generated native Windows fixture scripts keep the worker the sole PID and ready publisher", () => {
  for (const mode of ["rpc", "rpc-background", "compaction"] as const) {
    const sources = nativeWindowsPiFixtureSources(join(tmpdir(), `pi-child-teardown-win-${mode}-source-inspection`), mode);

    const childPidWrite = sources.workerScript.indexOf("fs.writeFileSync(pidPath,String(process.pid))");
    const childReadyWrite = sources.workerScript.indexOf("fs.writeFileSync(readyPath,'ready')");
    const childIpcReady = sources.workerScript.indexOf("if(process.send)process.send('ready');");
    assert.ok(childPidWrite >= 0, `${mode}: the worker publishes its own PID`);
    assert.ok(childReadyWrite >= 0, `${mode}: the worker publishes its own ready marker`);
    assert.ok(childIpcReady >= 0, `${mode}: the worker still announces readiness over IPC`);
    assert.ok(childPidWrite < childReadyWrite, `${mode}: the worker publishes its PID before its ready marker`);
    assert.ok(childReadyWrite < childIpcReady, `${mode}: the worker publishes its ready marker before its IPC announcement`);

    const parentWrites = literalWriteFileTargets(sources.entryScript);
    assert.equal(
      parentWrites.filter((target) => target === sources.workerPidPath).length,
      0,
      `${mode}: the parent must never write the worker PID marker owned by the worker`,
    );
    assert.equal(
      parentWrites.filter((target) => target === sources.readyPath).length,
      0,
      `${mode}: the parent must never write the ready marker owned by the worker`,
    );
    for (const handler of sources.entryScript.split("\n").filter((line) => /holder\.(on|once)\('message'/.test(line))) {
      assert.ok(!handler.includes("writeFileSync"), `${mode}: the parent IPC ready handler must not publish worker markers`);
    }

    assert.equal(
      parentWrites.filter((target) => target === sources.backgroundPidPath).length,
      mode === "rpc-background" ? 1 : 0,
      mode === "rpc-background"
        ? `${mode}: the parent still publishes the background group PID for the detached child it spawns`
        : `${mode}: this mode spawns no detached background group`,
    );

    if (mode === "compaction") {
      assert.ok(
        sources.entryScript.includes("holder.once('message',message=>{if(message==='ready')setTimeout(()=>process.exit(0),100)});"),
        `${mode}: the IPC ready message still bounds the parent's exit after 100ms`,
      );
    } else {
      assert.ok(
        sources.entryScript.includes("setTimeout(()=>process.exit(0),50)"),
        `${mode}: the get_state response still bounds the parent's exit after 50ms`,
      );
      // That self-exit is the premise of the native descendant-liveness
      // assertions, so the evidence marker stays pinned to the same literal:
      // written inside the prompted guard, immediately before the exit is
      // scheduled, and never as a second writer of a worker-owned marker.
      assert.ok(
        sources.entryScript.includes(
          `if(prompted){fs.writeFileSync(${JSON.stringify(sources.getstatePath)},'1');setTimeout(()=>process.exit(0),50);}`,
        ),
        `${mode}: the get_state handler records its self-exit marker immediately before scheduling its own 50ms exit`,
      );
      assert.ok(
        !/holder\.(on|once)\('message'/.test(sources.entryScript),
        `${mode}: the parent keeps no redundant IPC-ready publication handler`,
      );
    }
  }
});

function errnoError(code: string, label = code): NodeJS.ErrnoException {
  return Object.assign(new Error(`${label}: synthetic owned-root removal failure`), { code });
}

function virtualRemovalClock(): { now: () => number; sleep: (ms: number) => Promise<void>; sleeps: number[] } {
  let current = 0;
  const sleeps: number[] = [];
  return {
    now: () => current,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      current += ms;
    },
    sleeps,
  };
}

test("owned-root removal retries only a transient Windows directory lock and then succeeds", async () => {
  for (const code of WINDOWS_TRANSIENT_ROOT_REMOVAL_CODES) {
    const clock = virtualRemovalClock();
    const attempts: string[] = [];
    await removeOwnedFixtureRoot("owned-root", {
      platform: "win32",
      now: clock.now,
      sleep: clock.sleep,
      remove: async (root) => {
        attempts.push(root);
        if (attempts.length <= 2) throw errnoError(code);
      },
    });
    assert.deepEqual(attempts, ["owned-root", "owned-root", "owned-root"], `${code} is retried until removal succeeds`);
    assert.deepEqual(clock.sleeps, [WINDOWS_ROOT_REMOVAL_INTERVAL_MS, WINDOWS_ROOT_REMOVAL_INTERVAL_MS]);
  }
});

test("owned-root removal fails visibly with the original code after a persistent Windows lock exhausts its budget", async () => {
  const clock = virtualRemovalClock();
  const thrown: NodeJS.ErrnoException[] = [];
  await assert.rejects(
    removeOwnedFixtureRoot("owned-root", {
      platform: "win32",
      now: clock.now,
      sleep: clock.sleep,
      remove: async () => {
        const error = errnoError("EBUSY", `attempt ${thrown.length + 1}`);
        thrown.push(error);
        throw error;
      },
    }),
    (error: unknown) => {
      assert.equal(error, thrown.at(-1), "the unwrapped fs error is rethrown");
      assert.equal((error as NodeJS.ErrnoException).code, "EBUSY");
      return true;
    },
  );
  const expectedAttempts = WINDOWS_ROOT_REMOVAL_BUDGET_MS / WINDOWS_ROOT_REMOVAL_INTERVAL_MS + 1;
  assert.equal(thrown.length, expectedAttempts, "a persistent lock consumes a finite retry budget");
  assert.equal(clock.sleeps.reduce((total, ms) => total + ms, 0), WINDOWS_ROOT_REMOVAL_BUDGET_MS);
});

test("owned-root removal rethrows nonretryable Windows errors immediately", async () => {
  for (const failure of [errnoError("EACCES"), errnoError("EIO"), new Error("uncoded removal failure")]) {
    const clock = virtualRemovalClock();
    let attempts = 0;
    await assert.rejects(
      removeOwnedFixtureRoot("owned-root", {
        platform: "win32",
        now: clock.now,
        sleep: clock.sleep,
        remove: async () => {
          attempts += 1;
          throw failure;
        },
      }),
      (error: unknown) => error === failure,
    );
    assert.equal(attempts, 1, `${failure.message} must not be retried`);
    assert.deepEqual(clock.sleeps, []);
  }
});

test("owned-root removal rethrows POSIX errors immediately, including lock-like codes", async () => {
  for (const platform of ["linux", "darwin"] as const) {
    for (const code of [...WINDOWS_TRANSIENT_ROOT_REMOVAL_CODES, "EACCES"]) {
      const clock = virtualRemovalClock();
      const failure = errnoError(code);
      let attempts = 0;
      await assert.rejects(
        removeOwnedFixtureRoot("owned-root", {
          platform,
          now: clock.now,
          sleep: clock.sleep,
          remove: async () => {
            attempts += 1;
            throw failure;
          },
        }),
        (error: unknown) => error === failure,
      );
      assert.equal(attempts, 1, `${platform} ${code} must not be retried`);
      assert.deepEqual(clock.sleeps, []);
    }
  }
});

test("owned-root removal deletes a real owned root and tolerates an already-removed root", async () => {
  const root = await mkdtemp(join(retainedFixtureBase(), "pi-child-teardown-remove-"));
  await mkdir(join(root, "nested"));
  await writeFile(join(root, "nested", "owned.txt"), "owned");
  await removeOwnedFixtureRoot(root);
  assert.equal(existsSync(root), false);
  await removeOwnedFixtureRoot(root);
});

test("native Windows owned-root removal rejects while an owned child holds its cwd and succeeds after actual exit", {
  skip: process.platform !== "win32",
}, async () => {
  const root = await mkdtemp(join(retainedFixtureBase(), "pi-child-teardown-win-lock-"));
  await writeFile(join(root, "owned.txt"), "owned");
  // Control is over IPC, not files: recursive removal may delete every entry
  // inside the root while the root directory itself stays locked as a cwd.
  const child = spawn(process.execPath, [
    "-e",
    "process.on('message',message=>{if(message==='stop')process.exit(0)});setInterval(()=>{},1000);process.send('ready');",
  ], { cwd: root, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const closed = new Promise<void>((resolve, reject) => {
    child.once("close", () => resolve());
    child.once("error", reject);
  });
  void closed.catch(() => undefined);
  const ready = new Promise<void>((resolve) => {
    child.on("message", (message) => { if (message === "ready") resolve(); });
  });
  let primaryFailure: unknown;
  try {
    await within(ready, 8_000, "owned cwd-holding child startup");
    const pid = child.pid;
    assert.ok(pid, "the exact owned child PID is captured");
    assert.equal(pidIsAlive(pid), true);

    let lockedAttempts = 0;
    await assert.rejects(
      removeOwnedFixtureRoot(root, {
        budgetMs: 500,
        remove: async (path) => {
          lockedAttempts += 1;
          await rm(path, { recursive: true, force: true });
        },
      }),
      (error: unknown) => {
        const code = (error as NodeJS.ErrnoException).code;
        assert.ok(code && WINDOWS_TRANSIENT_ROOT_REMOVAL_CODES.has(code), `a live cwd holder must surface a directory lock code, got ${String(code)}`);
        return true;
      },
    );
    assert.ok(lockedAttempts > 1, "a live lock is retried only within the bounded budget");
    assert.equal(existsSync(root), true, "the root remains while its owned child holds it");
    assert.equal(pidIsAlive(pid), true, "bounded removal neither waits for nor terminates the owned child");

    child.send("stop");
    assert.deepEqual(await within(exited, 5_000, "owned cwd-holding child exit"), { code: 0, signal: null });
    await within(closed, 5_000, "owned cwd-holding child close");
    await waitFor(() => !pidIsAlive(pid), "the owned cwd-holding child to exit", 5_000);
    await removeOwnedFixtureRoot(root);
    assert.equal(existsSync(root), false, "removal succeeds after the owned child actually exits");
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    // The root is deleted only after this exact owned child's exit, close, and
    // actual PID exit are all confirmed within bounds. Any shutdown failure
    // skips deletion and is surfaced, never suppressed or allowed to mask an
    // earlier assertion failure.
    const cleanupFailures: unknown[] = [];
    let shutdownConfirmed = false;
    try {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          if (child.connected) child.send("stop");
          await within(exited, 5_000, "owned cwd-holding child cooperative cleanup exit");
        } catch (cooperativeFailure) {
          cleanupFailures.push(cooperativeFailure);
          child.kill();
          await within(exited, 5_000, "owned cwd-holding child exit after fallback kill");
        }
      } else {
        await within(exited, 5_000, "owned cwd-holding child cleanup exit");
      }
      await within(closed, 5_000, "owned cwd-holding child cleanup close");
      const ownedPid = child.pid;
      if (ownedPid !== undefined) await waitFor(() => !pidIsAlive(ownedPid), "the owned cwd-holding child PID to exit", 5_000);
      shutdownConfirmed = true;
    } catch (shutdownFailure) {
      cleanupFailures.push(shutdownFailure);
    }
    if (shutdownConfirmed) {
      try {
        await removeOwnedFixtureRoot(root);
      } catch (removalFailure) {
        cleanupFailures.push(removalFailure);
      }
    }
    if (cleanupFailures.length > 0) {
      if (primaryFailure === undefined && cleanupFailures.length === 1) throw cleanupFailures[0];
      const failures = primaryFailure === undefined ? cleanupFailures : [primaryFailure, ...cleanupFailures];
      throw new AggregateError(failures, "owned cwd-lock regression cleanup failed");
    }
  }
});

test("reviewer teardown bounds inherited pipes after the direct root exits", async () => {
  const fixture = await createInheritedPipeFixture();
  const controller = new AbortController();
  let rootPid: number | undefined;
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let completed = false;
  const startedAt = Date.now();
  const running = runPromptProcess({
    command: process.execPath,
    args: ["-e", fixture.parentScript],
    cwd: fixture.root,
    prompt: "",
    timeoutMs: 20_000,
    terminationEscalationMs: 2_000,
    signal: controller.signal,
    onProcessStart: ({ pid }) => { rootPid = pid; },
    onProcessExit: ({ code, signal }) => { exit = { code, signal }; },
  }).finally(() => { completed = true; });
  void running.catch(() => undefined);

  try {
    const workerPid = await waitForFixtureReady(fixture);
    assert.ok(rootPid);
    await waitForRootExit(rootPid);
    assert.equal(pidIsAlive(workerPid), true, "the descendant must retain the root's inherited stdio after root exit");
    assert.equal(completed, false, "ordinary close must still be pending while the descendant owns the pipes");
    controller.abort();
    const output = await running;

    assert.ok(Date.now() - startedAt < 10_000, "abort teardown must have a finite bound");
    assert.equal(output.aborted, true);
    assert.equal(output.timedOut, false);
    assert.equal(output.code, 0, "the result retains the actual root exit status");
    assert.deepEqual(exit, { code: 0, signal: null });
    if (process.platform === "win32") {
      assert.match(output.terminationError ?? "", /owned process root exited before taskkill \/T/);
      assert.match(output.terminationError ?? "", /cleanup uncertain/);
    }
  } finally {
    controller.abort();
    try {
      await stopOwnedFixture(fixture);
    } finally {
      await running.catch(() => undefined);
    }
  }
});

test("PiRpc teardown bounds close after a dead root without inventing descendant cleanup", async () => {
  const fixture = await createInheritedPipeFixture();
  const proc = spawnFixtureRoot(fixture);
  const rpc = new PiRpc(proc, new BackgroundProcessReadiness(), () => undefined);
  let ordinaryCloseObserved = false;
  void rpc.closed().then(() => { ordinaryCloseObserved = true; });
  const startedAt = Date.now();

  try {
    const workerPid = await waitForFixtureReady(fixture);
    assert.ok(proc.pid);
    await waitForRootExit(proc.pid);
    await waitForReportedExit(proc);
    assert.equal(pidIsAlive(workerPid), true);
    assert.equal(ordinaryCloseObserved, false, "the direct root exit must not be confused with inherited-pipe close");
    rpc.terminate();
    const close = await rpc.waitForCloseBounded(2_000 + PROCESS_TREE_CLEANUP_GRACE_MS);

    assert.ok(Date.now() - startedAt < 10_000, "RPC teardown must have a finite bound");
    assert.equal(close.exitObserved, true);
    assert.equal(close.code, 0);
    if (process.platform === "win32") {
      assert.equal(close.closeObserved, false, "closing local pipe handles must not be reported as observed child close");
      assert.match(rpc.terminationError ?? "", /owned process root exited before taskkill \/T/);
    } else {
      assert.equal(close.closeObserved, true, "the owned POSIX process group remains signalable after leader exit");
      assert.equal(existsSync(fixture.stoppedPath), true, "the owned descendant exits itself after terminal group signaling");
    }
  } finally {
    rpc.terminate();
    await stopOwnedFixture(fixture);
  }
});

test("concurrent PiRpc close waiters preserve uncertainty after local stdio destruction", async () => {
  const fixture = await createInheritedPipeFixture();
  const proc = spawnFixtureRoot(fixture);
  const rpc = new PiRpc(proc, new BackgroundProcessReadiness(), () => undefined);
  let ordinaryCloseObserved = false;
  void rpc.closed().then(() => { ordinaryCloseObserved = true; });

  try {
    const workerPid = await waitForFixtureReady(fixture);
    assert.ok(proc.pid);
    await waitForRootExit(proc.pid);
    await waitForReportedExit(proc);
    const firstWaiter = rpc.waitForCloseBounded(25);
    const secondWaiter = rpc.waitForCloseBounded(2_000);
    const first = await firstWaiter;

    assert.equal(first.closeObserved, false);
    assert.equal(first.exitObserved, true);
    assert.equal(first.code, 0);
    await waitFor(() => ordinaryCloseObserved, "locally induced ChildProcess close after root exit", 1_000);
    const second = await secondWaiter;
    assert.equal(second.closeObserved, false, "another waiter must not treat local pipe destruction as confirmed cleanup");
    assert.equal(second.exitObserved, true);
    assert.equal(second.code, 0);
    assert.equal(pidIsAlive(workerPid), true, "local stdio destruction must not be mistaken for descendant termination");
  } finally {
    await stopOwnedFixture(fixture);
  }
});

test("PiRpc does not signal a stale group after ordinary close", {
  skip: process.platform === "win32",
}, async () => {
  const proc = spawn(process.execPath, ["-e", "process.exit(0)"], {
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rpc = new PiRpc(proc, new BackgroundProcessReadiness(), () => undefined);
  await within(rpc.closed(), 5_000, "ordinary RPC close");
  assert.ok(proc.pid);
  const originalKill = process.kill;
  const signals: Array<NodeJS.Signals | number | undefined> = [];
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    if (pid === -proc.pid!) {
      signals.push(signal);
      return true;
    }
    return originalKill.call(process, pid, signal);
  }) as typeof process.kill;
  try {
    rpc.terminate();
    await new Promise((resolve) => setTimeout(resolve, 2_200));
    assert.deepEqual(signals, [], "neither initial nor delayed signaling may target the closed lifecycle");
  } finally {
    process.kill = originalKill;
  }
});

test("Pi RPC executor returns an explicit failure for a dead root with inherited pipes", {
  // PiExecutorAdapter intentionally appends Pi CLI flags after its configured
  // command's exact argv; node.exe rejects those flags before a -e fixture.
  skip: process.platform === "win32",
}, async () => {
  const fixture = await createInheritedPipeFixture();
  const artifactDir = join(fixture.root, "artifacts");
  await mkdir(artifactDir);
  let rootPid: number | undefined;
  let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const adapter = new PiExecutorAdapter({
    model: "provider/model",
    command: fixture.commandPath,
    timeoutMs: 5_000,
  });
  const startedAt = Date.now();
  const running = adapter.run({
    cwd: fixture.root,
    prompt: "execute",
    artifactDir,
    turn: 1,
    executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
    onProcessStart: ({ pid }) => { rootPid = pid; },
    onProcessExit: ({ code, signal }) => { rootExit = { code, signal }; },
  });
  void running.catch(() => undefined);

  try {
    const workerPid = await waitForFixtureReady(fixture);
    assert.ok(rootPid);
    await waitForRootExit(rootPid);
    assert.equal(pidIsAlive(workerPid), true);
    const result = await running;

    assert.ok(Date.now() - startedAt < 12_000, "executor terminal teardown must have a finite bound");
    assert.equal(result.code, 1);
    assert.ok(result.failure, "a dead root before RPC completion must fail closed");
    assert.deepEqual(rootExit, { code: 0, signal: null }, "lifecycle reporting uses the actual root exit event");
    const processResult = JSON.parse(await readFile(join(artifactDir, "executor", "0001", "process-result.json"), "utf8"));
    assert.equal(processResult.code, 0, "process artifacts retain the actual root status despite adapter failure");
    if (process.platform === "win32") {
      assert.equal(result.failure?.category, "process", "unconfirmed cleanup is classified as an infrastructure failure");
      assert.match(result.failure?.message ?? "", /cleanup uncertain|termination attempts failed/);
    }
  } finally {
    try {
      await stopOwnedFixture(fixture);
    } finally {
      await running.catch(() => undefined);
    }
  }
});

test("compaction recovery bounds cleanup after root exit and rejects unconfirmed teardown", {
  // The direct executable fixture preserves the adapter's custom-command argv
  // boundary and therefore runs only where node.exe accepts the scripted form.
  skip: process.platform === "win32",
}, async () => {
  const fixture = await createInheritedPipeFixture();
  const artifactDir = join(fixture.root, "artifacts");
  await mkdir(artifactDir);
  let rootPid: number | undefined;
  let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const adapter = new PiExecutorAdapter({
    model: "provider/model",
    command: fixture.commandPath,
    timeoutMs: 1_000,
  });
  const startedAt = Date.now();
  const running = adapter.run({
    cwd: fixture.root,
    prompt: "resume after compaction",
    artifactDir,
    turn: 2,
    session: { adapter: "pi-model", id: "teardown-test-session", file: await recordedNativeSession(fixture.root, "teardown-test-session") },
    recovery: { kind: "compaction", compactBeforePrompt: true },
    executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
    onProcessStart: ({ pid }) => { rootPid = pid; },
    onProcessExit: async ({ code, signal }) => {
      rootExit = { code, signal };
      throw new Error("recovery exit persistence rejected");
    },
  });
  void running.catch(() => undefined);

  try {
    const workerPid = await waitForFixtureReady(fixture);
    assert.ok(rootPid);
    await waitForRootExit(rootPid);
    assert.equal(pidIsAlive(workerPid), true);
    await assert.rejects(running, /Explicit executor compaction recovery failed:.*(timed out|cleanup uncertain|termination attempts failed).*recovery exit persistence rejected/s);

    assert.ok(Date.now() - startedAt < 12_000, "compaction teardown must have a finite bound");
    assert.deepEqual(rootExit, { code: 0, signal: null }, "compaction preserves the actual root exit status");
  } finally {
    try {
      await stopOwnedFixture(fixture);
    } finally {
      await running.catch(() => undefined);
    }
  }
});

test("Pi RPC root exit interrupts background readiness and returns a bounded classified failure", {
  skip: process.platform === "win32",
}, async () => {
  const fixture = await createBackgroundWaitFixture();
  const artifactDir = join(fixture.root, "artifacts");
  await mkdir(artifactDir);
  let rootPid: number | undefined;
  let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const startedAt = Date.now();
  const adapter = new PiExecutorAdapter({
    model: "provider/model",
    command: fixture.commandPath,
    timeoutMs: 1_000,
  });
  const running = adapter.run({
    cwd: fixture.root,
    prompt: "settle then wait for owned background work",
    artifactDir,
    turn: 3,
    executorToolCatalog: { allowedToolCatalog: ["read", "ShellStart"], initialActiveTools: ["read", "ShellStart"] },
    onProcessStart: ({ pid }) => { rootPid = pid; },
    onProcessExit: ({ code, signal }) => { rootExit = { code, signal }; },
  });
  void running.catch(() => undefined);

  try {
    const holderPid = await waitForFixtureReady(fixture);
    await waitForFile(fixture.backgroundPidPath, "tracked ShellStart group startup");
    const backgroundPid = Number(await readFile(fixture.backgroundPidPath, "utf8"));
    assert.ok(Number.isSafeInteger(backgroundPid) && backgroundPid > 0);
    assert.equal(pidIsAlive(backgroundPid), true, "authenticated settlement must leave live tracked background work");
    assert.ok(rootPid);
    await waitForRootExit(rootPid);
    assert.equal(pidIsAlive(holderPid), true, "the inherited-pipe descendant must survive root exit");

    const result = await within(running, 5_000, "root-exit background readiness teardown");
    assert.ok(Date.now() - startedAt < 5_000, "root exit must break the readiness wait before its renewed model deadline");
    assert.equal(result.code, 1);
    assert.equal(result.timedOut, false, "root exit is not a refreshed background timeout");
    assert.equal(result.failure?.category, "process");
    assert.equal(result.text, "");
    assert.match(result.failure?.message ?? "", /cleanup uncertain.*tracked background process groups.*job1/);
    assert.ok(result.failure?.message.includes(`group ${backgroundPid}`));
    assert.match(result.failure?.message ?? "", /root exited while waiting for background process readiness/);
    assert.deepEqual(rootExit, { code: 0, signal: null });
    assert.equal(pidIsAlive(backgroundPid), true, "the positively tracked background group remains live until fixture cleanup");
  } finally {
    await stopBackgroundWaitFixture(fixture, false);
    await running.catch(() => undefined);
    await removeOwnedFixtureRoot(fixture.root);
  }
});

test("Pi RPC live-control interruption breaks background readiness after termination attempts fail", {
  skip: process.platform === "win32",
}, async () => {
  const fixture = await createBackgroundWaitFixture("interruptible");
  const artifactDir = join(fixture.root, "artifacts");
  await mkdir(artifactDir);
  let rootPid: number | undefined;
  let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let resolveControl!: (control: ExecutorLiveControl) => void;
  let resolveReadinessWait!: () => void;
  const controlReady = new Promise<ExecutorLiveControl>((resolve) => { resolveControl = resolve; });
  const readinessWaitStarted = new Promise<void>((resolve) => { resolveReadinessWait = resolve; });
  const adapter = new PiExecutorAdapter({
    model: "provider/model",
    command: fixture.commandPath,
    timeoutMs: 60_000,
  });
  const running = adapter.run({
    cwd: fixture.root,
    prompt: "settle then wait for owned background work",
    artifactDir,
    turn: 6,
    executorToolCatalog: { allowedToolCatalog: ["read", "ShellStart"], initialActiveTools: ["read", "ShellStart"] },
    onProcessStart: ({ pid }) => { rootPid = pid; },
    onProcessExit: ({ code, signal }) => { rootExit = { code, signal }; },
    onLiveControl: (control) => { if (control) resolveControl(control); },
    onUpdate: (message) => {
      if (message.startsWith("executor waiting for 1 background process group")) resolveReadinessWait();
    },
  });
  void running.catch(() => undefined);
  let terminationPatch: ReturnType<typeof failTerminationAttemptsFor> | undefined;
  let interrupting: Promise<Awaited<ReturnType<ExecutorLiveControl["interrupt"]>>> | undefined;

  try {
    const control = await within(controlReady, 5_000, "Pi live-control registration");
    const holderPid = await waitForFixtureReady(fixture);
    await waitForFile(fixture.backgroundPidPath, "tracked ShellStart group startup");
    const backgroundPid = Number(await readFile(fixture.backgroundPidPath, "utf8"));
    assert.ok(Number.isSafeInteger(backgroundPid) && backgroundPid > 0);
    await within(readinessWaitStarted, 5_000, "background readiness wait startup");
    assert.ok(rootPid);
    assert.equal(pidIsAlive(rootPid), true, "the executor root must remain live while interruption is requested");
    assert.equal(pidIsAlive(holderPid), true);
    assert.equal(pidIsAlive(backgroundPid), true);

    terminationPatch = failTerminationAttemptsFor(rootPid);
    const startedAt = Date.now();
    interrupting = control.interrupt();
    const shutdownPlusCleanupBoundMs = 15_000 + 2_000 + PROCESS_TREE_CLEANUP_GRACE_MS;
    const [acknowledgement, result] = await Promise.all([
      within(interrupting, 10_000, "live-control interruption acknowledgement"),
      within(running, shutdownPlusCleanupBoundMs + 1_500, "interruption-triggered Pi RPC teardown"),
    ]);

    assert.ok(Date.now() - startedAt < shutdownPlusCleanupBoundMs + 1_500);
    assert.equal(acknowledgement.status, "failed", "interruption must report unconfirmed process cleanup");
    assert.equal(result.code, 1);
    assert.equal(result.timedOut, false);
    assert.equal(result.aborted, true);
    assert.equal(result.failure?.category, "process");
    assert.equal(result.text, "", "uncertain teardown must not return accepted assistant text");
    assert.match(result.failure?.message ?? "", /cleanup uncertain/);
    assert.match(result.failure?.message ?? "", /SIGTERM termination failed/);
    assert.match(result.failure?.message ?? "", /SIGKILL termination failed/);
    assert.match(result.failure?.message ?? "", /EPERM/);
    assert.match(result.failure?.message ?? "", /ChildProcess\.kill returned false/);
    assert.deepEqual(terminationPatch.attempts, [
      "group:SIGTERM",
      "direct:SIGTERM",
      "group:SIGKILL",
      "direct:SIGKILL",
    ], "both group/tree and direct-child attempts must fail at both escalation levels");
    assert.equal(rootExit, undefined, "local cleanup uncertainty must not fabricate a root-exit callback");
    assert.equal(pidIsAlive(rootPid), true, "failed termination attempts must leave the direct root alive");
    assert.equal(pidIsAlive(holderPid), true, "failed termination attempts must leave the inherited-pipe descendant alive");
    assert.equal(pidIsAlive(backgroundPid), true, "failed termination attempts must leave tracked background work alive");
    assert.equal(existsSync(fixture.finalTextRequestPath), false, "terminal interruption must skip the final RPC request");
    const processResult = JSON.parse(await readFile(join(artifactDir, "executor", "0006", "process-result.json"), "utf8"));
    assert.equal(processResult.code, null, "process artifacts must not invent a direct-root exit status");
  } finally {
    await stopBackgroundWaitFixture(fixture, false);
    await writeFile(fixture.rootStopPath, "stop").catch(() => undefined);
    if (rootPid !== undefined) {
      await waitFor(
        () => existsSync(fixture.rootStoppedPath) || !pidIsAlive(rootPid!),
        "the test-owned Pi root to stop cooperatively",
        5_000,
      );
    }
    terminationPatch?.restore();
    await running.catch(() => undefined);
    await interrupting?.catch(() => undefined);
    await removeOwnedFixtureRoot(fixture.root);
  }
});

test("Pi RPC signal cancellation bounds an unanswered abort with live background work", {
  skip: process.platform === "win32",
}, async () => {
  const fixture = await createBackgroundWaitFixture("abort-ignored");
  const artifactDir = join(fixture.root, "artifacts");
  await mkdir(artifactDir);
  const controller = new AbortController();
  let rootPid: number | undefined;
  let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let resolvePromptDelivered!: () => void;
  const promptDelivered = new Promise<void>((resolve) => { resolvePromptDelivered = resolve; });
  const adapter = new PiExecutorAdapter({
    model: "provider/model",
    command: fixture.commandPath,
    timeoutMs: 60_000,
  });
  const running = adapter.run({
    cwd: fixture.root,
    prompt: "start tracked work without settling",
    artifactDir,
    turn: 7,
    signal: controller.signal,
    executorToolCatalog: { allowedToolCatalog: ["read", "ShellStart"], initialActiveTools: ["read", "ShellStart"] },
    onProcessStart: ({ pid }) => { rootPid = pid; },
    onProcessExit: ({ code, signal }) => { rootExit = { code, signal }; },
    onPromptDelivery: () => resolvePromptDelivered(),
  });
  void running.catch(() => undefined);
  let terminationPatch: ReturnType<typeof failTerminationAttemptsFor> | undefined;

  try {
    const holderPid = await waitForFixtureReady(fixture);
    await within(promptDelivered, 5_000, "prompt acceptance before signal cancellation");
    await waitForFile(fixture.backgroundPidPath, "tracked ShellStart group startup");
    const backgroundPid = Number(await readFile(fixture.backgroundPidPath, "utf8"));
    assert.ok(Number.isSafeInteger(backgroundPid) && backgroundPid > 0);
    assert.ok(rootPid);
    assert.equal(pidIsAlive(rootPid), true, "the live RPC root must remain available for the unanswered abort");
    assert.equal(pidIsAlive(holderPid), true);
    assert.equal(pidIsAlive(backgroundPid), true, "the prompt must register live tracked background work");

    terminationPatch = failTerminationAttemptsFor(rootPid);
    const startedAt = Date.now();
    controller.abort();
    const shutdownPlusAbortGraceBoundMs = 2_000 + 15_000 + 2_000 + PROCESS_TREE_CLEANUP_GRACE_MS;
    const result = await within(running, shutdownPlusAbortGraceBoundMs + 1_500, "signal-cancelled Pi RPC teardown");

    assert.ok(Date.now() - startedAt < shutdownPlusAbortGraceBoundMs + 1_500);
    assert.equal(existsSync(fixture.abortRequestPath), true, "the child receives the cooperative abort request");
    assert.equal(result.code, 1);
    assert.equal(result.timedOut, false);
    assert.equal(result.aborted, true);
    assert.equal(result.failure?.category, "process");
    assert.equal(result.text, "", "uncertain teardown must not return accepted assistant text");
    assert.match(result.failure?.message ?? "", /cleanup uncertain/);
    assert.match(result.failure?.message ?? "", /SIGTERM termination failed/);
    assert.match(result.failure?.message ?? "", /SIGKILL termination failed/);
    assert.match(result.failure?.message ?? "", /EPERM/);
    assert.match(result.failure?.message ?? "", /ChildProcess\.kill returned false/);
    assert.deepEqual(terminationPatch.attempts, [
      "group:SIGTERM",
      "direct:SIGTERM",
      "group:SIGKILL",
      "direct:SIGKILL",
    ], "both group/tree and direct-child attempts must fail at both escalation levels");
    assert.equal(rootExit, undefined, "local cleanup uncertainty must not fabricate a root-exit callback");
    assert.equal(pidIsAlive(rootPid), true, "failed termination attempts must leave the direct root alive");
    assert.equal(pidIsAlive(holderPid), true, "failed termination attempts must leave the inherited-pipe descendant alive");
    assert.equal(pidIsAlive(backgroundPid), true, "failed termination attempts must leave tracked background work alive");
    assert.equal(existsSync(fixture.finalTextRequestPath), false);
    const processResult = JSON.parse(await readFile(join(artifactDir, "executor", "0007", "process-result.json"), "utf8"));
    assert.equal(processResult.code, null, "process artifacts must not invent a direct-root exit status");
  } finally {
    await stopBackgroundWaitFixture(fixture, false);
    await writeFile(fixture.rootStopPath, "stop").catch(() => undefined);
    if (rootPid !== undefined) {
      await waitFor(
        () => existsSync(fixture.rootStoppedPath) || !pidIsAlive(rootPid!),
        "the test-owned Pi root to stop cooperatively",
        5_000,
      );
    }
    terminationPatch?.restore();
    await running.catch(() => undefined);
    await removeOwnedFixtureRoot(fixture.root);
  }
});

test("native Windows Pi RPC executor reports uncertain cleanup after its CMD root exits", {
  skip: process.platform !== "win32",
}, async () => {
  const fixture = await createNativeWindowsPiFixture("rpc");
  const artifactDir = join(fixture.root, "artifacts");
  await mkdir(artifactDir);
  let restorePath: (() => void) | undefined = fixture.restorePath;
  let rootPid: number | undefined;
  let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const startedAt = Date.now();
  let taskkillPatch: ReturnType<typeof taskkillAttemptsFor> | undefined;
  const adapter = new PiExecutorAdapter({ model: "provider/model", timeoutMs: 20_000 });
  const running = adapter.run({
    cwd: fixture.root,
    prompt: "complete a settled turn before CMD teardown",
    artifactDir,
    turn: 4,
    executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
    onProcessStart: ({ pid }) => {
      rootPid = pid;
      // The PID-scoped force-kill spy goes in at spawn, before any RPC prompt can
      // be delivered: a settlement or lineage refusal can make the executor
      // taskkill the tree before the worker ever publishes its readiness markers,
      // and a spy installed after readiness would lose exactly that attribution.
      taskkillPatch = taskkillAttemptsFor(pid);
      restorePath?.();
      restorePath = undefined;
    },
    onProcessExit: ({ code, signal }) => { rootExit = { code, signal }; },
  });
  void running.catch(() => undefined);
  const processResultPath = join(artifactDir, "executor", "0004", "process-result.json");
  const attribution = teardownAttribution({
    fixture,
    running,
    processResultPath,
    attempts: () => taskkillPatch?.attempts,
  });

  let workerPid: number | undefined;
  let selfExitMarker: boolean | undefined;
  let failedLiveness: PidLiveness | undefined;
  try {
    // A readiness failure already carries its own attribution inside
    // requireReadyWorker: the executor can force-kill the owned tree before the
    // worker ever publishes its markers.
    workerPid = await attribution.requireReadyWorker();
    assert.ok(rootPid);
    // The spy is installed at spawn, so a pre-readiness tree kill is recorded.
    const spy = taskkillPatch;
    assert.ok(spy, "the root-scoped force-kill spy must be installed at process start");
    await waitForRootExit(rootPid);
    // The premise of the descendant-liveness assertions is that CMD ended itself
    // 50ms after publishing get_state. If teardown started while CMD was still
    // alive, the executor legitimately ran `taskkill /PID <root> /T /F`, which
    // destroys the detached descendant too, and liveness below proves nothing.
    // The marker only proves the exit was scheduled, so the root taskkill log is
    // required to be empty as well, and both are required before any liveness.
    selfExitMarker = false;
    try {
      await waitFor(() => existsSync(fixture.getstatePath), "the CMD root's own get_state self-exit marker", 1_000);
      selfExitMarker = true;
    } catch {
      selfExitMarker = false;
    }
    // Every assertion below stays plain: the catch below formats diagnostics only
    // on failure, after the executor settled, and from the live spy log, so a
    // kill issued while settling is never missing from the report.
    assert.ok(
      selfExitMarker,
      "the CMD root did not exit on its own: no entry.getstate self-exit marker within 1s of its exit",
    );
    assert.deepEqual(
      spy.attempts,
      [],
      "a CMD root that exited on its own must never be force-killed by the executor",
    );
    failedLiveness = pidLiveness(workerPid);
    assert.equal(
      failedLiveness.alive,
      true,
      "the native Node descendant must outlive the exited CMD root",
    );
    failedLiveness = undefined;
    const result = await within(running, 12_000, "native Windows RPC cleanup");
    attribution.recordSettled(result);

    assert.ok(Date.now() - startedAt < 12_000);
    assert.equal(result.code, 1);
    assert.equal(result.failure?.category, "process");
    assert.match(result.failure?.message ?? "", /cleanup uncertain/);
    assert.match(result.failure?.message ?? "", /owned process root exited before taskkill \/T/);
    assert.equal(result.text, "", "unconfirmed cleanup must not expose an accepted executor result");
    assert.deepEqual(rootExit, { code: 0, signal: null }, "lifecycle reporting retains the CMD root's real status");
    const processResult = JSON.parse(await readFile(processResultPath, "utf8"));
    assert.equal(processResult.code, 0, "process artifacts retain the observed root status");
    failedLiveness = pidLiveness(workerPid);
    assert.equal(
      failedLiveness.alive,
      true,
      "local pipe destruction is not descendant cleanup",
    );
    assert.deepEqual(
      spy.attempts,
      [],
      "the whole run never force-killed the self-exited CMD root",
    );
  } catch (error) {
    if (workerPid === undefined) throw error; // Readiness already attaches evidence.
    // Any other failure — a root-exit timeout, a premise refusal, or a product
    // assertion — keeps the original error as its cause, captures the worker
    // observations, waits for terminal cleanup, then reports the full spy log and
    // the final artifact.
    const liveness = failedLiveness ?? pidLiveness(workerPid);
    const workerStopped = existsSync(fixture.stoppedPath);
    await attribution.settle();
    const evidence = await attribution.evidence({ liveness, selfExitMarker, workerStopped });
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; ${evidence}`,
      { cause: error },
    );
  } finally {
    try {
      await stopOwnedFixture(fixture, false);
    } finally {
      // The spy stays installed until the run has settled, so a kill issued
      // during fixture cleanup is still recorded before anything is restored.
      await running.catch(() => undefined);
      taskkillPatch?.restore();
      restorePath?.();
    }
    await removeOwnedFixtureRoot(fixture.root);
  }
});

// Attribution, exercised rather than inspected: a teardown that starts while the
// owned root is still alive legitimately force-kills the whole tree, including
// the detached descendant. When that kill is what ended the descendant, the
// failure must still carry the executor's recorded kill and its final output,
// even though the visible symptom is a startup/readiness failure.
test("native Windows teardown before worker readiness reports the executor's live-root force kill", {
  skip: process.platform !== "win32",
}, async (t) => {
  const fixture = await createNativeWindowsPiFixture("rpc");
  const artifactDir = join(fixture.root, "artifacts");
  const processResultPath = join(artifactDir, "executor", "0009", "process-result.json");
  const controller = new AbortController();
  let taskkillPatch: ReturnType<typeof taskkillAttemptsFor> | undefined;
  let activeRun: ReturnType<PiExecutorAdapter["run"]> | undefined;
  // Cleanup is registered before any fallible fixture rewrite, so a setup failure
  // cannot leak the fixture's PATH override, its processes, or its owned root.
  t.after(async () => {
    controller.abort();
    try {
      if (activeRun) {
        await activeRun.catch(() => undefined);
        await stopOwnedFixture(fixture, false);
      }
      await removeOwnedFixtureRoot(fixture.root);
    } finally {
      taskkillPatch?.restore();
      fixture.restorePath();
    }
  });
  await mkdir(artifactDir);
  // The descendant publishes its PID only by renaming a completed temporary file,
  // so a reader can never observe an empty marker, and it never publishes
  // readiness: the readiness failure can only arrive after the teardown ran.
  await writeFile(fixture.workerPath, [
    "const fs=require('node:fs');const [pidPath,readyPath,stopPath,stoppedPath]=process.argv.slice(2);",
    "fs.writeFileSync(pidPath+'.tmp',String(process.pid));fs.renameSync(pidPath+'.tmp',pidPath);",
    "process.on('exit',()=>{try{fs.writeFileSync(stoppedPath,'stopped')}catch{}});",
    "setInterval(()=>{if(fs.existsSync(stopPath)){fs.writeFileSync(stoppedPath,'stopped');process.exit(0)}},20);",
  ].join("\n"));
  // Keep the owned root alive and the turn pending until the test requests
  // teardown: the self-exit timer and the settlement are both withheld, because
  // a published receipt could trigger a lineage refusal that kills the tree
  // before worker.pid exists, ahead of the abort and attribution checks below.
  const entryScript = await readFile(fixture.entryPath, "utf8");
  const selfExit = `if(prompted){fs.writeFileSync(${JSON.stringify(fixture.getstatePath)},'1');setTimeout(()=>process.exit(0),50);}`;
  const settlement = "ack();out({type:'agent_end'});out({type:'agent_settled'});";
  assert.ok(
    entryScript.includes(selfExit),
    "the native fixture entry must schedule its own exit before this test can withhold it",
  );
  assert.ok(
    entryScript.includes(settlement),
    "the native fixture entry must publish a settlement before this test can withhold it",
  );
  await writeFile(fixture.entryPath, entryScript.replace(selfExit, "").replace(settlement, ""));
  let restorePath: (() => void) | undefined = fixture.restorePath;
  let rootPid: number | undefined;
  const running = activeRun = new PiExecutorAdapter({ model: "provider/model", timeoutMs: 20_000 }).run({
    cwd: fixture.root,
    prompt: "never completed: teardown must start while the owned root is still live",
    artifactDir,
    turn: 9,
    signal: controller.signal,
    executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
    onProcessStart: ({ pid }) => {
      rootPid = pid;
      taskkillPatch = taskkillAttemptsFor(pid);
      restorePath?.();
      restorePath = undefined;
    },
  });
  void running.catch(() => undefined);
  const attribution = teardownAttribution({
    fixture,
    running,
    processResultPath,
    attempts: () => taskkillPatch?.attempts,
  });

  // Cleanup lives in t.after, so the scenario body needs no finally of its own.
  {
    await waitFor(() => rootPid !== undefined, "the owned root PID to be recorded", 8_000);
    const ownedRootPid = rootPid;
    assert.ok(ownedRootPid !== undefined, "the owned root PID must be recorded before teardown is induced");
    // Induce teardown only once the descendant is provably live, so the recorded
    // kill is what ends it rather than a descendant that never started.
    await waitFor(() => existsSync(fixture.workerPidPath), "the descendant to publish its PID", 8_000);
    const workerPid = Number(await readFile(fixture.workerPidPath, "utf8"));
    assert.ok(Number.isSafeInteger(workerPid) && workerPid > 0, "the descendant publishes a valid PID");
    assert.equal(pidIsAlive(workerPid), true, "the descendant is live before the induced teardown");
    controller.abort();
    await waitFor(() => !pidIsAlive(ownedRootPid), "the executor's force kill to end the owned root", 8_000);

    let message = "";
    await assert.rejects(attribution.requireReadyWorker(2_000), (error: unknown) => {
      assert.ok(error instanceof Error);
      message = error.message;
      return true;
    });
    assert.match(message, /the native Windows fixture never published a live worker/);
    assert.doesNotMatch(
      message,
      /not yet observed \(the executor run had not finished\)/,
      "failure evidence waits for the settled executor instead of a placeholder",
    );
    assert.doesNotMatch(
      message,
      /process-result\.json \(not confirmed final\)/,
      "failure evidence never labels a provisional artifact as final",
    );
    assert.match(
      message,
      new RegExp(`taskkill\\.exe /PID ${ownedRootPid} /T /F`),
      "the executor's live-root force kill is recorded in the failure",
    );
    assert.match(message, new RegExp(`worker liveness: ESRCH on PID ${workerPid}: the process does not exist`));
    // Each observation is reported as itself, with no inferred cause of death.
    assert.match(message, /worker\.stopped absent \(no exit handler was observed\)/);
    assert.doesNotMatch(message, /hard termination|cooperativ/, "the marker report never infers how the worker ended");
    // The report must match the settled run rather than merely look settled: a
    // startup stub also starts with '{', and a diagnostic timeout text is not the
    // old placeholder either.
    const result = await within(running, 1_000, "the force-killed executor result");
    assert.equal(result.aborted, true, "the induced teardown reports its own cancellation");
    const artifact = (await readFile(processResultPath, "utf8")).trim();
    assert.ok(
      message.includes(`process-result.json: ${artifact}; executor failure: `),
      "the reported artifact is the settled run's own artifact",
    );
    assert.ok(
      message.endsWith(`executor failure: ${result.failure?.message ?? "none reported"}`),
      "the reported failure is the settled run's own failure text",
    );
    assert.ok((taskkillPatch?.attempts.length ?? 0) > 0, "the live-root force kill was recorded");
  }
});

test("native Windows default pi.cmd root exit bounds authenticated background readiness with uncertain cleanup", {
  skip: process.platform !== "win32",
}, async () => {
  const fixture = await createNativeWindowsPiFixture("rpc-background");
  const artifactDir = join(fixture.root, "artifacts");
  await mkdir(artifactDir);
  let restorePath: (() => void) | undefined = fixture.restorePath;
  let rootPid: number | undefined;
  let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const startedAt = Date.now();
  const running = new PiExecutorAdapter({ model: "provider/model", timeoutMs: 20_000 }).run({
    cwd: fixture.root,
    prompt: "authenticate settlement, report live ShellStart work, then exit the CMD root",
    artifactDir,
    turn: 8,
    executorToolCatalog: { allowedToolCatalog: ["read", "ShellStart"], initialActiveTools: ["read", "ShellStart"] },
    onProcessStart: ({ pid }) => {
      rootPid = pid;
      restorePath?.();
      restorePath = undefined;
    },
    onProcessExit: ({ code, signal }) => { rootExit = { code, signal }; },
  });
  void running.catch(() => undefined);

  try {
    const holderPid = await waitForFixtureReady(fixture);
    assert.ok(fixture.backgroundPidPath && fixture.backgroundStopPath && fixture.backgroundStoppedPath);
    await waitForFile(fixture.backgroundPidPath, "native ShellStart process startup");
    const backgroundPid = Number(await readFile(fixture.backgroundPidPath, "utf8"));
    assert.ok(Number.isSafeInteger(backgroundPid) && backgroundPid > 0);
    assert.equal(pidIsAlive(backgroundPid), true, "authenticated settlement leaves tracked background work live");
    assert.ok(rootPid, "the owned root is the native cmd.exe process");
    await waitForRootExit(rootPid);
    assert.equal(pidIsAlive(holderPid), true, "the live Node descendant retains the CMD root's stdio pipes");

    const result = await within(running, 12_000, "native Windows authenticated background readiness teardown");
    assert.ok(Date.now() - startedAt < 12_000, "root exit must bound the background readiness wait");
    assert.equal(result.code, 1);
    assert.equal(result.failure?.category, "process");
    assert.match(result.failure?.message ?? "", /cleanup uncertain.*tracked background process groups.*job1/);
    assert.ok(result.failure?.message.includes(`group ${backgroundPid}`));
    assert.match(result.failure?.message ?? "", /root exited while waiting for background process readiness/);
    assert.equal(result.text, "", "uncertain cleanup must not expose accepted assistant text");
    assert.deepEqual(rootExit, { code: 0, signal: null }, "lifecycle reporting retains the actual CMD root status");
    const processResult = JSON.parse(await readFile(join(artifactDir, "executor", "0008", "process-result.json"), "utf8"));
    assert.equal(processResult.code, 0, "process artifacts retain the observed root status");
    assert.equal(pidIsAlive(backgroundPid), true, "tracked work remains live until cooperative fixture cleanup");
  } finally {
    restorePath?.();
    if (fixture.backgroundStopPath) await writeFile(fixture.backgroundStopPath, "stop").catch(() => undefined);
    if (fixture.backgroundPidPath && fixture.backgroundStoppedPath && existsSync(fixture.backgroundPidPath)) {
      const parsed = Number(await readFile(fixture.backgroundPidPath, "utf8"));
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        await waitFor(
          () => existsSync(fixture.backgroundStoppedPath!) || !pidIsAlive(parsed),
          "the positively owned native test background process to stop",
          5_000,
        );
      }
    }
    await stopOwnedFixture(fixture, false);
    await running.catch(() => undefined);
    await removeOwnedFixtureRoot(fixture.root);
  }
});

test("native Windows compaction recovery rejects uncertain cleanup after its CMD root exits", {
  skip: process.platform !== "win32",
}, async () => {
  const fixture = await createNativeWindowsPiFixture("compaction");
  let restorePath: (() => void) | undefined = fixture.restorePath;
  let rootPid: number | undefined;
  let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const startedAt = Date.now();
  const adapter = new PiExecutorAdapter({ model: "provider/model", timeoutMs: 500 });
  const running = adapter.run({
    cwd: fixture.root,
    prompt: "resume after native Windows compaction recovery",
    artifactDir: join(fixture.root, "artifacts"),
    turn: 5,
    session: { adapter: "pi-model", id: "native-cmd-teardown-session", file: await recordedNativeSession(fixture.root, "native-cmd-teardown-session") },
    recovery: { kind: "compaction", compactBeforePrompt: true },
    executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
    onProcessStart: ({ pid }) => {
      rootPid = pid;
      restorePath?.();
      restorePath = undefined;
    },
    onProcessExit: ({ code, signal }) => { rootExit = { code, signal }; },
  });
  void running.catch(() => undefined);

  try {
    const workerPid = await waitForFixtureReady(fixture);
    assert.ok(rootPid);
    await waitForRootExit(rootPid);
    assert.equal(pidIsAlive(workerPid), true, "the native Node descendant must outlive the exited CMD root");
    await assert.rejects(within(running, 12_000, "native Windows compaction cleanup"), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Explicit executor compaction recovery failed/);
      assert.match(error.message, /owned process root exited before taskkill \/T/);
      assert.match(error.message, /cleanup uncertain/);
      return true;
    });
    assert.ok(Date.now() - startedAt < 12_000);
    assert.deepEqual(rootExit, { code: 0, signal: null }, "recovery reports the CMD root's real exit status");
    assert.equal(pidIsAlive(workerPid), true, "the fixture remains live until cooperative cleanup");
  } finally {
    restorePath?.();
    await stopOwnedFixture(fixture, false);
    await running.catch(() => undefined);
    await removeOwnedFixtureRoot(fixture.root);
  }
});

test("native Windows CMD root exit with a live Node descendant is reported as uncertain cleanup", {
  skip: process.platform !== "win32",
}, async () => {
  const fixture = await createInheritedPipeFixture();
  const controller = new AbortController();
  let cmdPid: number | undefined;
  let completed = false;
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  assert.ok(systemRoot);
  const cmd = join(systemRoot, "System32", "cmd.exe");
  // CMD is the actual ChildProcess root; it runs the Node parent, which starts
  // a separately recorded live Node descendant inheriting CMD's stdio handles.
  const cmdCommand = `""${process.execPath}" "${join(fixture.root, "parent.cjs")}""`;
  const running = runPromptProcess({
    command: cmd,
    args: ["/d", "/s", "/c", cmdCommand],
    cwd: fixture.root,
    prompt: "",
    timeoutMs: 20_000,
    terminationEscalationMs: 50,
    signal: controller.signal,
    windowsVerbatimArguments: true,
    onProcessStart: ({ pid }) => { cmdPid = pid; },
  }).finally(() => { completed = true; });
  void running.catch(() => undefined);

  try {
    const workerPid = await waitForFixtureReady(fixture);
    assert.ok(cmdPid);
    await waitForRootExit(cmdPid);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(pidIsAlive(workerPid), true, "the Node descendant must remain live after the native CMD root exits");
    assert.equal(completed, false, "the descendant's inherited pipe must keep close pending after CMD exits");
    controller.abort();
    const output = await running;

    assert.equal(output.code, 0, "CMD's observed root exit status is retained");
    assert.equal(output.aborted, true);
    assert.match(output.terminationError ?? "", /owned process root exited before taskkill \/T/);
    assert.match(output.terminationError ?? "", /cleanup uncertain/);
  } finally {
    controller.abort();
    try {
      await stopOwnedFixture(fixture);
    } finally {
      await running.catch(() => undefined);
    }
  }
});

/**
 * #596 part 2: a Windows ShellStart job whose shell root exited WITHOUT a
 * readable job-object ownership record keeps background readiness blocked
 * forever by design (fail closed), so the run can never complete. What must
 * happen instead is bounded and specific: exactly one actionable notice per
 * blocked blocker set, and one more after a later turn ends (here, after a
 * steer) while the same blocker remains. The decision is made from the
 * readiness samples the wait already takes — no executor-state probe and no
 * extra RPC request — while run() keeps waiting with no failure, retry, kill,
 * teardown, or landing, and explicit recovery stays on the existing
 * interruption path. The control proves a positively running job is never
 * announced and still settles normally once its record verifies.
 */

const BLOCKED_SETTLEMENT_ATTENTION_GRACE_MS = 250;

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

/** What the orchestrator must be told, and nothing looser than that. */
function assertBlockedSettlementNotice(notice: string, context: string): void {
  for (const required of [
    "jobU",
    "unverifiable ownership",
    "Settlement of this task is blocked by background job(s)",
    "ownership evidence does not verify that their processes are gone",
    "process cleanup is unverified",
    "the executor cannot complete, and nothing is reviewed or landed",
    "not a successful completion",
    "neither a ShellStop acknowledgement nor a missing launcher PID is sufficient by itself",
    "does not guarantee writer quiescence or a checkpoint",
    "SubtasksInterrupt with interrupt_as_failure attempts to stop the task without landing",
    "an in-place task's writes stay in the workspace",
  ]) {
    assert.ok(notice.includes(required), `${context}: the notice must contain "${required}": ${notice}`);
  }
  assert.ok(!notice.includes("\n"), `${context}: the notice stays one paragraph: ${notice}`);
  assert.ok(notice.length <= 1_200, `${context}: the notice is bounded (${notice.length} chars)`);
  // The notice may only claim what the readiness sample proves: it must never
  // assert that the executor's turn completed.
  for (const forbidden of ["turn completed", "the turn completed", "completed successfully"]) {
    assert.ok(!notice.toLowerCase().includes(forbidden), `${context}: the notice must not claim "${forbidden}": ${notice}`);
  }
}

async function promptLinesOf(path: string): Promise<string[]> {
  const text = await readFile(path, "utf8");
  return text.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

/** True when `running` is still pending after `milliseconds` more of waiting. */
async function stillPending(running: Promise<unknown>, milliseconds: number): Promise<boolean> {
  const settled = running.then(() => "settled" as const, () => "settled" as const);
  const outcome = await Promise.race([
    settled,
    delay(milliseconds).then(() => "pending" as const),
  ]);
  return outcome === "pending";
}

interface BlockedSettlementHarness {
  fixture: NativeWindowsPiFixture;
  adapter: PiExecutorAdapter;
  running: Promise<Awaited<ReturnType<PiExecutorAdapter["run"]>>>;
  attention: string[];
  updates: string[];
  /** The `onUpdate` copies that arrived flagged as the attention mirror, in
   *  delivery order. Both notices carry identical text, so counting them needs
   *  the flagged stream rather than a text match. */
  passive: string[];
  controlReady: Promise<ExecutorLiveControl>;
  readinessWaited: Promise<void>;
  artifactDir: string;
  /** Owned cancellation: terminates the run when live control is unavailable
   *  or cannot be confirmed within its own deadline. */
  cancel: () => void;
  /** Bounded cleanup that reports anything it could not confirm. */
  settle: () => Promise<void>;
}

/** Upper bound for every individual blocked-settlement cleanup step. */
const BLOCKED_SETTLEMENT_CLEANUP_STEP_MS = 30_000;

async function startBlockedSettlementRun(
  turn: number,
  /** Injected observer failures for the notice call site. A throwing observer
   *  is its own failure: the blocked wait must keep waiting and the other copy
   *  must still be delivered. */
  observers: {
    /** Throw from `onAttention` after recording this numbered notice. */
    attentionNoticeToFail?: number;
    /** Throw from the passive `onUpdate` mirror after recording this one. */
    passiveMirrorToFail?: number;
    /** Ownership record content published BEFORE `adapter.run()` starts, so a
     *  control job is positively running from the first readiness sample. */
    initialRecord?: string;
  } = {},
): Promise<BlockedSettlementHarness> {
  const fixture = await createNativeWindowsPiFixture("rpc-blocked-settlement");
  const artifactDir = join(fixture.root, "artifacts");
  await mkdir(artifactDir);
  if (observers.initialRecord !== undefined) await writeFile(fixture.markerPath!, observers.initialRecord);
  let restorePath: (() => void) | undefined = fixture.restorePath;
  const attention: string[] = [];
  const updates: string[] = [];
  const passive: string[] = [];
  let resolveControl!: (control: ExecutorLiveControl) => void;
  const controlReady = new Promise<ExecutorLiveControl>((resolve) => { resolveControl = resolve; });
  let resolveReadiness!: () => void;
  const readinessWaited = new Promise<void>((resolve) => { resolveReadiness = resolve; });
  let control: ExecutorLiveControl | undefined;
  const cancellation = new AbortController();
  const adapter = new PiExecutorAdapter({
    model: "provider/model",
    timeoutMs: 60_000,
    backgroundAttentionGraceMs: BLOCKED_SETTLEMENT_ATTENTION_GRACE_MS,
  });
  const running = adapter.run({
    cwd: fixture.root,
    prompt: "start the background job, then report its state",
    artifactDir,
    turn,
    signal: cancellation.signal,
    executorToolCatalog: { allowedToolCatalog: ["read", "ShellStart"], initialActiveTools: ["read", "ShellStart"] },
    onProcessStart: () => {
      // The fixture's PATH override is only needed to launch the child.
      restorePath?.();
      restorePath = undefined;
    },
    onLiveControl: (live) => {
      if (!live) return;
      control = live;
      resolveControl(live);
    },
    onAttention: (text) => {
      attention.push(text);
      if (observers.attentionNoticeToFail === attention.length) {
        throw new Error("injected onAttention failure");
      }
    },
    onUpdate: (message, kind) => {
      updates.push(message);
      if (kind === "attention") {
        passive.push(message);
        if (observers.passiveMirrorToFail === passive.length) {
          throw new Error("injected passive attention mirror failure");
        }
        return;
      }
      if (message.startsWith("executor waiting for 1 background process group")) resolveReadiness();
    },
  });
  void running.catch(() => undefined);
  const runSettled = (): Promise<boolean> => running.then(() => true, () => true);
  const settledWithin = async (timeoutMs: number): Promise<boolean> => Promise.race([
    runSettled(),
    delay(timeoutMs).then(() => false),
  ]);
  return {
    fixture,
    adapter,
    running,
    attention,
    updates,
    passive,
    controlReady,
    readinessWaited,
    artifactDir,
    cancel: () => cancellation.abort(),
    // Never leave the owned child or this run behind, whatever failed. Every
    // step is bounded, an unregistered live control has an owned cancellation
    // fallback, and unconfirmed cleanup is reported instead of swallowed.
    settle: async () => {
      restorePath?.();
      restorePath = undefined;
      const problems: string[] = [];
      if (!await settledWithin(1_000)) {
        if (control) {
          const interrupted = await Promise.race([
            control.interrupt().then(() => true, () => true),
            delay(BLOCKED_SETTLEMENT_CLEANUP_STEP_MS).then(() => false),
          ]);
          if (!interrupted) problems.push("live-control interruption did not confirm within its deadline");
        }
        // Owned cancellation covers a run whose live control never registered
        // and one whose interruption request is unanswered.
        cancellation.abort();
        if (!await settledWithin(BLOCKED_SETTLEMENT_CLEANUP_STEP_MS)) {
          problems.push("the owned run did not settle after cancellation");
        }
      }
      try {
        await removeOwnedFixtureRoot(fixture.root);
      } catch (error) {
        problems.push(`fixture root removal failed: ${(error as Error).message}`);
      }
      if (existsSync(fixture.root)) problems.push(`the fixture root still exists: ${fixture.root}`);
      if (problems.length > 0) {
        throw new Error(`blocked-settlement fixture cleanup is unconfirmed: ${problems.join("; ")}`);
      }
    },
  };
}

/**
 * Cleanup policy shared by the blocked-settlement regressions. The owned run,
 * child, and fixture root are always cleaned up, and the reported failure is
 * the one that actually happened: a body failure is re-raised unchanged (with
 * any cleanup problem logged beside it, never silently), while an unconfirmed
 * cleanup with a passing body fails the test so an owned child or fixture
 * directory can never leak unreported.
 */
async function finishBlockedSettlement(
  harness: BlockedSettlementHarness,
  bodyFailure: unknown,
  extraProblems: string[] = [],
): Promise<void> {
  const problems = [...extraProblems];
  await harness.settle().catch((error: unknown) => { problems.push((error as Error).message); });
  if (problems.length === 0) return;
  if (bodyFailure !== undefined) {
    console.error(`blocked-settlement cleanup problems: ${problems.join("; ")}`);
    return;
  }
  throw new Error(`blocked-settlement fixture cleanup is unconfirmed: ${problems.join("; ")}`);
}

test("a settled turn blocked by unverifiable Windows ownership surfaces one actionable notice per episode and keeps waiting", {
  skip: process.platform !== "win32",
  timeout: 120_000,
}, async () => {
  // Both notice observers throw once, on the actionable copy of the first
  // notice and on the passive copy of the second. Neither may turn an
  // unverifiable-ownership wait into an executor protocol failure.
  const harness = await startBlockedSettlementRun(21, { attentionNoticeToFail: 1, passiveMirrorToFail: 2 });
  const fixture = harness.fixture;
  let failure: unknown;
  try {
    const control = await within(harness.controlReady, 30_000, "Pi live-control registration");
    await within(harness.readinessWaited, 30_000, "the background readiness wait to start");
    assert.ok(
      harness.updates.some((message) => message.startsWith("executor waiting for 1 background process group")),
      "the passive readiness activity is unchanged",
    );

    await waitFor(() => harness.attention.length === 1, "one blocked-settlement attention notice", 15_000);
    assertBlockedSettlementNotice(harness.attention[0]!, "first blocked episode");
    assert.ok(harness.updates.includes(harness.attention[0]!), "the same text also reaches passive activity");
    assert.equal(
      harness.passive.length === 1 && harness.passive[0] === harness.attention[0],
      true,
      "the passive copy is still delivered when the attention observer throws",
    );
    assert.equal(
      await stillPending(harness.running, BLOCKED_SETTLEMENT_ATTENTION_GRACE_MS * 6),
      true,
      "the notice must not complete, fail, or abandon the wait",
    );
    assert.equal(harness.attention.length, 1, "one notice per blocked episode, never in a loop");
    assert.equal(existsSync(fixture.finalTextRequestPath!), false, "a blocked settlement never reaches completion");
    assert.deepEqual(await promptLinesOf(fixture.promptsPath!), [
      "1 start the background job, then report its state",
    ], "no automatic prompt is injected for the blocked blocker");

    // A cleanup-directed steer resumes the idle executor. Its turn is held
    // open well past the grace: while the executor is working, unverifiable
    // ownership is not the only thing preventing settlement, so nothing may
    // be announced. Once the turn ends with the same blocker remaining, it
    // re-surfaces exactly once more, after a fresh grace.
    await writeFile(fixture.turnHoldPath!, "hold");
    const steerAck = await within(
      control.steer("stop that background job and report its final state", "instr-blocked-1"),
      15_000,
      "live-control steering of the idle executor",
    );
    assert.equal(steerAck.status, "acknowledged", steerAck.message);
    await waitFor(
      () => existsSync(fixture.promptsPath!) && readFileSync(fixture.promptsPath!, "utf8").trim().split(/\r?\n/).length === 2,
      "the steered prompt to be accepted",
      15_000,
    );
    assert.equal(
      await stillPending(harness.running, BLOCKED_SETTLEMENT_ATTENTION_GRACE_MS * 8),
      true,
      "the held steered turn keeps the run waiting",
    );
    assert.equal(harness.attention.length, 1, "no notice while the steered turn is still active");
    await rm(fixture.turnHoldPath!, { force: true });
    await waitFor(() => harness.attention.length === 2, "the second completed turn to re-surface the blocker once", 15_000);
    assertBlockedSettlementNotice(harness.attention[1]!, "second blocked episode");
    assert.equal(
      harness.passive.length === 2 && harness.passive[1] === harness.attention[1],
      true,
      "the passive copy is still recorded before its own observer failure",
    );
    assert.equal(
      await stillPending(harness.running, BLOCKED_SETTLEMENT_ATTENTION_GRACE_MS * 6),
      true,
      "the second notice also keeps waiting rather than settling",
    );
    assert.equal(harness.attention.length, 2, "still exactly one notice per episode");
    const prompts = await promptLinesOf(fixture.promptsPath!);
    assert.equal(prompts.length, 2, `only the initial prompt and the steer were delivered: ${JSON.stringify(prompts)}`);
    assert.match(prompts[1]!, /stop that background job/);

    // Explicit recovery stays the existing interruption path. The interrupt's
    // state probe is withheld, so the readiness wait always starts terminal
    // teardown first and cancels it; the acknowledgement must still come only
    // from an observed child close, never from the cancelled probe.
    await writeFile(`${fixture.turnHoldPath!}.state`, "withhold the interrupt state reply");
    const interruptAck = await within(control.interrupt(), 30_000, "live-control interruption");
    assert.equal(interruptAck.status, "acknowledged", interruptAck.message);
    const result = await within(harness.running, 40_000, "the interruption to end the blocked run");
    assert.equal(result.aborted, true, "explicit interruption is an interruption, not a completion");
    assert.equal(result.timedOut, false);
    assert.equal(result.text, "", "an unverifiable cleanup never exposes accepted assistant text");
    assert.match(result.failure?.message ?? "", /cleanup uncertain/);
    assert.match(result.failure?.message ?? "", /jobU/, "the retained blocker is named in the failure");
    assert.equal(existsSync(fixture.finalTextRequestPath!), false, "the interrupted run never requested final text");
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await finishBlockedSettlement(harness, failure);
  }
});

test("a positively running Windows job is never announced and settles normally once its record verifies", {
  skip: process.platform !== "win32",
  timeout: 120_000,
}, async () => {
  // A live disposable watchdog stand-in: the record names it, so the job is
  // positively running (not unverifiable) until it verifies itself empty. It is
  // spawned inside the protected scope, its record is published before the
  // adapter starts (so no readiness sample can ever see the job unverifiable),
  // and its exit is awaited independently of adapter cleanup, so a failing
  // regression cannot leak it silently.
  let watchdog: ChildProcess | undefined;
  let watchdogPid = 0;
  let watchdogExited = Promise.resolve(true);
  let harness: BlockedSettlementHarness | undefined;
  let failure: unknown;
  try {
    watchdog = spawn(process.execPath, ["-e", "setInterval(()=>{},60000)"], { stdio: "ignore" });
    watchdogPid = watchdog.pid ?? 0;
    watchdogExited = new Promise<boolean>((resolve) => watchdog!.once("exit", () => resolve(true)));
    assert.ok(watchdogPid > 0, "the disposable watchdog stand-in must have a pid");
    harness = await startBlockedSettlementRun(22, { initialRecord: `${watchdogPid} running\n` });
    const fixture = harness.fixture;
    await within(harness.controlReady, 30_000, "Pi live-control registration");
    await within(harness.readinessWaited, 30_000, "the background readiness wait to start");
    assert.equal(
      await stillPending(harness.running, BLOCKED_SETTLEMENT_ATTENTION_GRACE_MS * 8),
      true,
      "a positively running job keeps blocking readiness exactly as before",
    );
    assert.deepEqual(harness.attention, [], "a positively running job is never announced");

    await writeFile(fixture.markerPath!, `${watchdogPid} released\n`);
    const result = await within(harness.running, 40_000, "the run to complete after the verified release");
    assert.equal(result.failure, undefined, result.failure?.message ?? "");
    assert.equal(result.aborted, false);
    assert.equal(result.text, "blocked settlement fixture final");
    assert.deepEqual(harness.attention, [], "the normal path never produces an attention notice");
    const prompts = await promptLinesOf(fixture.promptsPath!);
    assert.equal(prompts.length, 2, `the automatic readiness prompt still follows: ${JSON.stringify(prompts)}`);
    assert.match(prompts[1]!, /ShellStart work that previously blocked this executor/);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const problems: string[] = [];
    if (watchdog && watchdogPid > 0) {
      watchdog.kill();
      const exited = await Promise.race([watchdogExited, delay(5_000).then(() => false)]);
      if (!exited) problems.push(`the disposable watchdog stand-in (pid ${watchdogPid}) is still live`);
    }
    // The watchdog is settled first and on its own, then the adapter/run/root
    // cleanup runs regardless; neither can mask the other's failure.
    if (harness) await finishBlockedSettlement(harness, failure, problems);
    else if (problems.length > 0) throw new Error(problems.join("; "));
  }
});
