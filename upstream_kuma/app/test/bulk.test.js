import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { Auth } from '../src/auth.js';
import { createApi } from '../src/api.js';

// Bulk edit from the list's selection: general settings on any monitors,
// type settings only on monitors of one type, all or nothing.
function setup() {
  const store = new Store(':memory:');
  const engine = new Engine({
    store,
    checkers: { ping: () => ({ ok: true, ping: 1, msg: 'ok' }), tcp: () => ({ ok: true, ping: 1, msg: 'ok' }) },
    notify: async () => [],
    schedule: () => null,
    cancel: () => {},
  });
  const icons = { describe: () => null, sync: () => {}, hasUpload: () => false, saveUpload: () => {} };
  const handle = createApi({ store, engine, icons, auth: new Auth({ store, mode: 'off' }) });
  const call = (method, path, body) => handle({ method }, new URL(`http://x${path}`), body);
  const add = (name, type, config) => store.createMonitor({
    name, type, config, interval: 60, retries: 0, retryInterval: 20, timeout: 5, resendInterval: 0, parentMode: 'all', active: true,
  });
  const ids = { a: add('A', 'ping', { host: 'a' }), b: add('B', 'ping', { host: 'b' }), c: add('C', 'tcp', { host: 'c', port: 22 }) };
  engine.reload();
  return { store, call, ids };
}

test('bulk edit sets general settings on every monitor and pauses or resumes them', async () => {
  const { store, call, ids } = setup();
  const all = [ids.a, ids.b, ids.c];
  assert.deepEqual(await call('POST', '/api/monitors/bulk', { ids: all, set: { interval: '120', retries: 3, parentMode: 'any', name: 'ignored' } }), { ok: true, monitors: 3 });
  for (const id of all) {
    const m = store.getMonitor(id);
    assert.deepEqual([m.interval, m.retries, m.parentMode, m.timeout], [120, 3, 'any', 5]);
  }
  assert.equal(store.getMonitor(ids.a).name, 'A'); // only the bulk settings
  await call('POST', '/api/monitors/bulk', { ids: [ids.a, ids.c], set: { active: false } });
  assert.deepEqual(all.map((id) => store.getMonitor(id).active), [false, true, false]);
  const s = await call('GET', '/api/state');
  assert.equal(s.monitors.find((m) => m.id === ids.a).status, 'paused');
  // an event; with AUTH=off there's no account to name
  assert.deepEqual(store.importantHeartbeats(ids.a, 1).map((e) => e.msg), ['Paused']);
  await call('POST', '/api/monitors/bulk', { ids: [ids.a], set: { active: true } });
  assert.equal(store.getMonitor(ids.a).active, true);

  // what the dialog shows
  const rows = await call('POST', '/api/monitors/settings', { ids: [ids.a, ids.c] });
  assert.deepEqual(rows.map((r) => [r.id, r.type, r.interval, r.config.host]), [[ids.a, 'ping', 120, 'a'], [ids.c, 'tcp', 120, 'c']]);
});

test('type settings only for one type, and a bad value changes nothing', async () => {
  const { store, call, ids } = setup();
  await call('POST', '/api/monitors/bulk', { ids: [ids.a, ids.b], config: { host: 'gw.lan' } });
  assert.deepEqual([store.getMonitor(ids.a).config, store.getMonitor(ids.b).config], [{ host: 'gw.lan' }, { host: 'gw.lan' }]);
  await assert.rejects(call('POST', '/api/monitors/bulk', { ids: [ids.a, ids.c], config: { host: 'x' } }), /one type/);
  await assert.rejects(call('POST', '/api/monitors/bulk', { ids: [ids.a], set: {} }), /Nothing to change/);
  await assert.rejects(call('POST', '/api/monitors/bulk', { ids: [ids.a, 999], set: { interval: 30 } }), /not found/i);
  await assert.rejects(call('POST', '/api/monitors/bulk', { ids: [ids.a, ids.b], set: { interval: 'often' } }), /number/);
  assert.deepEqual([store.getMonitor(ids.a).interval, store.getMonitor(ids.b).interval], [60, 60]);
});
