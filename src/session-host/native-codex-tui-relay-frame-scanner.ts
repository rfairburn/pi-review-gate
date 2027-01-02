/**
 * #796: read-only RFC6455 frame following for one direction of a relayed
 * connection. It owns only framing state (a part-read header, frame, or
 * fragmented message) and knows nothing about JSON-RPC, sockets, or forwarding.
 */

import { isUtf8 } from "node:buffer";
import type { NativeCodexTuiRelayMetadataUnavailableReason } from "./native-codex-tui-relay-metadata";

interface ScannedFrame {
  readonly opcode: number;
  readonly fin: boolean;
  readonly masked: boolean;
  readonly maskKey: Buffer | null;
  readonly length: number;
}

/**
 * Read-only RFC6455 frame scanner for ONE direction. It never mutates, buffers
 * for retransmission, or re-encodes anything: it walks the bytes it is handed,
 * accounts for every frame, and hands the projector the payload of a complete
 * uncompressed data message.
 *
 * When the stream is compressed, structurally invalid, or a message exceeds the
 * metadata read budget, the scanner withdraws metadata (per message or for the
 * whole direction) and stops parsing. The caller keeps copying bytes either way.
 */
export class WebSocketFrameScanner {
  readonly #expectMasked: boolean;
  readonly #budgetBytes: number;
  /**
   * The decoded message, plus a LAZY check that the original bytes were a
   * well-formed WebSocket text message (text opcode, shortest valid length
   * coding on every data fragment, valid UTF-8). Decoding
   * replaces invalid sequences with U+FFFD, so only the #682 handshake proof,
   * which must not attribute a malformed frame, asks for it.
   */
  readonly #onMessage: (text: string, isWellFormedText: () => boolean) => void;
  readonly #onUnavailable: (
    scope: "connection" | "message",
    reason: NativeCodexTuiRelayMetadataUnavailableReason,
  ) => void;

  readonly #header = Buffer.alloc(14);
  #headerLength = 0;
  #frame: ScannedFrame | null = null;
  #frameRead = 0;
  #maskPosition = 0;
  #activeOpcode = 0;
  #messageChunks: Buffer[] = [];
  #messageBytes = 0;
  #messageDropped = false;
  /**
   * #682 proof only: some data frame of the current message used a longer
   * length coding than RFC 6455 requires. Forwarding and legacy metadata
   * ignore it; the handshake proof refuses such a message.
   */
  #messageNonMinimalLength = false;
  #disabled = false;
  /** Close completeness only: a complete WebSocket Close control frame was scanned. */
  #closeFrameSeen = false;

  constructor(
    expectMasked: boolean,
    budgetBytes: number,
    onMessage: (text: string, isWellFormedText: () => boolean) => void,
    onUnavailable: (
      scope: "connection" | "message",
      reason: NativeCodexTuiRelayMetadataUnavailableReason,
    ) => void,
  ) {
    this.#expectMasked = expectMasked;
    this.#budgetBytes = budgetBytes;
    this.#onMessage = onMessage;
    this.#onUnavailable = onUnavailable;
  }

  /** Close completeness only: whether this direction already sent its WebSocket Close frame. */
  closeFrameSeen(): boolean {
    return this.#closeFrameSeen;
  }

  /** Close completeness only: still projecting, and no frame or message is part-read. */
  atFrameBoundary(): boolean {
    return !this.#disabled && this.#headerLength === 0 && this.#frame === null && this.#activeOpcode === 0;
  }

  /** Stop projecting; the caller keeps copying bytes unchanged. */
  disable(): void {
    this.#reset();
    this.#disabled = true;
  }

  observe(chunk: Buffer): void {
    if (this.#disabled) return;
    let position = 0;
    while (position < chunk.length) {
      let frame = this.#frame;
      if (frame === null) {
        this.#header[this.#headerLength] = chunk[position];
        this.#headerLength += 1;
        position += 1;
        if (this.#headerLength < 2) continue;
        const lengthFlag = this.#header[1] & 0x7f;
        const masked = (this.#header[1] & 0x80) !== 0;
        const extended = lengthFlag === 126 ? 2 : lengthFlag === 127 ? 8 : 0;
        const required = 2 + extended + (masked ? 4 : 0);
        if (this.#headerLength < required) continue;
        frame = this.#decodeFrame(extended, masked);
        if (this.#disabled) return;
        this.#frame = frame;
        if (frame === null) continue;
      }

      const take = Math.min(frame.length - this.#frameRead, chunk.length - position);
      if (take <= 0) continue;
      // Only data and continuation frames carry message bytes. RFC6455 permits
      // ping/pong/close between fragments, and a control-frame payload must
      // never join the reconstructed message.
      if (this.#activeOpcode !== 0 && frame.opcode <= 0x02 && !this.#messageDropped) {
        const copy = Buffer.from(chunk.subarray(position, position + take));
        const maskKey = frame.maskKey;
        if (frame.masked && maskKey !== null) {
          for (let index = 0; index < copy.length; index += 1) {
            copy[index] ^= maskKey[(this.#maskPosition + index) & 0x03];
          }
          this.#maskPosition = (this.#maskPosition + copy.length) & 0x03;
        }
        this.#messageChunks.push(copy);
        this.#messageBytes += copy.length;
        if (this.#messageBytes > this.#budgetBytes) {
          this.#messageDropped = true;
          this.#messageChunks = [];
          this.#messageBytes = 0;
          this.#onUnavailable("message", "message-oversize");
        }
      }
      this.#frameRead += take;
      position += take;
      if (this.#frameRead >= frame.length) {
        this.#frame = null;
        this.#headerLength = 0;
        this.#completeFrame(frame);
      }
    }
  }

  /** Decode one complete frame header; returns the frame to stream, or null. */
  #decodeFrame(extended: number, masked: boolean): ScannedFrame | null {
    const header = this.#header;
    const first = header[0];
    const opcode = first & 0x0f;
    const fin = (first & 0x80) !== 0;

    if ((first & 0x70) !== 0) {
      // A stateful compressed stream is copied untouched and never decoded here.
      this.#withdrawConnection("compressed-stream");
      return null;
    }
    if (masked !== this.#expectMasked) {
      this.#withdrawConnection("frame-protocol-invalid");
      return null;
    }
    if (!(opcode <= 0x02 || (opcode >= 0x08 && opcode <= 0x0b))) {
      this.#withdrawConnection("frame-protocol-invalid");
      return null;
    }

    let length: number;
    if (extended === 0) {
      length = header[1] & 0x7f;
    } else if (extended === 2) {
      length = ((header[2] << 8) | header[3]) >>> 0;
    } else {
      if (header[2] >= 0x80) {
        this.#withdrawConnection("frame-protocol-invalid");
        return null;
      }
      length = 0;
      for (let index = 2; index < 10; index += 1) length = length * 256 + header[index];
      if (!Number.isSafeInteger(length)) {
        this.#withdrawConnection("frame-protocol-invalid");
        return null;
      }
    }

    // Control frames are never fragmented, and a data frame must continue an
    // existing message or start a new one, never both.
    if (opcode >= 0x08 && (!fin || length > 125)) {
      this.#withdrawConnection("frame-protocol-invalid");
      return null;
    }
    if (opcode === 0x00 && this.#activeOpcode === 0) {
      this.#withdrawConnection("frame-protocol-invalid");
      return null;
    }
    if ((opcode === 0x01 || opcode === 0x02) && this.#activeOpcode !== 0) {
      this.#withdrawConnection("frame-protocol-invalid");
      return null;
    }

    const maskKey = masked ? Buffer.from(header.subarray(2 + extended, 2 + extended + 4)) : null;
    this.#headerLength = 0;
    this.#frameRead = 0;
    this.#maskPosition = 0;

    // #682: the shortest valid length coding, tracked across every data
    // fragment of the message (a 16-bit length under 126, or a 64-bit length
    // under 65536, is not the shortest coding).
    const nonMinimalLength = (extended === 2 && length < 126) || (extended === 8 && length < 65_536);
    if (opcode === 0x00 && nonMinimalLength) this.#messageNonMinimalLength = true;

    if (opcode === 0x01 || opcode === 0x02) {
      this.#activeOpcode = opcode;
      this.#messageNonMinimalLength = nonMinimalLength;
      this.#messageChunks = [];
      this.#messageBytes = 0;
      this.#messageDropped = false;
      if (length > this.#budgetBytes) {
        this.#messageDropped = true;
        this.#onUnavailable("message", "message-oversize");
      }
    }

    const frame: ScannedFrame = { opcode, fin, masked, maskKey, length };
    if (length === 0) {
      // Nothing to stream: this frame is already complete.
      this.#completeFrame(frame);
      return null;
    }
    return frame;
  }

  #completeFrame(frame: ScannedFrame): void {
    if (frame.opcode === 0x08) this.#closeFrameSeen = true;
    if (frame.opcode > 0x02) return; // Control frames carry no projected metadata.
    if (!frame.fin) return;

    const chunks = this.#messageChunks;
    const dropped = this.#messageDropped;
    const opcode = this.#activeOpcode;
    const minimalLength = !this.#messageNonMinimalLength;
    this.#messageChunks = [];
    this.#messageBytes = 0;
    this.#messageDropped = false;
    this.#messageNonMinimalLength = false;
    this.#activeOpcode = 0;
    if (dropped) return;
    const payload = Buffer.concat(chunks);
    this.#onMessage(payload.toString("utf8"), () => opcode === 0x01 && minimalLength && isUtf8(payload));
  }

  #reset(): void {
    this.#headerLength = 0;
    this.#frame = null;
    this.#frameRead = 0;
    this.#maskPosition = 0;
    this.#activeOpcode = 0;
    this.#messageChunks = [];
    this.#messageBytes = 0;
    this.#messageDropped = false;
    this.#messageNonMinimalLength = false;
  }

  #withdrawConnection(reason: NativeCodexTuiRelayMetadataUnavailableReason): void {
    this.#reset();
    this.#disabled = true;
    this.#onUnavailable("connection", reason);
  }
}
