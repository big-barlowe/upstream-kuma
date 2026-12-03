import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Store } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { Auth } from '../src/auth.js';
import { createApi } from '../src/api.js';
import { checkers } from '../src/checkers/index.js';
import { ZabbixHub } from '../src/zabbix.js';
import { config } from '../src/config.js';
import { setHaServers } from '../src/checkers/homeassistant.js';
import { normalizeMonitor } from '../src/validate.js';

// Two Home Assistant APIs: /api/config, /api/states, behind a token.
const TOKEN = 'ha-long-lived-token';
function fakeHa(name, states) {
  return http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401).end('401: Unauthorized');
      return;
    }
    const send = (code, body) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/api/config') return send(200, { version: '2026.11.3', location_name: name });
    if (req.url === '/api/states') return send(200, Object.entries(states).map(([id, [state, friendly]]) => ({ entity_id: id, state, attributes: friendly ? { friendly_name: friendly } : {} })));
    const m = req.url.match(/^\/api\/states\/(.+)$/);
    const e = m && states[decodeURIComponent(m[1])];
    if (e) return send(200, { entity_id: m[1], state: e[0] });
    send(404, { message: 'Entity not found.' });
  });
}
const home = fakeHa('Home', { 'sensor.door': ['closed', 'Front door'], 'light.desk': ['on', 'Desk lamp'], 'sun.sun': ['above_horizon'] });
const cabin = fakeHa('Cabin', { 'sensor.door': ['open', 'Cabin door'] });
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`)));
const URL_ = await listen(home);
const CABIN = await listen(cabin);
after(() => {
  home.close();
  cabin.close();
  setHaServers(null);
});

function setup() {
  const store = new Store(':memory:');
  const engine = new Engine({ store, checkers, notify: async () => [], schedule: () => null, cancel: () => {}, jitter: () => 0.5 });
  const icons = { describe: () => null, sync: () => {}, hasUpload: () => false, saveUpload: () => {} };
  const handle = createApi({ store, engine, icons, auth: new Auth({ store, mode: 'off' }), zabbix: new ZabbixHub({ delay: 5 }) });
  const call = (method, path, body) => handle({ method }, new URL(`http://x${path}`), body);
  engine.reload();
  return { store, engine, call };
}

// Runs `fn` with HA_URL/HA_TOKEN set to `env` (or unset).
async function withEnv(env, fn) {
  const saved = { haUrl: config.haUrl, haToken: config.haToken };
  Object.assign(config, env ?? { haUrl: null, haToken: null });
  try {
    await fn();
  } finally {
    Object.assign(config, saved);
    setHaServers(null);
  }
}
const msgOf = (engine, id) => engine.snapshot().monitors.find((m) => m.id === id).msg;

test('Sources lists Local, and no Home Assistant until one is added', () => withEnv(null, async () => {
  const { call, store } = setup();
  store.createMonitor(normalizeMonitor({ name: 'Site', type: 'http', config: { url: 'https://a.local/' }, interval: 60 }));
  store.createMonitor(normalizeMonitor({ name: 'Room', type: 'group', config: {}, interval: 60 }));
  const s = await call('GET', '/api/sources');
  assert.equal(s.local.monitors, 1, 'groups are not checked');
  assert.deepEqual(s.homeassistant.servers, []);
  assert.deepEqual(s.zabbix.servers, []);
}));

