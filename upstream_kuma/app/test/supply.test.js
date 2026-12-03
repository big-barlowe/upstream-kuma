import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.js';
import { Engine, supplierMap } from '../src/engine.js';
import { UP, DOWN, BLOCKED, PENDING } from '../src/status.js';

// A source supplies its monitors (Zabbix hosts, Home Assistant entities)
// without being their parent:
//   Switch ─ Zabbix (the server's own monitor)
//   DB (a Zabbix host, top level) ─ App (a local check under it)
function setup() {
  const store = new Store(':memory:');
  let clock = 1_700_000_000_000;
  const up = { Switch: true, Zabbix: true, DB: true, App: true };
  const calls = {};
  const alerts = [];
  const zabbix = (m) => {
    calls[m.name] = (calls[m.name] ?? 0) + 1;
    if (!m.config.hostId) return up.Zabbix ? { ok: true, ping: 3, msg: 'API answers' } : { ok: false, msg: 'Can’t reach Zabbix' };
    if (!up.Zabbix) return { ok: false, msg: 'Can’t reach Zabbix' };
    return up[m.name] ? { ok: true, msg: 'ok' } : { ok: false, msg: 'Unavailable by ICMP ping' };
  };
  const ping = (m) => {
    calls[m.name] = (calls[m.name] ?? 0) + 1;
    return up[m.name] ? { ok: true, ping: 1, msg: 'ok' } : { ok: false, msg: 'timeout' };
  };
  const channel = store.createNotification({ name: 'phone', type: 'webhook', config: {} });
  store.createRule({ channelIds: [channel] });
  const ids = {};
  const add = (name, type, config = {}, parents = []) => {
    ids[name] = store.createMonitor({ name, type, config, interval: 60, retries: 0, retryInterval: 20, timeout: 5, resendInterval: 0, parentMode: 'all', active: true });
    for (const p of parents) store.addEdge(ids[p], ids[name]);
  };
  add('Switch', 'ping');
  add('Zabbix', 'zabbix', { server: 'z1' }, ['Switch']);
  add('DB', 'zabbix', { server: 'z1', hostId: '10', host: 'db' });
  add('App', 'ping', {}, ['DB']);
  const engine = new Engine({
    store,
    checkers: { zabbix, ping },
    notify: async (chs, a) => { alerts.push(a); return chs.map((c) => ({ id: c.id, ok: true })); },
    now: () => clock,
    schedule: () => null,
    cancel: () => {},
  });
  const status = (n) => engine.runtime.get(ids[n]).status;
  const view = (n) => engine.snapshot().monitors.find((m) => m.id === ids[n]);
  const checkAll = async () => { for (const n of ['Switch', 'Zabbix', 'DB', 'App']) await engine.check(ids[n]); await engine.idle(); };
  return { store, engine, ids, up, calls, alerts, status, view, checkAll, advance: (ms) => { clock += ms; } };
}

test('which source supplies what: the same server, the first active source monitor', () => {
  const m = (id, type, config, active = true) => ({ id, type, config, active });
  const map = supplierMap([
    m(1, 'zabbix', { server: 'z1' }, false), m(2, 'zabbix', { server: 'z1' }), m(3, 'zabbix', { server: 'z1', hostId: '5' }),
    m(4, 'zabbix', { server: 'z2', host: 'web' }), m(5, 'ha_entity', {}), m(6, 'ha_entity', { entityId: 'light.x' }), m(7, 'ping', { host: 'x' }),
  ]);
  assert.deepEqual([...map], [[3, 2], [6, 5]]);
});

test('a source down: what it supplies is Source down, alerts only through the source, and blocks nothing under it', async () => {
  const t = setup();
  await t.engine.reload();
  await t.checkAll();
  assert.deepEqual(['Switch', 'Zabbix', 'DB', 'App'].map(t.status), [UP, UP, UP, UP]);
  assert.equal(t.view('DB').suppliedBy, t.ids.Zabbix);

  // Zabbix stops answering just after its own check passed; the host's
  // check is the first to notice, and asks Zabbix again before blaming the host
  t.up.Zabbix = false;
  t.advance(1500);
  await t.engine.check(t.ids.DB);
  await t.engine.idle();
  assert.equal(t.status('Zabbix'), DOWN, 'the source was re-checked first');
  assert.equal(t.status('DB'), BLOCKED);
  assert.equal(t.view('DB').unsupplied, true);
  assert.match(t.engine.runtime.get(t.ids.DB).msg, /Source down: Zabbix/);
  assert.equal(t.alerts.length, 1, 'one alert, for the source');
  assert.equal(t.alerts[0].monitor.id, t.ids.Zabbix);
  assert.deepEqual(t.alerts[0].affected.map((a) => a.name), ['DB']);

  // what's under the host is still checked, and up
  t.advance(60000);
  await t.engine.check(t.ids.App);
  assert.equal(t.status('App'), UP);
  assert.equal(t.engine.gateOpen(t.ids.App), true);

  // the source back: the host is read again straight away, with no alert of its own
  t.up.Zabbix = true;
  t.advance(60000);
  await t.engine.check(t.ids.Zabbix);
  await t.engine.idle();
  assert.equal(t.status('DB'), UP);
  assert.equal(t.view('DB').unsupplied, undefined);
  assert.deepEqual(t.alerts.map((a) => [a.kind, a.monitor.id]), [['down', t.ids.Zabbix], ['up', t.ids.Zabbix]]);
});

