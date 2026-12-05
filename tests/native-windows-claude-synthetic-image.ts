/**
 * Shared native Windows test fixture (#912): a hand-built PE32+ console image
 * that stands in for a Claude executable in owned temporary fixtures. Used by
 * the held-context inventory suite and the held attach coordinator suite. It
 * performs no file or network access and contacts no provider.
 */
import assert from "node:assert/strict";

/**
 * A hand-built PE32+ AMD64 console image importing only kernel32
 * `GetCommandLineW`, `GetStdHandle`, `WriteFile`, and `ExitProcess`. It writes
 * `inventoryText` when its command line ends in `l` (`agents --json --all`)
 * and `versionText` otherwise (`--version`), then exits 0. No CRT, no file or
 * network access, no other import.
 */
export function syntheticClaudeImage(versionText: string, inventoryText: string): Buffer {
  const SECTION_RVA = 0x1000;
  const RAW = 0x200;
  const IMPORT_DIR = 0x100;
  const ILT = 0x140;
  const IAT = 0x170;
  const NAMES = 0x1a0;
  const DLL = 0x200;
  const DATA = 0x220;
  const functions = ["GetCommandLineW", "GetStdHandle", "WriteFile", "ExitProcess"];
  const version = Buffer.from(versionText, "utf8");
  const listing = Buffer.from(inventoryText, "utf8");
  const versionAt = DATA;
  const listingAt = DATA + version.length;
  const sectionSize = listingAt + listing.length;
  const rawSize = Math.ceil(sectionSize / 0x200) * 0x200;
  const section = Buffer.alloc(rawSize);
  const iatSlot = (name: string): number => SECTION_RVA + IAT + 8 * functions.indexOf(name);

  // Code, with RIP-relative displacements resolved against each instruction's end.
  const code: number[] = [];
  const at = (): number => SECTION_RVA + code.length;
  const rel32 = (target: number, instructionEnd: number): number[] => {
    const value = Buffer.alloc(4);
    value.writeInt32LE(target - instructionEnd);
    return [...value];
  };
  const imm32 = (value: number): number[] => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value);
    return [...bytes];
  };
  const callIat = (name: string): void => { code.push(0xff, 0x15, ...rel32(iatSlot(name), at() + 6)); };
  const leaRcx = (target: number): void => { code.push(0x48, 0x8d, 0x0d, ...rel32(target, at() + 7)); };
  code.push(0x48, 0x83, 0xec, 0x48); // sub rsp, 0x48
  callIat("GetCommandLineW");
  code.push(0x48, 0x89, 0xc2); // mov rdx, rax
  code.push(0x66, 0x83, 0x3a, 0x00); // L: cmp word [rdx], 0
  code.push(0x74, 0x06); // je E
  code.push(0x48, 0x83, 0xc2, 0x02); // add rdx, 2
  code.push(0xeb, 0xf4); // jmp L
  code.push(0x0f, 0xb7, 0x42, 0xfe); // E: movzx eax, word [rdx-2]
  leaRcx(SECTION_RVA + versionAt);
  code.push(0x41, 0xb8, ...imm32(version.length)); // mov r8d, len
  code.push(0x83, 0xf8, 0x6c); // cmp eax, 'l'
  code.push(0x75, 0x0d); // jne W
  leaRcx(SECTION_RVA + listingAt);
  code.push(0x41, 0xb8, ...imm32(listing.length)); // mov r8d, len
  code.push(0x48, 0x89, 0x4c, 0x24, 0x30); // W: mov [rsp+0x30], rcx
  code.push(0x4c, 0x89, 0x44, 0x24, 0x38); // mov [rsp+0x38], r8
  code.push(0xb9, 0xf5, 0xff, 0xff, 0xff); // mov ecx, -11 (STD_OUTPUT_HANDLE)
  callIat("GetStdHandle");
  code.push(0x48, 0x89, 0xc1); // mov rcx, rax
  code.push(0x48, 0x8b, 0x54, 0x24, 0x30); // mov rdx, [rsp+0x30]
  code.push(0x4c, 0x8b, 0x44, 0x24, 0x38); // mov r8, [rsp+0x38]
  code.push(0x4c, 0x8d, 0x4c, 0x24, 0x28); // lea r9, [rsp+0x28]
  code.push(0x48, 0xc7, 0x44, 0x24, 0x20, 0x00, 0x00, 0x00, 0x00); // mov qword [rsp+0x20], 0
  callIat("WriteFile");
  code.push(0x31, 0xc9); // xor ecx, ecx
  callIat("ExitProcess");
  code.push(0xcc); // int3 (never reached)
  assert.ok(code.length <= IMPORT_DIR, "code fits before the import directory");
  Buffer.from(code).copy(section, 0);

  // Imports: one descriptor plus the null terminator, ILT and IAT naming each function.
  section.writeUInt32LE(SECTION_RVA + ILT, IMPORT_DIR);
  section.writeUInt32LE(SECTION_RVA + DLL, IMPORT_DIR + 12);
  section.writeUInt32LE(SECTION_RVA + IAT, IMPORT_DIR + 16);
  let nameAt = NAMES;
  functions.forEach((name, index) => {
    section.writeBigUInt64LE(BigInt(SECTION_RVA + nameAt), ILT + 8 * index);
    section.writeBigUInt64LE(BigInt(SECTION_RVA + nameAt), IAT + 8 * index);
    section.write(name, nameAt + 2, "ascii");
    nameAt += 2 + name.length + 1;
    nameAt += nameAt % 2;
  });
  assert.ok(nameAt <= DLL, "hint/name entries fit");
  section.write("kernel32.dll", DLL, "ascii");
  version.copy(section, versionAt);
  listing.copy(section, listingAt);

  const image = Buffer.alloc(RAW + rawSize);
  image.write("MZ", 0, "ascii");
  image.writeUInt32LE(0x40, 0x3c);
  image.write("PE\0\0", 0x40, "latin1");
  const coff = 0x44;
  image.writeUInt16LE(0x8664, coff); // AMD64
  image.writeUInt16LE(1, coff + 2); // one section
  image.writeUInt16LE(0xf0, coff + 16); // optional header size
  image.writeUInt16LE(0x0023, coff + 18); // relocs stripped | executable | large address aware
  const opt = 0x58;
  image.writeUInt16LE(0x20b, opt); // PE32+
  image.writeUInt32LE(rawSize, opt + 4); // size of code
  image.writeUInt32LE(SECTION_RVA, opt + 16); // entry point
  image.writeUInt32LE(SECTION_RVA, opt + 20); // base of code
  image.writeBigUInt64LE(0x1_4000_0000n, opt + 24); // image base
  image.writeUInt32LE(0x1000, opt + 32); // section alignment
  image.writeUInt32LE(0x200, opt + 36); // file alignment
  image.writeUInt16LE(6, opt + 40); // OS version
  image.writeUInt16LE(6, opt + 48); // subsystem version
  image.writeUInt32LE(SECTION_RVA + Math.ceil(sectionSize / 0x1000) * 0x1000, opt + 56); // size of image
  image.writeUInt32LE(RAW, opt + 60); // size of headers
  image.writeUInt16LE(3, opt + 68); // WINDOWS_CUI
  image.writeUInt16LE(0x8100, opt + 70); // NX compatible, terminal-server aware
  image.writeBigUInt64LE(0x10_0000n, opt + 72);
  image.writeBigUInt64LE(0x1000n, opt + 80);
  image.writeBigUInt64LE(0x10_0000n, opt + 88);
  image.writeBigUInt64LE(0x1000n, opt + 96);
  image.writeUInt32LE(16, opt + 108); // data directories
  image.writeUInt32LE(SECTION_RVA + IMPORT_DIR, opt + 112 + 8); // import directory
  image.writeUInt32LE(40, opt + 112 + 12);
  image.writeUInt32LE(SECTION_RVA + IAT, opt + 112 + 12 * 8); // import address table
  image.writeUInt32LE(8 * functions.length, opt + 112 + 12 * 8 + 4);
  const header = opt + 0xf0;
  image.write(".text", header, "ascii");
  image.writeUInt32LE(sectionSize, header + 8); // virtual size
  image.writeUInt32LE(SECTION_RVA, header + 12); // virtual address
  image.writeUInt32LE(rawSize, header + 16); // raw size
  image.writeUInt32LE(RAW, header + 20); // raw pointer
  image.writeUInt32LE(0xe000_0060, header + 36); // code | initialized data | execute | read | write
  section.copy(image, RAW);
  return image;
}