test('Home Assistant: several, tested before they are saved, the token stays here', () => withEnv(null, async () => {
  const { call, store, engine } = setup();
  await assert.rejects(call('POST', '/api/homeassistant/servers', { name: 'Home', url: URL_, token: 'wrong' }), (e) => e.status === 400 && /token was refused/.test(e.message));
  await assert.rejects(call('POST', '/api/homeassistant/servers', { name: 'Home', url: 'homeassistant.local', token: TOKEN }), /address/);
  await assert.rejects(call('POST', '/api/homeassistant/servers', { name: 'Home', url: URL_ }), /long-lived access token/);
  assert.deepEqual(await call('POST', '/api/homeassistant/test', { url: `${URL_}/api/`, token: TOKEN }), { version: '2026.11.3', name: 'Home' });

  const a = await call('POST', '/api/homeassistant/servers', { name: 'Home', url: `${URL_}/`, token: TOKEN });
  assert.deepEqual(a.test, { version: '2026.11.3', name: 'Home' });
  const b = await call('POST', '/api/homeassistant/servers', { name: 'Cabin', url: CABIN, token: TOKEN });
  await assert.rejects(call('POST', '/api/homeassistant/servers', { name: 'cabin', url: CABIN, token: TOKEN }), /has that name/);
  const list = (await call('GET', '/api/sources')).homeassistant.servers;
  assert.deepEqual(list.map((x) => [x.name, x.url, x.via, x.hasToken]), [['Home', URL_, 'settings', true], ['Cabin', CABIN, 'settings', true]]);
  assert.equal(JSON.stringify(list).includes(TOKEN), false);
  // a rename keeps the token and isn't tested again
  await call('PUT', `/api/homeassistant/servers/${b.id}`, { name: 'Lake cabin' });
  assert.equal((await call('POST', '/api/homeassistant/test', { id: b.id })).name, 'Cabin');

  // the same entity in each: a monitor reads the one it names; blank = the first
  const mk = (config) => {
    const id = store.createMonitor(normalizeMonitor({ name: 'Door', type: 'ha_entity', config, interval: 60 }));
    engine.reload([id]);
    return id;
  };
  const d1 = mk({ entityId: 'sensor.door' });
  const d2 = mk({ entityId: 'sensor.door', server: b.id });
  const self = mk({ server: 'Lake cabin' });
  for (const id of [d1, d2, self]) await engine.check(id);
  assert.equal(msgOf(engine, d1), 'State: closed');
  assert.equal(msgOf(engine, d2), 'State: open');
  assert.equal(msgOf(engine, self), 'Home Assistant 2026.11.3 · Cabin', 'no entity: the instance itself');
  assert.equal(engine.snapshot().monitors.find((m) => m.id === self).sourceServer, 'homeassistant');
  assert.equal((await call('GET', '/api/homeassistant')).servers.find((x) => x.id === b.id).monitors, 2);

  // disconnecting is refused while monitors read from it
  await assert.rejects(call('DELETE', `/api/homeassistant/servers/${b.id}`), /2 monitors still read from Lake cabin/);
  await call('DELETE', `/api/monitors/${d2}`);
  await call('DELETE', `/api/monitors/${self}`);
  assert.deepEqual((await call('DELETE', `/api/homeassistant/servers/${b.id}`)).servers.map((x) => x.name), ['Home']);
}));

test('Home Assistant entities: listed, and added, supplied by a monitor for Home Assistant itself', () => withEnv(null, async () => {
  const { call, store } = setup();
  const { id: sid } = await call('POST', '/api/homeassistant/servers', { name: 'Home', url: URL_, token: TOKEN });
  let r = await call('GET', `/api/homeassistant/servers/${sid}/entities`);
  assert.deepEqual(r.entities.map((e) => [e.id, e.name, e.domain]), [['light.desk', 'Desk lamp', 'light'], ['sensor.door', 'Front door', 'sensor'], ['sun.sun', 'sun.sun', 'sun']]);
  assert.deepEqual(r.domains, ['light', 'sensor', 'sun']);
  const res = await call('POST', '/api/homeassistant/import', { server: sid, entityIds: ['sensor.door', 'light.desk'], parentId: 'new', interval: 120 });
  assert.equal(res.created.length, 2);
  const parent = store.getMonitor(res.sourceId);
  assert.deepEqual([parent.name, parent.type, parent.config], ['Home', 'ha_entity', { server: sid }]);
  assert.equal(res.parentId, null, 'supplied by it, not under it');
  const door = store.listMonitors().find((m) => m.name === 'Front door');
  assert.deepEqual([door.config, door.interval], [{ server: sid, entityId: 'sensor.door' }, 120]);
  assert.match((await call('GET', '/api/actions')).actions[0].summary, /^Added 2 Home Assistant entities from Home$/);
  // shown already: listed with their monitors, and skipped
  r = await call('GET', `/api/homeassistant/servers/${sid}/entities`);
  assert.deepEqual(r.serverMonitors, [res.sourceId]);
  assert.equal(r.entities.find((e) => e.id === 'sensor.door').monitorIds.length, 1);
  const again = await call('POST', '/api/homeassistant/import', { server: sid, entityIds: ['sensor.door'] });
  assert.deepEqual(again.skipped, ['Front door']);
}));

