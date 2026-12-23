/**
 * Minimal RFC 6455 server-side WebSocket upgrade & text-frame transport on Node's
 * built-in `http.Server`, so Twilio Media Streams need zero extra npm packages.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export interface SimpleWs {
  sendText(text: string): void;
  close(): void;
  onText(fn: (text: string) => void): void;
  onClose(fn: () => void): void;
}

/** Upgrades an incoming HTTP request to a WebSocket connection. Returns null if invalid. */
export function upgradeWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer): SimpleWs | null {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || !key) return null;
  // RFC 6455 section 4.2.2 fixes this handshake to SHA-1. It proves the server speaks WebSocket and protects nothing.
  const accept = createHash("sha1").update(key + WS_GUID).digest("base64"); // NOSONAR: required by the protocol, not used for security
  const reqProto = req.headers["sec-websocket-protocol"];
  const protoLine =
    typeof reqProto === "string" && reqProto.trim()
      ? [`Sec-WebSocket-Protocol: ${reqProto.split(",")[0]!.trim()}`]
      : [];
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      ...protoLine,
      "",
      "",
    ].join("\r\n"),
  );

  let buf: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  const textListeners: ((text: string) => void)[] = [];
  const closeListeners: (() => void)[] = [];
  let closed = false;

  const writeFrame = (opcode: number, payload: Buffer) => {
    if (closed || socket.destroyed) return;
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    socket.write(Buffer.concat([header, payload]));
  };

  const pump = () => {
    while (buf.length >= 2) {
      const b0 = buf[0]!;
      const b1 = buf[1]!;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      const raw = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
      buf = buf.subarray(offset + maskLen + len);
      if (mask) {
        for (let i = 0; i < raw.length; i++) raw[i] = raw[i]! ^ mask[i & 3]!;
      }
      if (opcode === 0x08) {
        writeFrame(0x08, Buffer.alloc(0));
        socket.end();
        return;
      }
      if (opcode === 0x09) {
        writeFrame(0x0a, raw); // Pong
      } else if (opcode === 0x01) {
        const text = raw.toString("utf8");
        for (const fn of textListeners) fn(text);
      }
    }
  };

  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    pump();
  });
  const onEnd = () => {
    if (closed) return;
    closed = true;
    for (const fn of closeListeners) fn();
  };
  socket.on("close", onEnd);
  socket.on("error", onEnd);
  if (buf.length > 0) pump();

  return {
    sendText(text: string) {
      writeFrame(0x01, Buffer.from(text, "utf8"));
    },
    close() {
      if (closed) return;
      writeFrame(0x08, Buffer.alloc(0));
      socket.end();
    },
    onText(fn) {
      textListeners.push(fn);
    },
    onClose(fn) {
      closeListeners.push(fn);
    },
  };
}