test('a host already down: its source going down lets what was blocked under it be checked again', async () => {
  const t = setup();
  await t.engine.reload();
  await t.checkAll();
  t.up.DB = false;
  t.advance(60000);
  await t.engine.check(t.ids.DB);
  await t.engine.idle();
  assert.equal(t.status('DB'), DOWN);
  assert.equal(t.status('App'), BLOCKED);
  t.up.Zabbix = false;
  t.advance(60000);
  await t.engine.check(t.ids.Zabbix);
  await t.engine.idle();
  assert.equal(t.view('DB').unsupplied, true);
  assert.equal(t.status('App'), UP, 'checked again: nothing says it is cut off now');

  // Zabbix back, the host still down: the same outage, no second alert; its recovery answers the first
  t.up.Zabbix = true;
  t.advance(60000);
  await t.engine.check(t.ids.Zabbix);
  await t.engine.idle();
  assert.equal(t.status('DB'), DOWN);
  assert.equal(t.status('App'), BLOCKED);
  const hostAlerts = () => t.alerts.filter((a) => a.monitor.id === t.ids.DB).map((a) => a.kind);
  assert.deepEqual(hostAlerts(), ['down']);
  t.up.DB = true;
  t.advance(60000);
  await t.engine.check(t.ids.DB);
  await t.engine.idle();
  assert.deepEqual(hostAlerts(), ['down', 'up']);
  assert.equal(t.status('App'), UP);
});

test('the source blocked by its own upstream: the root cause alert lists what it supplies too', async () => {
  const t = setup();
  await t.engine.reload();
  await t.checkAll();
  t.up.Switch = false;
  t.up.Zabbix = false;
  t.advance(60000);
  await t.engine.check(t.ids.Switch);
  await t.engine.idle();
  assert.equal(t.status('Zabbix'), BLOCKED);
  assert.equal(t.view('DB').unsupplied, true);
  assert.deepEqual(t.alerts[0].affected.map((a) => [a.name, a.depth]), [['Zabbix', 1], ['DB', 2]]);
  assert.equal(t.calls.DB, 1, 'not checked again: it can’t be read');
});

test('a paused source supplies nothing: its monitors are checked as usual', async () => {
  const t = setup();
  t.store.updateMonitor(t.ids.Zabbix, { ...t.store.getMonitor(t.ids.Zabbix), active: false });
  await t.engine.reload();
  t.up.DB = false;
  await t.engine.check(t.ids.DB);
  await t.engine.idle();
  assert.equal(t.status('DB'), DOWN);
});

test('0.29 takes supplied monitors out from under their source once, as an action that can be undone', async () => {
  const { Auth } = await import('../src/auth.js');
  const { createApi } = await import('../src/api.js');
  const t = setup();
  t.store.addEdge(t.ids.Zabbix, t.ids.DB); // how 0.27/0.28 imports left them
  const icons = { describe: () => null, sync: () => {}, hasUpload: () => false, saveUpload: () => {} };
  const api = () => {
    const handle = createApi({ store: t.store, engine: t.engine, icons, auth: new Auth({ store: t.store, mode: 'off' }) });
    return (method, path, body) => handle({ method }, new URL(`http://x${path}`), body);
  };
  let call = api();
  assert.deepEqual(t.store.listEdges().filter((e) => e.childId === t.ids.DB), []);
  const [action] = (await call('GET', '/api/actions')).actions;
  assert.match(action.summary, /^Took 1 monitor out from under the source that supplies it/);
  // undone, it stays undone: the next start doesn't do it again
  await call('POST', `/api/actions/${action.id}/undo`, {});
  assert.equal(t.store.listEdges().filter((e) => e.childId === t.ids.DB).length, 1);
  call = api();
  assert.equal(t.store.listEdges().filter((e) => e.childId === t.ids.DB).length, 1);

  // a CSV naming the source as a parent: left out, with a warning
  t.store.removeEdge(t.ids.Zabbix, t.ids.DB);
  const res = await call('POST', '/api/csv/import', { mode: 'update', csv: 'name,type,parents,zabbix_server,zabbix_host\nDB,zabbix,Zabbix,z1,db\n' });
  assert.equal(res.ok, true);
  assert.match(res.warnings.map((w) => w.message).join(), /"Zabbix" supplies DB already/);
  assert.deepEqual(t.store.listEdges().filter((e) => e.childId === t.ids.DB), []);
});

test('a source still retrying: its monitor waits for it instead of going down', async () => {
  const t = setup();
  t.store.updateMonitor(t.ids.Zabbix, { ...t.store.getMonitor(t.ids.Zabbix), retries: 2 });
  await t.engine.reload();
  await t.checkAll();
  t.up.Zabbix = false;
  t.advance(1500);
  await t.engine.check(t.ids.DB);
  await t.engine.idle();
  assert.equal(t.status('Zabbix'), PENDING);
  assert.equal(t.status('DB'), PENDING);
  assert.match(t.engine.runtime.get(t.ids.DB).msg, /waiting on its source/);
  assert.equal(t.alerts.length, 0);
});
