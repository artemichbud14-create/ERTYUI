"use strict";
/*
 * GTA: San Andreas Online — game + multiplayer server.
 * Zero dependencies: only Node.js built-ins (http, crypto, fs, path).
 *
 * Serves index.html / three.min.js, exposes GET /health and a WebSocket
 * endpoint (any path, normally /ws) implementing the protocol used by
 * index.html: hello, room_list/create/join/leave, state sync ("s"),
 * chat, ping/pong, voice flag and WebRTC signalling relay ("rtc").
 *
 * Listens on 0.0.0.0:$PORT (default 8080) so any hosting (Render, Railway,
 * Fly.io, VPS, Docker) can reach it. TLS is terminated by the platform
 * (e.g. Render gives HTTPS/WSS for free).
 */

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PORT = parseInt(process.env.PORT || "8080", 10);
const HOST = "0.0.0.0";
const MAX_ROOM_PLAYERS = 64;
const MAX_MESSAGE_BYTES = 1024 * 1024;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const ROOT = __dirname;

const STATIC_FILES = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/three.min.js": { file: "three.min.js", type: "application/javascript; charset=utf-8" },
  "/README.md": { file: "README.md", type: "text/plain; charset=utf-8" },
  "/favicon.ico": null, // answered inline below
};

// ---------------------------------------------------------------- rooms ---
// code -> { code, name, visibility, ownerId, members: Set<conn> }
const rooms = new Map();
// id -> conn (live connection that currently owns this player id)
const byId = new Map();
// every live websocket connection (for /health + shutdown)
const connections = new Set();

function sanitizeNick(v) {
  const s = String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 16);
  return s || "Игрок";
}
function sanitizeText(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
}
function genRoomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I confusion
  for (let attempt = 0; attempt < 200; attempt++) {
    let code = "";
    for (let i = 0; i < 6; i++) code += alphabet[crypto.randomInt(alphabet.length)];
    if (!rooms.has(code)) return code;
  }
  return String(Date.now()).slice(-6);
}
function cleanRoomCode(v) {
  const code = String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  return /^[A-Z0-9]{4,8}$/.test(code) ? code : null;
}
function roomPlayers(room) {
  return Array.from(room.members).map((c) => ({ id: c.id, nick: c.nick, voice: !!c.voice }));
}
function publicRoomList() {
  const list = [];
  for (const room of rooms.values()) {
    if (room.visibility !== "public") continue;
    list.push({
      code: room.code,
      name: room.name,
      players: room.members.size,
      max: MAX_ROOM_PLAYERS,
    });
  }
  list.sort((a, b) => b.players - a.players);
  return list;
}
function roomOkPayload(conn, room) {
  return {
    type: "room_ok",
    code: room.code,
    name: room.name,
    visibility: room.visibility,
    players: roomPlayers(room),
    owner: room.ownerId,
    myId: conn.id,
  };
}
function broadcastToRoom(room, payload, except) {
  const data = JSON.stringify(payload);
  for (const member of room.members) {
    if (except && member === except) continue;
    sendText(member, data);
  }
}
function broadcastRoomUpdate(room) {
  broadcastToRoom(room, {
    type: "room_update",
    code: room.code,
    players: roomPlayers(room),
  });
}
function leaveRoom(conn, opts) {
  const room = conn.room;
  if (!room) return null;
  conn.room = null;
  conn.voice = false;
  room.members.delete(conn);
  if (room.members.size === 0) {
    rooms.delete(room.code);
    return null;
  }
  if (room.ownerId === conn.id) {
    room.ownerId = room.members.values().next().value.id;
  }
  if (!opts || !opts.silent) {
    broadcastToRoom(room, { type: "voice", id: conn.id, on: false }, conn);
    broadcastToRoom(room, { type: "bye", id: conn.id, nick: conn.nick });
    broadcastRoomUpdate(room);
  }
  return room;
}
function joinRoom(conn, room) {
  if (conn.room === room) {
    sendJson(conn, roomOkPayload(conn, room)); // idempotent re-join (reconnect)
    return;
  }
  if (conn.room) leaveRoom(conn);
  room.members.add(conn);
  conn.room = room;
  conn.voice = false;
  sendJson(conn, roomOkPayload(conn, room));
  broadcastToRoom(room, { type: "hello", id: conn.id, nick: conn.nick }, conn);
  broadcastRoomUpdate(room);
}

