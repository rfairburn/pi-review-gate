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
