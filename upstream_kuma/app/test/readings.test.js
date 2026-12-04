// Problem definitions on anything a monitor measures: every reading source,
// text tests, which monitors a definition watches (by name, by tag, by
// type), what the Readings card lists, and making one from it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { Auth } from '../src/auth.js';
import { createApi } from '../src/api.js';
import { evaluate, readValue, testReading, availableReadings, scopeTester } from '../src/problems.js';
import { canRead } from '../public/js/readings.js';

const snmpData = {
  system: { uptime: 7200, objectId: '1.3.6.1.4.1.9' },
  cpu: { load: 12 },
  storage: [{ kind: 'memory', name: 'Physical memory', size: 100, used: 40 }, { kind: 'disk', name: '/', size: 100, used: 50 }, { kind: 'disk', name: '/var', size: 200, used: 190 }],
  interfaces: [
    { name: 'eth0', alias: 'Uplink', admin: 'up', kind: 'Ethernet', oper: 'up', speed: 1e9, inBps: 250e6, outBps: 50e6 },
    { name: 'eth1', admin: 'up', kind: 'Ethernet', oper: 'down', speed: 1e9, inBps: null, outBps: null },
    { name: 'lo', admin: 'up', kind: 'Loopback', oper: 'up', speed: 0, inBps: 1, outBps: 1 },
  ],
  custom: [{ label: 'Temp', oid: '1.3.6.1.4.1.9.1.0', value: 41, text: '41 C' }],
};
const read = (r, result) => readValue(r, result)?.value ?? null;

test('every source reads its value', () => {
  const http = { ping: 120, msg: 'HTTP 200', data: { http: { code: 200, size: 5120 } } };
  assert.equal(read({ source: 'response' }, http), 120);
  assert.equal(read({ source: 'message' }, http), 'HTTP 200');
  assert.equal(read({ source: 'status' }, http), 200);
  assert.equal(read({ source: 'size' }, http), 5120);
  assert.deepEqual(read({ source: 'records' }, { data: { records: ['10.0.0.1', '10.0.0.2'] } }), ['10.0.0.1', '10.0.0.2']);
  const ha = { data: { state: '21.5', unit: '°C', attributes: { battery_level: 9, friendly_name: 'Hall', charging: false } } };
  assert.deepEqual(readValue({ source: 'state' }, ha), { value: '21.5', text: '21.5 °C' });
  assert.equal(read({ source: 'attribute', key: 'Battery_Level' }, ha), 9, 'any case');
  assert.equal(read({ source: 'attribute', key: 'charging' }, ha), false);
  assert.equal(read({ source: 'attribute', key: 'nope' }, ha), null);
  const mc = { data: { players: { online: 3, max: 20 }, version: 'Paper 1.21' } };
  assert.deepEqual(readValue({ source: 'players' }, mc), { value: 3, text: '3/20 players' });
  assert.equal(read({ source: 'version' }, mc), 'Paper 1.21');

  const snmp = { data: snmpData };
  assert.equal(read({ source: 'resource', name: '/VAR' }, snmp), 95);
  assert.equal(read({ source: 'disk' }, snmp), 95);
  assert.equal(read({ source: 'uptime' }, snmp), 2);
  assert.equal(read({ source: 'interface', name: 'eth0', field: 'in' }, snmp), 250);
  assert.equal(read({ source: 'interface', name: 'Uplink', field: 'out' }, snmp), 50, 'by alias too');
  assert.equal(read({ source: 'interface', name: 'eth0', field: 'util' }, snmp), 25);
  assert.equal(read({ source: 'interface', name: 'eth1', field: 'status' }, snmp), 'down');
  assert.equal(read({ source: 'interface', name: 'eth1', field: 'in' }, snmp), null, 'no rate yet');
  const zbx = { data: { items: [
    { key: 'vfs.fs.dependent.size[/data,pused]', value: 81, units: '%' },
    { key: 'system.uptime', value: 90000, units: 'uptime' },
  ] } };
  assert.equal(read({ source: 'resource', name: '/data' }, zbx), 81);
  assert.equal(read({ source: 'uptime' }, zbx), 25);
});

test('tests on text, lists and numbers', () => {
  const r = (op, values) => ({ op, values });
  assert.equal(testReading(r('contains', ['error', 'timeout']), 'Connection TIMEOUT after 5s'), true);
  assert.equal(testReading(r('not-contains', ['error']), 'all fine'), true);
  assert.equal(testReading(r('in', ['On']), 'on'), true);
  assert.equal(testReading(r('in', ['10.0.0.2']), ['10.0.0.1', '10.0.0.2']), true, 'a DNS answer has it');
  assert.equal(testReading(r('not-in', ['10.0.0.9']), ['10.0.0.1']), true);
  assert.equal(testReading(r('contains', ['10.0.0']), ['8.8.8.8', '10.0.0.4']), true);
  assert.equal(testReading({ op: '>', value: 20 }, '21.5'), true, 'a sensor state is a number');
  // a number test on text isn't an answer: can't be read, not OK
  const p = { config: { readings: [{ source: 'state', op: '>', value: 20 }] } };
  const m = { id: 1, type: 'ha_entity', config: { entityId: 'sensor.hall' } };
  assert.equal(evaluate(p, { data: { state: 'unavailable' } }, m).state, 'unknown');
  assert.equal(evaluate(p, { data: { state: '25' } }, m).state, 'open');
  // the instance itself has no entity
  assert.equal(canRead('state', { type: 'ha_entity', config: {} }), false);
  assert.equal(canRead('response', { type: 'ha_entity', config: {} }), true);
  assert.equal(canRead('response', { type: 'group' }), false);
});