test('Home Assistant from HA_URL and HA_TOKEN is built in, first, and fixed', () => withEnv({ haUrl: `${URL_}/`, haToken: TOKEN }, async () => {
  const { call, store, engine } = setup();
  let ha = (await call('GET', '/api/sources')).homeassistant.servers;
  assert.deepEqual(ha.map((x) => [x.id, x.via, x.url]), [['env', 'env', URL_]]);
  assert.equal((await call('POST', '/api/homeassistant/test', { id: 'env' })).version, '2026.11.3');
  await assert.rejects(call('PUT', '/api/homeassistant/servers/env', { name: 'x' }), /HA_URL/);
  await assert.rejects(call('DELETE', '/api/homeassistant/servers/env'), /HA_URL/);
  // another one goes after it; a monitor with no server reads the built-in one
  await call('POST', '/api/homeassistant/servers', { name: 'Cabin', url: CABIN, token: TOKEN });
  ha = (await call('GET', '/api/homeassistant')).servers;
  assert.deepEqual(ha.map((x) => x.name), ['Home Assistant', 'Cabin']);
  const id = store.createMonitor(normalizeMonitor({ name: 'Door', type: 'ha_entity', config: { entityId: 'sensor.door' }, interval: 60 }));
  engine.reload([id]);
  await engine.check(id);
  assert.equal(msgOf(engine, id), 'State: closed');
}));

test('no Home Assistant: entity monitors say where to connect one', () => withEnv(null, async () => {
  const { store, engine } = setup();
  const id = store.createMonitor(normalizeMonitor({ name: 'Door', type: 'ha_entity', config: { entityId: 'sensor.door' }, interval: 60, retries: 0 }));
  engine.reload([id]);
  await engine.check(id);
  assert.match(msgOf(engine, id), /Settings → Sources/);
}));

test('a single Home Assistant saved by a 0.27.0 preview loads as one', () => withEnv(null, async () => {
  const store = new Store(':memory:');
  store.setSetting('homeassistant', { url: URL_, token: TOKEN });
  const engine = new Engine({ store, checkers, notify: async () => [], schedule: () => null, cancel: () => {}, jitter: () => 0.5 });
  const handle = createApi({ store, engine, icons: { describe: () => null, sync: () => {}, hasUpload: () => false, saveUpload: () => {} }, auth: new Auth({ store, mode: 'off' }), zabbix: new ZabbixHub({ delay: 5 }) });
  const call = (method, path, body) => handle({ method }, new URL(`http://x${path}`), body);
  assert.deepEqual((await call('GET', '/api/homeassistant')).servers.map((x) => [x.id, x.name, x.url]), [['h0', 'Home Assistant', URL_]]);
  // adding another keeps it
  await call('POST', '/api/homeassistant/servers', { name: 'Cabin', url: CABIN, token: TOKEN });
  assert.deepEqual((await call('GET', '/api/homeassistant')).servers.map((x) => x.name), ['Home Assistant', 'Cabin']);
}));
