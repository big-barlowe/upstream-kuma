import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resourceValues } from '../src/resources.js';
import { Auth } from '../src/auth.js';
import { createApi } from '../src/api.js';
import { Store } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { DAY, DEFAULT_CURVE, MAX_DAYS, bands, bucketFor, losses, normalizeCurve, resolutionAt, valuesKept } from '../public/js/retention.js';

test('what the Resources card shows, by its labels, as % used', () => {
  assert.deepEqual(resourceValues('snmp', {
    cpu: { load: 20, cores: 2 },
    storage: [{ name: 'Physical memory', kind: 'memory', used: 250, size: 1000 }, { name: '/', kind: 'disk', used: 1, size: 3 }, { name: 'empty', kind: 'disk', used: 0, size: 0 }],
  }), { CPU: 20, 'Physical memory': 25, '/': 33.3 });
  assert.deepEqual(resourceValues('zabbix', { summary: { cpu: 71.34, memory: 64, disks: [{ name: '/', value: 39 }], uptime: 5, ping: 1 } }), { CPU: 71.3, Memory: 64, '/': 39 });
  assert.equal(resourceValues('zabbix', { summary: { cpu: null, memory: null, disks: [] } }), null);
  assert.equal(resourceValues('http', { cpu: { load: 1 } }), null);
  assert.equal(resourceValues('snmp', null), null);
});

test('the engine keeps them at most once a minute, and the route averages them over a range', async () => {
  const store = new Store(':memory:');
  let now = Date.UTC(2026, 0, 1);
  let cpu = 0;
  const engine = new Engine({
    store,
    checkers: { snmp: async () => ({ ok: true, ping: 1, msg: 'ok', data: { cpu: { load: cpu }, storage: [{ name: '/', kind: 'disk', used: 1, size: 2 }] } }) },
    notify: async () => [],
    now: () => now,
    schedule: () => null,
    cancel: () => {},
  });
  const icons = { describe: () => null, sync: () => {}, hasUpload: () => false, saveUpload: () => {} };
  const handle = createApi({ store, engine, icons, auth: new Auth({ store, mode: 'off' }) });
  const call = (method, path, body) => handle({ method }, new URL(`http://x${path}`), body);
  const id = store.createMonitor({ name: 'Switch', type: 'snmp', config: { host: 'x' }, interval: 30, retries: 0, retryInterval: 20, timeout: 5, resendInterval: 0, parentMode: 'all', active: true });
  engine.reload();
  await engine.idle();
  const start = now;
  // a check every 30s for an hour: one sample a minute
  for (let i = 0; i < 120; i++) {
    now += 30000;
    cpu = Math.floor(i / 2) % 2 ? 40 : 20; // kept samples alternate
    await engine.check(id);
  }
  const rows = store.q('SELECT time, data FROM resource_history WHERE monitor_id = ?').all(id);
  assert.ok(rows.length >= 60 && rows.length <= 61, `${rows.length} samples`);
  assert.deepEqual(Object.keys(JSON.parse(rows[0].data)), ['CPU', '/']);

  // the route reads the real clock, so ask with this test's times
  const q = (key, from, to) => call('GET', `/api/monitors/${id}/resources?key=${encodeURIComponent(key)}&from=${from}&to=${to}`);
  const hour = await q('CPU', start, now);
  assert.ok(hour.length >= 60 && hour.every((p) => p.value === p.min && p.value === p.max), 'a minute per point over an hour');
  const disk = await q('/', start, now);
  assert.ok(disk.every((p) => p.value === 50));
  assert.deepEqual(await q('nope', start, now), []);
  // 30 days asked: ~2,000 buckets at most, so an hour falls into a few, each an average
  const month = await q('CPU', now - 30 * 86400000, now);
  assert.ok(month.length <= 4, `${month.length} points`);
  assert.ok(month.some((p) => p.min === 20 && p.max === 40 && p.value > 20 && p.value < 40));
  await assert.rejects(call('GET', `/api/monitors/${id}/resources`), /Which resource/);

  assert.equal(store.pruneResources(start + 30 * 60000), rows.filter((r) => r.time < start + 30 * 60000).length);
  store.deleteMonitor(id);
  assert.equal(store.q('SELECT count(*) AS n FROM resource_history').get().n, 0);
});