// ------------------------------------------------------------- websocket ---
function wsAcceptKey(key) {
  return crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
}
function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}
function sendText(conn, text) {
  if (conn.closed || !conn.socket.writable) return;
  try {
    conn.socket.write(encodeFrame(1, Buffer.from(text, "utf8")));
  } catch (_) { /* socket is going away */ }
}
function sendJson(conn, obj) {
  sendText(conn, JSON.stringify(obj));
}
function sendPong(conn, payload) {
  if (conn.closed || !conn.socket.writable) return;
  try {
    conn.socket.write(encodeFrame(10, payload));
  } catch (_) {}
}
function sendPing(conn) {
  if (conn.closed || !conn.socket.writable) return;
  try {
    conn.socket.write(encodeFrame(9, Buffer.alloc(0)));
  } catch (_) {}
}
function closeConn(conn, code) {
  if (conn.closed) return;
  conn.closed = true;
  try {
    if (conn.socket.writable) {
      const body = Buffer.alloc(2);
      body.writeUInt16BE(code || 1000, 0);
      conn.socket.write(encodeFrame(8, body));
    }
  } catch (_) {}
  try { conn.socket.end(); } catch (_) {}
}

/*
 * Minimal RFC 6455 frame parser for one connection.
 * Handles: fragmentation, masked client frames, 16/64-bit lengths,
 * ping/pong/close control frames. Messages are delivered as text strings.
 */
function makeFrameParser(conn, onMessage) {
  let buf = Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks = [];
  let fragSize = 0;

  function fail() {
    closeConn(conn, 1002);
    try { conn.socket.destroy(); } catch (_) {}
  }

  return function feed(chunk) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < offset + 2) return;
        len = buf.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (buf.length < offset + 8) return;
        const big = buf.readBigUInt64BE(offset);
        if (big > BigInt(MAX_MESSAGE_BYTES)) return fail();
        len = Number(big);
        offset += 8;
      }
      if (len > MAX_MESSAGE_BYTES) return fail();
      let maskKey = null;
      if (masked) {
        if (buf.length < offset + 4) return;
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buf.length < offset + len) return;
      let payload = buf.subarray(offset, offset + len);
      if (masked) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }
      buf = buf.subarray(offset + len);
      conn.lastSeen = Date.now();

      if (opcode === 9) { // ping -> pong
        sendPong(conn, payload);
        continue;
      }
      if (opcode === 10) continue; // pong
      if (opcode === 8) { // close
        closeConn(conn, 1000);
        return;
      }
      if (opcode === 1 || opcode === 2) {
        if (fragOpcode !== 0) return fail();
        if (opcode === 2) continue; // binary payloads are not used by the game
        if (fin) {
          onMessage(payload.toString("utf8"));
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
          fragSize = payload.length;
        }
        continue;
      }
      if (opcode === 0) { // continuation
        if (fragOpcode === 0) return fail();
        fragChunks.push(payload);
        fragSize += payload.length;
        if (fragSize > MAX_MESSAGE_BYTES) return fail();
        if (fin) {
          const whole = Buffer.concat(fragChunks).toString("utf8");
          fragOpcode = 0;
          fragChunks = [];
          fragSize = 0;
          onMessage(whole);
        }
        continue;
      }
      return fail();
    }
  };
}

