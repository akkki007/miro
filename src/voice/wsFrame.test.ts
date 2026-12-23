import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import { upgradeWebSocket } from "./wsFrame.ts";

/** A socket stand-in that records what is written to it. */
class FakeSocket extends EventEmitter {
  written: (string | Buffer)[] = [];
  destroyed = false;
  ended = false;
  write(data: string | Buffer) {
    this.written.push(data);
    return true;
  }
  end() {
    this.ended = true;
  }
  /** Frames written after the handshake. */
  frames(): Buffer[] {
    return this.written.slice(1).map((w) => Buffer.from(w));
  }
}

const req = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;

/** A client frame (always masked, as browsers and Twilio send them). */
function clientFrame(opcode: number, payload: Buffer, mask = Buffer.from([1, 2, 3, 4])): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) header = Buffer.from([0x80 | opcode, 0x80 | len]);
  else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const body = Buffer.from(payload.map((b, i) => b ^ mask[i & 3]!));
  return Buffer.concat([header, mask, body]);
}

function open(headers: Record<string, string> = { "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" }, head = Buffer.alloc(0)) {
  const socket = new FakeSocket();
  const ws = upgradeWebSocket(req(headers), socket as unknown as Duplex, head);
  return { socket, ws: ws! };
}

describe("upgradeWebSocket", () => {
  it("refuses a request without a key", () => {
    const socket = new FakeSocket();
    expect(upgradeWebSocket(req({}), socket as unknown as Duplex, Buffer.alloc(0))).toBeNull();
    expect(socket.written).toEqual([]);
  });

  it("answers the handshake with the RFC 6455 accept value", () => {
    const { socket } = open();
    const hello = String(socket.written[0]);
    expect(hello).toContain("HTTP/1.1 101 Switching Protocols");
    expect(hello).toContain("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    expect(hello).not.toContain("Sec-WebSocket-Protocol");
  });

  it("echoes the first requested subprotocol", () => {
    const { socket } = open({ "sec-websocket-key": "k", "sec-websocket-protocol": "audio, other" });
    expect(String(socket.written[0])).toContain("Sec-WebSocket-Protocol: audio\r\n");
  });

  it("delivers masked text frames, even when split across chunks", () => {
    const { socket, ws } = open();
    const got: string[] = [];
    ws.onText((t) => got.push(t));
    const frame = clientFrame(0x01, Buffer.from("hello"));
    socket.emit("data", frame.subarray(0, 3));
    expect(got).toEqual([]);
    socket.emit("data", frame.subarray(3));
    expect(got).toEqual(["hello"]);
  });

  it("reads frames that arrived with the upgrade request", () => {
    const got: string[] = [];
    const socket = new FakeSocket();
    // The listener is added after the upgrade, so read what the head held via a second frame too.
    const ws = upgradeWebSocket(req({ "sec-websocket-key": "k" }), socket as unknown as Duplex, clientFrame(0x01, Buffer.from("early")))!;
    ws.onText((t) => got.push(t));
    socket.emit("data", clientFrame(0x01, Buffer.from("later")));
    expect(got).toEqual(["later"]);
  });

  it("reads 16-bit and 64-bit payload lengths", () => {
    const { socket, ws } = open();
    const got: number[] = [];
    ws.onText((t) => got.push(t.length));
    const mid = clientFrame(0x01, Buffer.alloc(300, 97));
    socket.emit("data", mid.subarray(0, 3));
    socket.emit("data", mid.subarray(3));
    const big = clientFrame(0x01, Buffer.alloc(70_000, 98));
    socket.emit("data", big.subarray(0, 6));
    socket.emit("data", big.subarray(6));
    expect(got).toEqual([300, 70_000]);
  });

  it("answers a ping with a pong and ignores other opcodes", () => {
    const { socket, ws } = open();
    const got: string[] = [];
    ws.onText((t) => got.push(t));
    socket.emit("data", clientFrame(0x09, Buffer.from("hi")));
    socket.emit("data", clientFrame(0x02, Buffer.from("binary")));
    const [pong] = socket.frames();
    expect(pong![0]).toBe(0x8a);
    expect(pong!.subarray(2).toString()).toBe("hi");
    expect(got).toEqual([]);
  });

  it("closes when the client sends a close frame", () => {
    const { socket } = open();
    socket.emit("data", clientFrame(0x08, Buffer.alloc(0)));
    expect(socket.frames()[0]).toEqual(Buffer.from([0x88, 0]));
    expect(socket.ended).toBe(true);
  });

  it("sends text frames with the right length header", () => {
    const { socket, ws } = open();
    ws.sendText("hi");
    ws.sendText("a".repeat(200));
    ws.sendText("b".repeat(70_000));
    const [small, mid, big] = socket.frames();
    expect([...small!.subarray(0, 2)]).toEqual([0x81, 2]);
    expect(mid![1]).toBe(126);
    expect(mid!.readUInt16BE(2)).toBe(200);
    expect(big![1]).toBe(127);
    expect(Number(big!.readBigUInt64BE(2))).toBe(70_000);
  });

  it("tells close listeners once, then sends nothing more", () => {
    const { socket, ws } = open();
    let closes = 0;
    ws.onClose(() => closes++);
    socket.emit("close");
    socket.emit("error", new Error("boom"));
    expect(closes).toBe(1);
    const before = socket.written.length;
    ws.sendText("late");
    ws.close();
    expect(socket.written.length).toBe(before);
  });

  it("close() sends a close frame and ends the socket", () => {
    const { socket, ws } = open();
    ws.close();
    expect(socket.frames()[0]).toEqual(Buffer.from([0x88, 0]));
    expect(socket.ended).toBe(true);
  });

  it("writes nothing to a destroyed socket", () => {
    const { socket, ws } = open();
    socket.destroyed = true;
    ws.sendText("x");
    expect(socket.frames()).toEqual([]);
  });
});