test('the retention curve: saved sorted and never finer with age, kept in power-of-two steps', () => {
  assert.deepEqual(normalizeCurve([{ day: 30, pct: 50 }, { day: 3, pct: 60 }, { day: 5, pct: 100 }]), [{ day: 0, pct: 60 }, { day: 5, pct: 60 }, { day: 30, pct: 50 }]);
  assert.deepEqual(normalizeCurve([{ day: 0, pct: 100 }, { day: 400, pct: 0.001 }]), [{ day: 0, pct: 100 }, { day: MAX_DAYS, pct: 0.0977 }]);
  assert.throws(() => normalizeCurve([{ day: 0, pct: 100 }]), /at least two/);
  assert.throws(() => normalizeCurve([{ day: 0, pct: 100 }, { day: 0.5, pct: 50 }]), /a day at least/);
  assert.throws(() => normalizeCurve([{ day: 0, pct: 100 }, { day: 5, pct: 50 }, { day: 5, pct: 20 }]), /same day/);
  assert.throws(() => normalizeCurve([{ day: 0, pct: 'x' }, { day: 5, pct: 50 }]), /a day and a resolution/);

  assert.equal(bucketFor(100), 1);
  assert.equal(bucketFor(30), 4); // nearest on the log scale: 25%
  assert.equal(bucketFor(0.01), 1024);
  // flat: one band; full resolution for 10 days is 14,400 values
  assert.deepEqual(bands([{ day: 0, pct: 100 }, { day: 10, pct: 100 }]), [{ from: 0, to: 10, minutes: 1 }]);
  assert.equal(valuesKept([{ day: 0, pct: 100 }, { day: 10, pct: 100 }]), 14400);
  assert.equal(valuesKept([{ day: 0, pct: 100 }, { day: 10, pct: 100 }], 5), 2880); // read every 5 minutes
  // a slope steps through every bucket between, in order, ending at the last point
  const b = bands([{ day: 0, pct: 100 }, { day: 2, pct: 100 }, { day: 30, pct: 6.25 }, { day: 90, pct: 6.25 }]);
  assert.deepEqual(b.map((x) => x.minutes), [1, 2, 4, 8, 16]);
  assert.equal(b[0].from, 0);
  assert.equal(b[b.length - 1].to, 90);
  for (let i = 1; i < b.length; i++) assert.equal(b[i].from, b[i - 1].to);
  assert.equal(resolutionAt(DEFAULT_CURVE, 100), 0);
  // what the saved curve keeps that a new one doesn't (red while editing)
  const flat = (pct, day) => [{ day: 0, pct }, { day, pct }];
  assert.deepEqual(losses(flat(100, 30), flat(100, 30)), []);
  assert.deepEqual(losses(flat(50, 30), flat(100, 60)), [], 'keeping more loses nothing');
  assert.deepEqual(losses(flat(100, 30), flat(25, 30)), [{ from: 0, to: 30, top: 100, bottom: 25 }]);
  assert.deepEqual(losses(flat(100, 30), flat(100, 10)), [{ from: 10, to: 30, top: 100, bottom: null }]);
});

