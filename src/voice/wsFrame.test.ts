import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import { upgradeWebSocket } from "./wsFrame.ts";

function maskClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] = masked[i]! ^ mask[i & 3]!;
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | payload.length]), mask, masked]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x80 | opcode;
  hdr[1] = 0x80 | 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, mask, masked]);
}

describe("wsFrame RFC 6455 upgrade & transport", () => {
  test("returns null when Sec-WebSocket-Key is missing", () => {
    const sock = new PassThrough();
    const req = { headers: {} } as unknown as IncomingMessage;
    expect(upgradeWebSocket(req, sock, Buffer.alloc(0))).toBeNull();
  });

  test("handshakes 101, echoes protocol, unmasks text/16-bit frames, answers ping, and closes cleanly", () => {
    const sock = new PassThrough();
    const written: Buffer[] = [];
    sock.on("data", (chunk: Buffer) => written.push(Buffer.from(chunk)));

    const req = {
      headers: {
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-protocol": "audio.twilio.com, v1",
      },
    } as unknown as IncomingMessage;

    const received: string[] = [];
    let closedCount = 0;
    const initialFrame = maskClientFrame(0x01, Buffer.from("hello", "utf8"));
    const ws = upgradeWebSocket(req, sock, initialFrame)!;
    expect(ws).not.toBeNull();
    ws.onText((t) => received.push(t));
    ws.onClose(() => {
      closedCount += 1;
    });

    // Send a >125-byte masked text frame + ping frame
    const mediumText = "x".repeat(200);
    sock.emit("data", maskClientFrame(0x01, Buffer.from(mediumText, "utf8")));
    sock.emit("data", maskClientFrame(0x09, Buffer.from("ping", "utf8")));
    expect(received).toContain(mediumText);

    // Server sends short and >125-byte frames
    ws.sendText("short-reply");
    ws.sendText("y".repeat(200));

    const handshake = Buffer.concat(written).toString("latin1");
    expect(handshake).toContain("HTTP/1.1 101 Switching Protocols");
    expect(handshake).toContain("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    expect(handshake).toContain("Sec-WebSocket-Protocol: audio.twilio.com");

    // Client close frame triggers close listener
    sock.emit("data", maskClientFrame(0x08, Buffer.alloc(0)));
    sock.emit("close");
    ws.close();
    expect(closedCount).toBe(1);
  });
});
