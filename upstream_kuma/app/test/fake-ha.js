// A stand-in Home Assistant for the tests (not a test file itself): REST
// /api/config and the WebSocket API at /api/websocket, with just enough of
// RFC 6455 (no dependency). `answer(msg, send)` handles each command after
// the auth step; send(obj) writes a frame.
import http from 'node:http';
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(text) {
  const body = Buffer.from(text);
  const n = body.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x81, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
  return Buffer.concat([head, body]);
}

// Client frames are masked; yields text payloads (and null for a close).
function reader(onText) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 15;
      let len = buf[1] & 127;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const masked = buf[1] & 128;
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      const data = Buffer.from(buf.subarray(off + (masked ? 4 : 0), need));
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      buf = buf.subarray(need);
      if (op === 8) return onText(null);
      if (op === 1) onText(data.toString('utf8'));
    }
  };
}

// states(): the entities' state objects now; `hits` counts REST paths asked.
export async function fakeHa({ token = 'tok', version = '2026.11.3', name = 'Home', answer = () => {}, states = () => [] } = {}) {
  const sockets = new Set();
  const hits = [];
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end('401: Unauthorized');
    hits.push(req.url);
    const json = (b) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(b));
    if (req.url === '/api/config') return json({ version, location_name: name });
    if (req.url === '/api/states') return json(states());
    const one = req.url.match(/^\/api\/states\/(.+)$/);
    if (one) {
      const s = states().find((x) => x.entity_id === decodeURIComponent(one[1]));
      return s ? json(s) : res.writeHead(404).end('{"message":"Entity not found."}');
    }
    res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const send = (obj) => socket.writable && socket.write(frame(JSON.stringify(obj)));
    let authed = false;
    send({ type: 'auth_required', ha_version: version });
    socket.on('data', reader((text) => {
      if (text == null) return socket.end();
      const msg = JSON.parse(text);
      if (!authed) {
        authed = msg.type === 'auth' && msg.access_token === token;
        send(authed ? { type: 'auth_ok', ha_version: version } : { type: 'auth_invalid', message: 'Invalid access token or password' });
        return;
      }
      answer(msg, send);
    }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    hits,
    close: () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}