test('a scope: monitors by name, plus a tag filter that may name types; never wider than it says', () => {
  const tags = [{ id: 1, name: 'Web' }, { id: 2, name: 'Home' }];
  const shop = { id: 10, type: 'http' };
  const nas = { id: 11, type: 'snmp' };
  const cam = { id: 12, type: 'ping' };
  const scope = (config) => scopeTester({ config: { tagIds: [], tagMatch: 'any', tagExpr: '', ...config } }, tags);
  assert.equal(scope({})(cam, []), true, 'nothing picked: all');
  const byName = scope({ monitorIds: [10] });
  assert.deepEqual([byName(shop, []), byName(nas, [1])], [true, false]);
  const both = scope({ monitorIds: [12], tagIds: [1] });
  assert.deepEqual([both(shop, [1]), both(cam, []), both(nas, [2])], [true, true, false]);
  const typed = scope({ tagExpr: 'Home & type:snmp' });
  assert.deepEqual([typed(nas, [2]), typed(cam, [2])], [true, false]);
  assert.equal(scope({ monitorIds: [999] })(shop, []), false, 'a deleted monitor matches nothing');
  assert.equal(scope({ tagIds: [77] })(shop, [1]), false, 'a deleted tag matches nothing');
});

test('the Readings card lists what a monitor measures', () => {
  const names = (list) => list.map((x) => [x.name, x.text, x.group]);
  const http = availableReadings({ id: 1, type: 'http', config: { url: 'http://10.0.0.5/' } }, { http: { code: 200, size: 10 }, tls: null, domain: null }, { ping: 42, msg: 'HTTP 200' });
  assert.deepEqual(names(http), [['Response time', '42 ms', null], ['Check message', 'HTTP 200', null], ['HTTP status code', 'HTTP 200', null], ['Response size', '10 bytes', null]]);
  assert.deepEqual(http[0].reading, { source: 'response' });
  assert.equal(http[0].units, 'ms');
  const snmp = availableReadings({ id: 2, type: 'snmp', config: {} }, snmpData, { ping: 3, msg: 'ok' });
  const flat = names(snmp).map((x) => x[0]);
  assert.deepEqual(flat.slice(0, 7), ['Response time', 'Check message', 'CPU load', 'Memory use', 'Disk /', 'Disk /var', 'Uptime']);
  assert.ok(snmp.some((x) => x.group === 'Values' && x.reading.oid === '1.3.6.1.4.1.9.1.0' && x.text === '41 C'));
  assert.ok(snmp.some((x) => x.name === 'Interface eth0 utilization' && x.value === 25 && x.group === 'Interfaces'));
  assert.ok(!snmp.some((x) => x.name.startsWith('Interface lo')), 'no loopback');
  assert.deepEqual(names(availableReadings({ id: 3, type: 'ping', config: {} }, null, {})), [], 'nothing until checked');
});