/** What the attach-mode synthetic image writes to its console before it reads input. */
export const SYNTHETIC_CLAUDE_ATTACH_BANNER = "PRG-HELD-ATTACH";

/**
 * The attach-mode variant (#912 held attach ConPTY suite): the same `l`
 * (inventory) and `n` (`--version`) behavior, and for any other command line
 * (`"<file>" attach <selector>`) an interactive console client. It writes, with
 * `WriteConsoleW`, a reverse-video VT banner, `CWD=` and its current directory,
 * `PWD=` and its `PWD` environment value, and `READY`, then reads console input
 * with `ReadFile`: a read starting with `q` exits 7; a read starting with `e`
 * echoes its ACTUAL attach operand (the last eight characters of its command
 * line) in two four-character `WriteConsoleW` fragments with an SGR sequence
 * and an indented continuation ending in a no-break space between them (the
 * selector-guard case); a read starting with `u` echoes the same two fragments
 * with only COMBINING GRAPHEME JOINER (U+034F) between them, and one starting
 * with `v` with only the supplementary default ignorables U+E0001 and U+1D173
 * (surrogate pairs) between them, so the halves render contiguously (the
 * invisible-separator cases);
 * any other read is echoed with `WriteFile`; a failed or empty read exits 3.
 * It never writes its operand otherwise, and performs no file or network
 * access. Imports only kernel32.
 */
