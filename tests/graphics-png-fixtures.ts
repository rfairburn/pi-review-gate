import { deflateSync } from "node:zlib";

/**
 * Synthetic Base64 PNG fixtures at the session-host graphics payload caps.
 *
 * Both graphics validators cap one encoded image at 4 MiB Base64 characters
 * (`MAX_GRAPHICS_BASE64_BYTES` in frame-writer, `MAX_IMAGE_BASE64_BYTES` in
 * kitty-graphics), which decodes to exactly 3 MiB. These helpers build
 * well-formed payloads that sit exactly on that cap so a validator's syntax
 * check — not its length bound — decides the outcome.
 */

/** The shared 4 MiB-character Base64 payload cap. */
export const GRAPHICS_BASE64_CAP_CHARS = 4 * 1024 * 1024;

/** The decoded byte count an exactly cap-length payload carries. */
export const GRAPHICS_BASE64_CAP_DECODED_BYTES = 3 * 1024 * 1024;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngCrc32(input: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of input) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit += 1) {
			crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const typeBytes = Buffer.from(type, "ascii");
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(pngCrc32(Buffer.concat([typeBytes, data])));
	return Buffer.concat([length, typeBytes, data, crc]);
}

/**
 * A well-formed 8-bit RGBA PNG whose canonical Base64 encoding is exactly
 * `base64Chars` characters, i.e. `base64Chars * 3 / 4` decoded bytes.
 *
 * The IDAT is a real (uncompressed, stored-block) zlib stream of the image's
 * raw scanlines, so every chunk carries a correct CRC and the file is a valid
 * PNG. A `tEXt` chunk between IHDR and IDAT absorbs the remaining bytes, which
 * is what lets the encoded length land exactly on a requested cap.
 */
export function pngBase64OfExactCharLength(
	base64Chars: number,
	widthPx: number,
	heightPx: number,
	seed: number,
): string {
	if (base64Chars % 4 !== 0 || !Number.isInteger(base64Chars) || base64Chars <= 0) {
		throw new Error(`base64Chars must be a positive multiple of four, got ${base64Chars}`);
	}
	const decodedBytes = base64Chars * 3 / 4;
	const stride = widthPx * 4 + 1;
	const raw = Buffer.alloc(heightPx * stride);
	let random = seed >>> 0 || 1;
	for (let row = 0; row < heightPx; row += 1) {
		raw[row * stride] = 0; // no per-row filter
		for (let column = 1; column < stride; column += 1) {
			random ^= random << 13;
			random ^= random >>> 17;
			random ^= random << 5;
			raw[row * stride + column] = random & 0xff;
		}
	}
	const idat = deflateSync(raw, { level: 0 });
	const header = Buffer.alloc(13);
	header.writeUInt32BE(widthPx, 0);
	header.writeUInt32BE(heightPx, 4);
	header[8] = 8; // bit depth
	header[9] = 6; // truecolour with alpha
	header[10] = 0;
	header[11] = 0;
	header[12] = 0;
	const keyword = Buffer.concat([Buffer.from("Comment", "ascii"), Buffer.from([0])]);
	const fixedBytes = PNG_SIGNATURE.length + (12 + 13) + (12 + idat.length) + 12;
	const padding = decodedBytes - fixedBytes - 12 - keyword.length;
	if (padding < 0) {
		throw new Error(`${widthPx}x${heightPx} encodes past the requested ${base64Chars}-character fixture`);
	}
	const text = Buffer.concat([keyword, Buffer.alloc(padding, 0x20)]);
	return Buffer.concat([
		PNG_SIGNATURE,
		pngChunk("IHDR", header),
		pngChunk("tEXt", text),
		pngChunk("IDAT", idat),
		pngChunk("IEND", Buffer.alloc(0)),
	]).toString("base64");
}

/**
 * The same length with one character outside the Base64 alphabet near the end
 * of the payload: a late syntax error after a long valid run.
 */
export function withLateInvalidChar(base64: string): string {
	const index = base64.length - 8;
	return `${base64.slice(0, index)}!${base64.slice(index + 1)}`;
}

/**
 * The same length over an all-valid alphabet, with padding starting four
 * characters early instead of only in the final one or two positions.
 */
export function withMisplacedPadding(base64: string): string {
	const index = base64.length - 4;
	return `${base64.slice(0, index)}=${base64.slice(index + 1)}`;
}