test('definitions on any reading, picked by name, through the engine and routes', async () => {
  const store = new Store(':memory:');
  let clock = Date.UTC(2026, 11, 4);
  const results = {};
  const sent = [];
  const engine = new Engine({
    store,
    now: () => clock,
    checkers: {
      ping: (m) => results[m.name],
      ha_entity: (m) => results[m.name],
      dns: (m) => results[m.name],
    },
    notify: async (channels, alert) => {
      sent.push(alert);
      return channels.map((c) => ({ id: c.id, name: c.name, ok: true }));
    },
    schedule: () => null,
    cancel: () => {},
  });
  const icons = { describe: () => null, sync: () => {}, hasUpload: () => false, saveUpload: () => {} };
  const api = createApi({ store, engine, icons, auth: new Auth({ store, mode: 'off' }) });
  const call = (method, p, body) => api({ method }, new URL(`http://x${p}`), body);
  const ids = {};
  const add = (name, type, config = {}) => {
    ids[name] = store.createMonitor({ name, type, config, interval: 60, retries: 0, retryInterval: 20, timeout: 5, resendInterval: 0, parentMode: 'all', active: true });
  };
  add('Router', 'ping', { host: 'r' });
  add('Camera', 'ping', { host: 'c' });
  add('Door', 'ha_entity', { entityId: 'lock.front' });
  add('Site DNS', 'dns', { hostname: 'example.com' });
  store.createRule({ channelIds: [store.createNotification({ name: 'Log', type: 'webhook', config: {} })] });
  engine.reload();
  results.Router = { ok: true, ping: 400, msg: 'ok' };
  results.Camera = { ok: true, ping: 900, msg: 'ok' };
  results.Door = { ok: true, ping: 5, msg: 'State: unlocked', data: { state: 'unlocked', attributes: {} } };
  results['Site DNS'] = { ok: true, ping: 9, msg: '93.184.215.14', data: { records: ['93.184.215.14'] } };
  const checkAll = async () => {
    clock += 60_000;
    for (const id of Object.values(ids)) await engine.check(id);
    await engine.idle();
  };

  // validation: a test must suit the reading, a named reading needs its name
  const def = (readings, extra = {}) => ({ name: 'X', severity: 'warning', config: { readings, ...extra } });
  await assert.rejects(call('POST', '/api/problems', def([{ source: 'cpu', op: 'contains', values: ['x'] }])), /“contains” doesn’t suit CPU load/);
  await assert.rejects(call('POST', '/api/problems', def([{ source: 'interface', field: 'in', op: '>', value: 1 }])), /give the interface’s name/);
  await assert.rejects(call('POST', '/api/problems', def([{ source: 'interface', name: 'eth0', field: 'nope', op: '>', value: 1 }])), /pick what to read of the interface/);
  await assert.rejects(call('POST', '/api/problems', def([{ source: 'telepathy', op: '>', value: 1 }])), /pick what to read/);
  await assert.rejects(call('POST', '/api/problems', def([{ source: 'response', op: '>', value: 1 }], { tagExpr: 'type:nonsense' })), /type/i);

  // slow: only the camera, picked by name (the router is slow too, but not picked)
  const slow = await call('POST', '/api/problems', def([{ source: 'response', op: '>=', value: 300 }], { monitorIds: [ids.Camera, ids.Camera] }));
  assert.deepEqual(slow.config.monitorIds, [ids.Camera]);
  const unlocked = await call('POST', '/api/problems', def([{ source: 'state', op: 'in', values: ['Unlocked', 'open'] }]));
  const dns = await call('POST', '/api/problems', def([{ source: 'records', op: 'not-in', values: ['93.184.215.14'] }]));
  const typed = await call('POST', '/api/problems', def([{ source: 'response', op: '>=', value: 1 }], { tagExpr: 'type:dns' }));
  await checkAll();
  const cov = async (p) => (await call('GET', '/api/problems')).find((x) => x.id === p.id).coverage.monitors.map((x) => [x.monitorId, x.state]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(await cov(slow), [[ids.Camera, 'open']]);
  assert.deepEqual(await cov(unlocked), [[ids.Door, 'open']]);
  assert.deepEqual(await cov(dns), [[ids['Site DNS'], 'ok']]);
  assert.deepEqual(await cov(typed), [[ids['Site DNS'], 'open']], 'type:dns picks only the DNS monitor');
  assert.deepEqual(sent.filter((a) => a.kind === 'problem').map((a) => [a.monitor.name, a.problem.id]).sort(),
    [['Camera', slow.id], ['Door', unlocked.id], ['Site DNS', typed.id]]);

  // the answer changes: the DNS one opens; the door locks: resolved
  results['Site DNS'].data.records = ['10.9.9.9'];
  results.Door.data.state = 'locked';
  sent.length = 0;
  await checkAll();
  assert.deepEqual(sent.map((a) => [a.kind, a.monitor.name]).sort(), [['problem', 'Site DNS'], ['resolved', 'Door']]);

  // the Readings route, and what watches each monitor
  const readings = await call('GET', `/api/monitors/${ids.Door}/readings`);
  assert.deepEqual(readings.map((x) => [x.name, x.text]), [['Response time', '5 ms'], ['Check message', 'State: unlocked'], ['Entity state', 'locked']]);
  const watching = await call('GET', `/api/monitors/${ids.Router}/problems`);
  assert.deepEqual(watching.map((x) => x.problem.id), [], 'the slow definition is the camera’s only');
  // a definition picked by name for a monitor its readings don't fit lists it apart
  const odd = await call('POST', '/api/problems', def([{ source: 'state', op: 'in', values: ['x'] }], { monitorIds: [ids.Router] }));
  assert.deepEqual((await call('GET', '/api/problems')).find((x) => x.id === odd.id).coverage.notSnmp, [ids.Router]);
  assert.equal((await call('GET', `/api/monitors/${ids.Router}/problems`)).find((x) => x.problem.id === odd.id).state, 'notSnmp');
  // deleting the monitor doesn't widen it to every monitor
  await call('DELETE', `/api/monitors/${ids.Camera}`);
  results.Router.ping = 5000;
  await checkAll();
  assert.equal(engine.openProblems().filter((x) => x.problemId === slow.id).length, 0);
});