test('thinning merges old values into averages with their lowest and highest, and deletes past the end', async () => {
  const store = new Store(':memory:');
  const t0 = Date.UTC(2026, 0, 1);
  let now = t0;
  const engine = new Engine({ store, checkers: {}, notify: async () => [], now: () => now, schedule: () => null, cancel: () => {} });
  const id = store.createMonitor({ name: 'Switch', type: 'snmp', config: { host: 'x' }, interval: 60, retries: 0, retryInterval: 20, timeout: 5, resendInterval: 0, parentMode: 'all', active: true });
  // 12 days, a value a minute, alternating 10 and 30
  for (let t = t0, i = 0; t < t0 + 12 * DAY; t += 60000, i++) store.addResources(id, t, { CPU: i % 2 ? 30 : 10 }, 60000);
  now = t0 + 12 * DAY;
  // full for 2 days, 8 minutes a value until 10 days, then gone
  store.setSettings({ resourceHistory: [{ day: 0, pct: 100 }, { day: 2, pct: 100 }, { day: 2.1, pct: 12.5 }, { day: 10, pct: 12.5 }] });
  await engine.thinResources({ full: true });
  const rows = store.q('SELECT time, span, data FROM resource_history ORDER BY time').all();
  assert.ok(rows[0].time >= now - 10 * DAY, 'older than the end is gone');
  const raw = rows.filter((r) => r.span === 60000);
  const thin = rows.filter((r) => r.span === 8 * 60000);
  // the slope from 100% to 12.5% passes through short 2- and 4-minute bands
  assert.ok(rows.every((r) => [1, 2, 4, 8].includes(r.span / 60000)));
  assert.ok(rows.filter((r) => r.span === 2 * 60000 || r.span === 4 * 60000).every((r) => r.time > now - 2.1 * DAY && r.time < now - 2 * DAY));
  assert.ok(raw.every((r) => r.time >= now - 2.2 * DAY), 'only the newest days stay as they were');
  assert.ok(Math.abs(thin.length - (8 * 1440) / 8) < 30, `${thin.length} thinned rows`);
  for (const r of thin) {
    assert.deepEqual(JSON.parse(r.data), { CPU: [20, 10, 30, 8] });
    assert.equal(r.time % (8 * 60000), 4 * 60000, 'timed at the middle of its span');
  }
  // running again changes nothing; an hour on, only what aged is looked at
  const before = rows.length;
  await engine.thinResources();
  assert.equal(store.q('SELECT count(*) AS n FROM resource_history').get().n, before);

  // the route reads thinned rows: weighted averages, their extremes, how long they stand for
  const icons = { describe: () => null, sync: () => {}, hasUpload: () => false, saveUpload: () => {} };
  const handle = createApi({ store, engine, icons, auth: new Auth({ store, mode: 'off' }) });
  const call = (method, path, body) => handle({ method }, new URL(`http://x${path}`), body);
  const old = await call('GET', `/api/monitors/${id}/resources?key=CPU&from=${now - 9 * DAY}&to=${now - 8 * DAY}`);
  assert.ok(old.length > 100 && old.every((p) => p.value === 20 && p.min === 10 && p.max === 30 && p.span === 8 * 60000));
  // a coarse bucket over both kinds weighs them by how many values they stand for
  const both = store.resourceHistory(id, 'CPU', now - 3 * DAY, now, 1000 * DAY);
  assert.equal(both.length, 1);
  assert.equal(both[0].value, 20);
});

test('settings: the curve is checked, saving a new one thins, and the estimate has what it needs', async () => {
  const store = new Store(':memory:');
  let thinned = 0;
  const engine = new Engine({ store, checkers: {}, notify: async () => [], schedule: () => null, cancel: () => {} });
  engine.rethin = () => { thinned++; };
  const icons = { describe: () => null, sync: () => {}, hasUpload: () => false, saveUpload: () => {} };
  const handle = createApi({ store, engine, icons, auth: new Auth({ store, mode: 'off' }) });
  const call = (method, path, body) => handle({ method }, new URL(`http://x${path}`), body);
  assert.deepEqual((await call('GET', '/api/settings')).resourceHistory, DEFAULT_CURVE);
  await assert.rejects(call('PUT', '/api/settings', { resourceHistory: [{ day: 0, pct: 100 }] }), /at least two/);
  await call('PUT', '/api/settings', { publicUrl: '' });
  assert.equal(thinned, 0, 'the same curve: nothing to thin');
  const saved = await call('PUT', '/api/settings', { resourceHistory: [{ day: 0, pct: 100 }, { day: 30, pct: 20 }] });
  assert.deepEqual(saved.resourceHistory, [{ day: 0, pct: 100 }, { day: 30, pct: 20 }]);
  assert.equal(thinned, 1);

  store.createMonitor({ name: 'Switch', type: 'snmp', config: { host: 'x' }, interval: 300, retries: 0, retryInterval: 20, timeout: 5, resendInterval: 0, parentMode: 'all', active: true });
  store.createMonitor({ name: 'Web', type: 'http', config: { url: 'http://x' }, interval: 60, retries: 0, retryInterval: 20, timeout: 5, resendInterval: 0, parentMode: 'all', active: true });
  store.createMonitor({ name: 'Zabbix', type: 'zabbix', config: { server: 'z1' }, interval: 60, retries: 0, retryInterval: 20, timeout: 5, resendInterval: 0, parentMode: 'all', active: true });
  const info = await call('GET', '/api/settings/history');
  assert.deepEqual(info.resourceIntervals, [5], 'the SNMP device; not the web page, not the Zabbix server itself');
  assert.equal(info.beatsPerDay, 288 + 1440 + 1440);
  assert.equal(info.monitors, 3);
  assert.ok(info.dbBytes > 0);
});