export function syntheticClaudeAttachImage(versionText: string, inventoryText: string): Buffer {
  const SECTION_RVA = 0x1000;
  const RAW = 0x200;
  const IMPORT_DIR = 0x400;
  const ILT = 0x430;
  const IAT = 0x480;
  const NAMES = 0x500;
  const DLL = 0x5c0;
  const DATA = 0x600;
  const functions = [
    "GetCommandLineW", "GetStdHandle", "WriteFile", "ExitProcess", "WriteConsoleW", "ReadFile", "GetCurrentDirectoryW", "GetEnvironmentVariableW",
  ];
  const wide = (text: string): Buffer => Buffer.from(text, "utf16le");
  const pieces: Array<[string, Buffer]> = [
    ["version", Buffer.from(versionText, "utf8")],
    ["listing", Buffer.from(inventoryText, "utf8")],
    ["banner", wide(`\u001b[7m${SYNTHETIC_CLAUDE_ATTACH_BANNER}\u001b[0m\r\nCWD=`)],
    ["mid", wide("\r\nPWD=")],
    ["ready", wide("\r\nREADY\r\n")],
    ["pwdName", wide("PWD\u0000")],
    ["echoPrefix", wide("\r\nERR unknown attach target ")],
    ["sgrBold", wide("\u001b[1m\r\n   \u00a0")],
    ["echoSuffix", wide("\u001b[0m\r\n")],
    ["graphemeJoiner", wide("\u034f")],
    ["supplementaryIgnorables", wide("\u{e0001}\u{1d173}")],
  ];
  /** Echo commands: the first input byte and the separator piece written between the two operand fragments. */
  const echoes: ReadonlyArray<readonly [number, string]> = [[0x65, "sgrBold"], [0x75, "graphemeJoiner"], [0x76, "supplementaryIgnorables"]];
  const offsets = new Map<string, number>();
  let cursor = DATA;
  for (const [name, bytes] of pieces) {
    cursor += cursor % 2;
    offsets.set(name, cursor);
    cursor += bytes.length;
  }
  const align = (value: number, to: number): number => Math.ceil(value / to) * to;
  const CWD_BUF = align(cursor, 16);
  const PWD_BUF = CWD_BUF + 520;
  const IN_BUF = PWD_BUF + 520;
  const sectionSize = IN_BUF + 256;
  const rawSize = align(sectionSize, 0x200);
  const section = Buffer.alloc(rawSize);
  const rva = (offset: number): number => SECTION_RVA + offset;
  const lengthOf = (name: string): number => pieces.find(([key]) => key === name)![1].length;
  const iatSlot = (name: string): number => SECTION_RVA + IAT + 8 * functions.indexOf(name);

  const code: number[] = [];
  const at = (): number => SECTION_RVA + code.length;
  const le32 = (value: number, signed = false): number[] => {
    const bytes = Buffer.alloc(4);
    if (signed) bytes.writeInt32LE(value); else bytes.writeUInt32LE(value);
    return [...bytes];
  };
  const rel32 = (target: number, instructionEnd: number): number[] => le32(target - instructionEnd, true);
  const labels = new Map<string, number>();
  const fixups: Array<{ at: number; label: string }> = [];
  const label = (name: string): void => { labels.set(name, code.length); };
  const jump = (opcode: number[], name: string): void => { code.push(...opcode, 0, 0, 0, 0); fixups.push({ at: code.length - 4, label: name }); };
  const callIat = (name: string): void => { code.push(0xff, 0x15, ...rel32(iatSlot(name), at() + 6)); };
  const leaRcx = (offset: number): void => { code.push(0x48, 0x8d, 0x0d, ...rel32(rva(offset), at() + 7)); };
  const leaRdx = (offset: number): void => { code.push(0x48, 0x8d, 0x15, ...rel32(rva(offset), at() + 7)); };
  const zeroArg5 = (): void => { code.push(0x48, 0xc7, 0x44, 0x24, 0x20, 0x00, 0x00, 0x00, 0x00); };
  /** `fn(handle at [rsp+0x30], buffer, r8d already set, &count at [rsp+0x48], 0)`. */
  const writeOut = (fn: "WriteFile" | "WriteConsoleW", offset: number): void => {
    code.push(0x48, 0x8b, 0x4c, 0x24, 0x30); // mov rcx, [rsp+0x30]
    leaRdx(offset);
    code.push(0x4c, 0x8d, 0x4c, 0x24, 0x48); // lea r9, [rsp+0x48]
    zeroArg5();
    callIat(fn);
  };
  const writeConst = (fn: "WriteFile" | "WriteConsoleW", name: string): void => {
    code.push(0x41, 0xb8, ...le32(fn === "WriteConsoleW" ? lengthOf(name) / 2 : lengthOf(name))); // mov r8d, count
    writeOut(fn, offsets.get(name)!);
  };
  const exit = (status: number): void => { code.push(0xb9, ...le32(status)); callIat("ExitProcess"); };

  code.push(0x48, 0x83, 0xec, 0x68); // sub rsp, 0x68
  callIat("GetCommandLineW");
  code.push(0x48, 0x89, 0xc2); // mov rdx, rax
  code.push(0x66, 0x83, 0x3a, 0x00); // L: cmp word [rdx], 0
  code.push(0x74, 0x06); // je E
  code.push(0x48, 0x83, 0xc2, 0x02); // add rdx, 2
  code.push(0xeb, 0xf4); // jmp L
  code.push(0x0f, 0xb7, 0x42, 0xfe); // E: movzx eax, word [rdx-2]
  code.push(0x48, 0x89, 0x44, 0x24, 0x40); // mov [rsp+0x40], rax
  code.push(0x48, 0x89, 0x54, 0x24, 0x50); // mov [rsp+0x50], rdx (the command line's terminating NUL)
  code.push(0xb9, ...le32(0xffff_fff5)); // mov ecx, STD_OUTPUT_HANDLE
  callIat("GetStdHandle");
  code.push(0x48, 0x89, 0x44, 0x24, 0x30); // mov [rsp+0x30], rax
  code.push(0x48, 0x8b, 0x44, 0x24, 0x40); // mov rax, [rsp+0x40]
  code.push(0x83, 0xf8, 0x6c); // cmp eax, 'l'
  jump([0x0f, 0x85], "notListing");
  writeConst("WriteFile", "listing");
  exit(0);
  label("notListing");
  code.push(0x48, 0x8b, 0x44, 0x24, 0x40); // mov rax, [rsp+0x40]
  code.push(0x83, 0xf8, 0x6e); // cmp eax, 'n'
  jump([0x0f, 0x85], "attach");
  writeConst("WriteFile", "version");
  exit(0);
  label("attach");
  code.push(0xb9, ...le32(0xffff_fff6)); // mov ecx, STD_INPUT_HANDLE
  callIat("GetStdHandle");
  code.push(0x48, 0x89, 0x44, 0x24, 0x38); // mov [rsp+0x38], rax
  writeConst("WriteConsoleW", "banner");
  code.push(0xb9, ...le32(260)); // mov ecx, 260
  leaRdx(CWD_BUF);
  callIat("GetCurrentDirectoryW");
  code.push(0x3d, ...le32(260)); // cmp eax, 260
  jump([0x0f, 0x83], "afterCwd"); // jae: too long or failed oddly
  code.push(0x41, 0x89, 0xc0); // mov r8d, eax
  writeOut("WriteConsoleW", CWD_BUF);
  label("afterCwd");
  writeConst("WriteConsoleW", "mid");
  leaRcx(offsets.get("pwdName")!);
  leaRdx(PWD_BUF);
  code.push(0x41, 0xb8, ...le32(260)); // mov r8d, 260
  callIat("GetEnvironmentVariableW");
  code.push(0x3d, ...le32(260)); // cmp eax, 260
  jump([0x0f, 0x83], "afterPwd");
  code.push(0x41, 0x89, 0xc0); // mov r8d, eax
  writeOut("WriteConsoleW", PWD_BUF);
  label("afterPwd");
  writeConst("WriteConsoleW", "ready");
  label("loop");
  code.push(0x48, 0x8b, 0x4c, 0x24, 0x38); // mov rcx, [rsp+0x38]
  leaRdx(IN_BUF);
  code.push(0x41, 0xb8, ...le32(256)); // mov r8d, 256
  code.push(0x4c, 0x8d, 0x4c, 0x24, 0x28); // lea r9, [rsp+0x28]
  zeroArg5();
  callIat("ReadFile");
  code.push(0x85, 0xc0); // test eax, eax
  jump([0x0f, 0x84], "fail");
  code.push(0x8b, 0x44, 0x24, 0x28); // mov eax, [rsp+0x28]
  code.push(0x85, 0xc0); // test eax, eax
  jump([0x0f, 0x84], "fail");
  code.push(0x0f, 0xb6, 0x0d, ...rel32(rva(IN_BUF), at() + 7)); // movzx ecx, byte [IN_BUF]
  code.push(0x83, 0xf9, 0x71); // cmp ecx, 'q'
  jump([0x0f, 0x84], "quit");
  for (const [first, separator] of echoes) {
    code.push(0x83, 0xf9, first); // cmp ecx, first
    jump([0x0f, 0x84], `echo-${separator}`);
  }
  code.push(0x44, 0x8b, 0x44, 0x24, 0x28); // mov r8d, [rsp+0x28]
  writeOut("WriteFile", IN_BUF);
  jump([0xe9], "loop");
  for (const [, separator] of echoes) {
    label(`echo-${separator}`);
    code.push(0x48, 0x8d, 0x05, ...rel32(rva(offsets.get(separator)!), at() + 7)); // lea rax, [separator]
    code.push(0x48, 0x89, 0x44, 0x24, 0x58); // mov [rsp+0x58], rax
    code.push(0xc7, 0x44, 0x24, 0x60, ...le32(lengthOf(separator) / 2)); // mov dword [rsp+0x60], UTF-16 count
    jump([0xe9], "echoOperand");
  }
  label("echoOperand");
  writeConst("WriteConsoleW", "echoPrefix");
  /** One four-character operand fragment, `back` bytes before the command line's terminating NUL. */
  const fragment = (back: number): void => {
    code.push(0x48, 0x8b, 0x4c, 0x24, 0x30); // mov rcx, [rsp+0x30]
    code.push(0x48, 0x8b, 0x54, 0x24, 0x50); // mov rdx, [rsp+0x50]
    code.push(0x48, 0x83, 0xea, back); // sub rdx, back (four UTF-16 characters per fragment)
    code.push(0x41, 0xb8, ...le32(4)); // mov r8d, 4
    code.push(0x4c, 0x8d, 0x4c, 0x24, 0x48); // lea r9, [rsp+0x48]
    zeroArg5();
    callIat("WriteConsoleW");
  };
  fragment(16);
  code.push(0x48, 0x8b, 0x4c, 0x24, 0x30); // mov rcx, [rsp+0x30]
  code.push(0x48, 0x8b, 0x54, 0x24, 0x58); // mov rdx, [rsp+0x58] (the separator)
  code.push(0x44, 0x8b, 0x44, 0x24, 0x60); // mov r8d, [rsp+0x60]
  code.push(0x4c, 0x8d, 0x4c, 0x24, 0x48); // lea r9, [rsp+0x48]
  zeroArg5();
  callIat("WriteConsoleW");
  fragment(8);
  writeConst("WriteConsoleW", "echoSuffix");
  jump([0xe9], "loop");
  label("quit");
  exit(7);
  label("fail");
  exit(3);
  code.push(0xcc);
  for (const fixup of fixups) {
    const target = labels.get(fixup.label);
    assert.ok(target !== undefined, `label ${fixup.label}`);
    Buffer.from(le32(target - (fixup.at + 4), true)).forEach((byte, index) => { code[fixup.at + index] = byte; });
  }
  assert.ok(code.length <= IMPORT_DIR, "code fits before the import directory");
  Buffer.from(code).copy(section, 0);

  section.writeUInt32LE(SECTION_RVA + ILT, IMPORT_DIR);
  section.writeUInt32LE(SECTION_RVA + DLL, IMPORT_DIR + 12);
  section.writeUInt32LE(SECTION_RVA + IAT, IMPORT_DIR + 16);
  let nameAt = NAMES;
  functions.forEach((name, index) => {
    section.writeBigUInt64LE(BigInt(SECTION_RVA + nameAt), ILT + 8 * index);
    section.writeBigUInt64LE(BigInt(SECTION_RVA + nameAt), IAT + 8 * index);
    section.write(name, nameAt + 2, "ascii");
    nameAt += 2 + name.length + 1;
    nameAt += nameAt % 2;
  });
  assert.ok(nameAt <= DLL, "hint/name entries fit");
  assert.ok(ILT + 8 * (functions.length + 1) <= IAT && IAT + 8 * (functions.length + 1) <= NAMES, "thunk tables fit");
  section.write("kernel32.dll", DLL, "ascii");
  for (const [name, bytes] of pieces) bytes.copy(section, offsets.get(name)!);

  const image = Buffer.alloc(RAW + rawSize);
  image.write("MZ", 0, "ascii");
  image.writeUInt32LE(0x40, 0x3c);
  image.write("PE\0\0", 0x40, "latin1");
  const coff = 0x44;
  image.writeUInt16LE(0x8664, coff);
  image.writeUInt16LE(1, coff + 2);
  image.writeUInt16LE(0xf0, coff + 16);
  image.writeUInt16LE(0x0023, coff + 18);
  const opt = 0x58;
  image.writeUInt16LE(0x20b, opt);
  image.writeUInt32LE(rawSize, opt + 4);
  image.writeUInt32LE(SECTION_RVA, opt + 16);
  image.writeUInt32LE(SECTION_RVA, opt + 20);
  image.writeBigUInt64LE(0x1_4000_0000n, opt + 24);
  image.writeUInt32LE(0x1000, opt + 32);
  image.writeUInt32LE(0x200, opt + 36);
  image.writeUInt16LE(6, opt + 40);
  image.writeUInt16LE(6, opt + 48);
  image.writeUInt32LE(SECTION_RVA + align(sectionSize, 0x1000), opt + 56);
  image.writeUInt32LE(RAW, opt + 60);
  image.writeUInt16LE(3, opt + 68);
  image.writeUInt16LE(0x8100, opt + 70);
  image.writeBigUInt64LE(0x10_0000n, opt + 72);
  image.writeBigUInt64LE(0x1000n, opt + 80);
  image.writeBigUInt64LE(0x10_0000n, opt + 88);
  image.writeBigUInt64LE(0x1000n, opt + 96);
  image.writeUInt32LE(16, opt + 108);
  image.writeUInt32LE(SECTION_RVA + IMPORT_DIR, opt + 112 + 8);
  image.writeUInt32LE(40, opt + 112 + 12);
  image.writeUInt32LE(SECTION_RVA + IAT, opt + 112 + 12 * 8);
  image.writeUInt32LE(8 * functions.length, opt + 112 + 12 * 8 + 4);
  const header = opt + 0xf0;
  image.write(".text", header, "ascii");
  image.writeUInt32LE(sectionSize, header + 8);
  image.writeUInt32LE(SECTION_RVA, header + 12);
  image.writeUInt32LE(rawSize, header + 16);
  image.writeUInt32LE(RAW, header + 20);
  image.writeUInt32LE(0xe000_0060, header + 36);
  section.copy(image, RAW);
  return image;
}
