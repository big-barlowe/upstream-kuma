// Name lookups: when the system resolver fails a name (as musl does when the
// AAAA answer is an error), each family is asked for separately.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import { lookup, lookupAddress, resolveEach, setFallbackServers } from '../src/resolve.js';
import { checkHttp } from '../src/checkers/http.js';
import { checkTcp } from '../src/checkers/network.js';

// .invalid never resolves through the system resolver (RFC 2606)
const NAME = 'site.upstream-kuma.invalid';
const GONE = 'gone.upstream-kuma.invalid';
const asked = [];

// A for NAME -> 127.0.0.1; AAAA -> NXDOMAIN (the broken answer); GONE -> NXDOMAIN
function fakeDns() {
  const s = dgram.createSocket('udp4');
  s.on('message', (q, r) => {
    const labels = [];
    let o = 12;
    while (q[o]) {
      labels.push(q.subarray(o + 1, o + 1 + q[o]).toString());
      o += q[o] + 1;
    }
    o += 1;
    const name = labels.join('.');
    const type = q.readUInt16BE(o);
    asked.push(`${type === 1 ? 'A' : type === 28 ? 'AAAA' : type} ${name}`);
    const head = Buffer.from(q.subarray(0, 12));
    head[2] = 0x81;
    head.writeUInt16BE(0, 6);
    head.writeUInt16BE(0, 8);
    head.writeUInt16BE(0, 10);
    let ans = Buffer.alloc(0);
    if (type === 1 && name === NAME) {
      head[3] = 0x80;
      head.writeUInt16BE(1, 6);
      ans = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 127, 0, 0, 1]);
    } else head[3] = 0x83;
    s.send(Buffer.concat([head, q.subarray(12, o + 4), ans]), r.port, r.address);
  });
  return new Promise((res) => s.bind(0, '127.0.0.1', () => res(s)));
}

let dns;
let web;
before(async () => {
  dns = await fakeDns();
  setFallbackServers([`127.0.0.1:${dns.address().port}`]);
  web = http.createServer((req, res) => res.end('ok'));
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
});
after(() => {
  setFallbackServers(null);
  dns.close();
  web.close();
});

test('a family that answers is used when the system lookup fails', async () => {
  assert.deepEqual(await resolveEach(NAME), [{ address: '127.0.0.1', family: 4 }]);
  assert.deepEqual(await lookupAddress(NAME), { address: '127.0.0.1', family: 4 });
  const all = await new Promise((res, rej) => lookup(NAME, { all: true }, (err, list) => (err ? rej(err) : res(list))));
  assert.deepEqual(all, [{ address: '127.0.0.1', family: 4 }]);
  // asking only for IPv6 finds nothing: the system's error stands
  await assert.rejects(lookupAddress(NAME, { family: 6 }), (err) => ['ENOTFOUND', 'EAI_AGAIN'].includes(err.code));
});

test('a name neither family has keeps the system error', async () => {
  await assert.rejects(lookupAddress(GONE), (err) => ['ENOTFOUND', 'EAI_AGAIN'].includes(err.code) && err.message.includes(GONE));
});

test('names that resolve, and addresses, never reach the fallback', async () => {
  asked.length = 0;
  assert.equal((await lookupAddress('localhost')).address.length > 0, true);
  assert.deepEqual(await lookupAddress('127.0.0.1'), { address: '127.0.0.1', family: 4 });
  assert.deepEqual(asked, []);
});

test('HTTP and TCP checks reach a host only the fallback finds', async () => {
  const { port } = web.address();
  const r = await checkHttp({ timeout: 5, config: { url: `http://${NAME}:${port}/` } });
  assert.equal(r.ok, true, r.msg);
  assert.equal(r.msg, 'HTTP 200');
  const t = await checkTcp({ timeout: 5, config: { host: NAME, port } });
  assert.equal(t.ok, true, t.msg);
});