// ---------------------------------------------------------- message logic ---
function handleHello(conn, msg) {
  const wantedId = typeof msg.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(msg.id) ? msg.id : null;
  if (msg.nick != null) conn.nick = sanitizeNick(msg.nick);

  // Reconnect takeover: the same player id on a fresh socket (the client
  // re-sends "hello" after an automatic reconnect). Close the stale socket
  // and inherit its room so the player lands back in the same lobby/game.
  let inheritedRoom = null;
  if (wantedId && wantedId !== conn.id) {
    const old = byId.get(wantedId);
    if (old && old !== conn) {
      inheritedRoom = old.room; // may be the room's only member: keep it alive below
      const wasVoice = old.voice;
      old.id = "p" + crypto.randomBytes(6).toString("hex"); // detach identity
      byId.delete(wantedId);
      if (old.room) {
        old.room.members.delete(old);
        old.room = null;
        old.voice = false;
      }
      closeConn(old, 1000);
      conn.voice = !!wasVoice;
    }
    byId.delete(conn.id);
    conn.id = wantedId;
    byId.set(conn.id, conn);
  }

  if (inheritedRoom && rooms.has(inheritedRoom.code)) {
    inheritedRoom.members.add(conn);
    conn.room = inheritedRoom;
    sendJson(conn, roomOkPayload(conn, inheritedRoom));
    broadcastToRoom(inheritedRoom, { type: "hello", id: conn.id, nick: conn.nick }, conn);
    broadcastRoomUpdate(inheritedRoom);
  } else if (conn.room) {
    broadcastRoomUpdate(conn.room);
  }
}

function handleMessage(conn, text) {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch (_) {
    return;
  }
  if (!msg || typeof msg.type !== "string") return;

  switch (msg.type) {
    case "hello":
      handleHello(conn, msg);
      return;

    case "room_list":
      sendJson(conn, { type: "rooms", list: publicRoomList() });
      return;

    case "room_create": {
      if (conn.room) leaveRoom(conn);
      let code = msg.code != null ? cleanRoomCode(msg.code) : null;
      if (msg.code != null && !code) {
        sendJson(conn, { type: "room_err", text: "Неверный код комнаты" });
        return;
      }
      if (code && rooms.has(code)) {
        sendJson(conn, { type: "room_err", text: "Комната с таким кодом уже существует" });
        return;
      }
      if (!code) code = genRoomCode();
      const room = {
        code,
        name: sanitizeText(msg.name, 24) || "Комната " + conn.nick,
        visibility: msg.visibility === "private" ? "private" : "public",
        ownerId: conn.id,
        members: new Set(),
      };
      rooms.set(code, room);
      joinRoom(conn, room);
      return;
    }

    case "room_join": {
      const code = cleanRoomCode(msg.code);
      if (!code) {
        sendJson(conn, { type: "room_err", text: "Неверный код комнаты" });
        return;
      }
      const room = rooms.get(code);
      if (!room) {
        sendJson(conn, { type: "room_err", text: "Комната не найдена" });
        return;
      }
      if (conn.room !== room && room.members.size >= MAX_ROOM_PLAYERS) {
        sendJson(conn, { type: "room_err", text: "Комната заполнена" });
        return;
      }
      joinRoom(conn, room);
      return;
    }

    case "room_leave":
      leaveRoom(conn);
      return;

    case "s": { // player state sync -> relay to room peers, id forced to sender
      if (!conn.room) return;
      broadcastToRoom(conn.room, {
        type: "s",
        id: conn.id,
        nick: conn.nick,
        x: msg.x, y: msg.y, z: msg.z, yaw: msg.yaw,
        inCar: !!msg.inCar,
        carX: msg.carX, carZ: msg.carZ, carYaw: msg.carYaw,
        hp: msg.hp,
      }, conn);
      return;
    }

    case "chat": {
      if (!conn.room) return;
      const textOut = sanitizeText(msg.text, 120);
      if (!textOut) return;
      broadcastToRoom(conn.room, { type: "chat", id: conn.id, nick: conn.nick, text: textOut }, conn);
      return;
    }

    case "voice": {
      conn.voice = !!msg.on;
      if (conn.room) {
        broadcastToRoom(conn.room, { type: "voice", id: conn.id, on: conn.voice }, conn);
      }
      return;
    }

    case "rtc": { // WebRTC signalling relay, room members only
      if (!conn.room) return;
      if (msg.kind !== "offer" && msg.kind !== "answer" && msg.kind !== "ice") return;
      if (typeof msg.to !== "string") return;
      const target = byId.get(msg.to);
      if (!target || target.room !== conn.room) return;
      sendJson(target, { type: "rtc", from: conn.id, kind: msg.kind, data: msg.data });
      return;
    }

    case "ping":
      sendJson(conn, { type: "pong", t: msg.t });
      return;

    case "pong":
      return;

    default:
      return;
  }
}

function cleanupConn(conn) {
  if (conn.cleaned) return;
  conn.cleaned = true;
  connections.delete(conn);
  if (byId.get(conn.id) === conn) byId.delete(conn.id);
  leaveRoom(conn);
}

// ------------------------------------------------------------------ HTTP ---
const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  if (urlPath === "/health") {
    let voice = 0;
    for (const c of connections) if (c.voice) voice++;
    const body = JSON.stringify({
      ok: true,
      rooms: rooms.size,
      players: connections.size,
      voice,
      uptime: Math.floor(process.uptime()),
    });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(body);
    return;
  }

  const entry = STATIC_FILES[urlPath];
  if (entry === null && urlPath === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }
  if (!entry) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }
  fs.readFile(path.join(ROOT, entry.file), (err, data) => {
    if (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Server Error");
      return;
    }
    res.writeHead(200, {
      "Content-Type": entry.type,
      "Cache-Control": entry.file === "index.html" ? "no-cache" : "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(req.method === "HEAD" ? undefined : data);
  });
});

// Any path may be the WebSocket endpoint: the client connects to /ws by
// default, but with ?server=wss://host/ it connects to "/" — accept both.
server.on("upgrade", (req, socket, head) => {
  const key = req.headers["sec-websocket-key"];
  const upgrade = String(req.headers.upgrade || "").toLowerCase();
  if (!key || upgrade !== "websocket") {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    "Sec-WebSocket-Accept: " + wsAcceptKey(key) + "\r\n\r\n"
  );
  socket.setNoDelay(true);

  const conn = {
    id: "p" + crypto.randomBytes(6).toString("hex"),
    nick: "Игрок",
    room: null,
    voice: false,
    socket,
    closed: false,
    cleaned: false,
    lastSeen: Date.now(),
  };
  byId.set(conn.id, conn);
  connections.add(conn);

  const feed = makeFrameParser(conn, (text) => handleMessage(conn, text));
  socket.on("data", feed);
  if (head && head.length) feed(head);
  socket.on("close", cleanupConn.bind(null, conn));
  socket.on("error", cleanupConn.bind(null, conn));
  socket.on("end", () => {
    cleanupConn(conn);
    try { socket.end(); } catch (_) {}
  });
});

// Drop connections that stop responding to WS pings (half-open sockets).
setInterval(() => {
  const now = Date.now();
  for (const conn of Array.from(connections)) {
    if (now - conn.lastSeen > 90000) {
      closeConn(conn, 1001);
      cleanupConn(conn);
      try { conn.socket.destroy(); } catch (_) {}
    } else if (now - conn.lastSeen > 25000) {
      sendPing(conn);
    }
  }
}, 10000).unref();

// -------------------------------------------------------------- lifecycle ---
server.listen(PORT, HOST, () => {
  console.log("GTA Online server listening on http://" + HOST + ":" + PORT + " (health: /health, ws: /ws)");
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("Shutting down (" + signal + ")...");
  for (const conn of Array.from(connections)) closeConn(conn, 1001);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("uncaughtException", (err) => {
  console.error("uncaughtException:", err && err.message);
});
